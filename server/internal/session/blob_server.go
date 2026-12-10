package session

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/state"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Blob stream timing.
const (
	// blobHeaderTimeout bounds the wait for BlobGet / BlobPut.
	blobHeaderTimeout = 10 * time.Second
	// blobBaseTimeout plus size / blobMinRate bounds a body transfer.
	blobBaseTimeout = 30 * time.Second
	blobMinRate     = 16 << 10 // bytes per second
	// blobFinTimeout bounds the wait for the uploader's FIN after the body.
	blobFinTimeout = 5 * time.Second
	// blobStoreTimeout bounds one store call.
	blobStoreTimeout = 10 * time.Second
)

// Blobs is the BlobHandler: fetches read the store directly (concurrent
// readers, no actor round trip); uploads are checked and stored here and
// then applied by the actor (state.BlobUploaded).
type Blobs struct{}

var _ BlobHandler = Blobs{}

// ServeBlob implements BlobHandler.
func (Blobs) ServeBlob(ctx context.Context, b *BlobStream) {
	switch b.Kind {
	case wire.StreamBlobGet:
		serveBlobGet(ctx, b)
	case wire.StreamBlobPut:
		serveBlobPut(ctx, b)
	default:
		b.Stream.CancelRead(transport.StreamCodeBadKind)
		b.Stream.CancelWrite(transport.StreamCodeBadKind)
	}
}

func transferTimeout(size uint64) time.Duration {
	return blobBaseTimeout + time.Duration(size/blobMinRate)*time.Second
}

func serveBlobGet(ctx context.Context, b *BlobStream) {
	s := b.Stream
	_ = s.SetReadDeadline(time.Now().Add(blobHeaderTimeout))
	var get pb.BlobGet
	if err := b.Reader.Read(&get); err != nil {
		s.CancelRead(transport.StreamCodeRefused)
		s.CancelWrite(transport.StreamCodeRefused)
		return
	}
	// The client may FIN right after BlobGet; nothing else is read.
	_ = s.SetWriteDeadline(time.Now().Add(blobHeaderTimeout))
	answer := func(code pb.Code) {
		_ = wire.WriteFrame(s, &pb.BlobHeader{Hash: get.Hash, Code: code})
		_ = s.Close()
	}
	if len(get.Hash) != len(model.Hash{}) {
		answer(pb.Code_CODE_INVALID_ARGUMENT)
		return
	}
	sctx, cancel := context.WithTimeout(ctx, blobStoreTimeout)
	blob, err := b.Manager.Store().GetBlob(sctx, model.Hash(get.Hash))
	cancel()
	switch {
	case errors.Is(err, store.ErrNotFound):
		answer(pb.Code_CODE_NOT_FOUND)
		return
	case err != nil:
		b.Manager.Logger().Warn("blob: read", "err", err)
		answer(pb.Code_CODE_INTERNAL)
		return
	}
	_ = s.SetWriteDeadline(time.Now().Add(transferTimeout(uint64(len(blob.Data)))))
	hdr, err := wire.AppendFrame(nil, &pb.BlobHeader{
		Hash: get.Hash, Size: uint64(len(blob.Data)), Mime: blob.Mime, Code: pb.Code_CODE_OK,
	})
	if err != nil {
		s.CancelWrite(transport.StreamCodeRefused)
		return
	}
	if _, err := s.Write(hdr); err != nil {
		return
	}
	if _, err := s.Write(blob.Data); err != nil {
		return
	}
	_ = s.Close()
}

// uploadErr is a failed upload: the Result to send and whether the rest of
// the body must be refused (STOP_SENDING).
type uploadErr struct {
	res  *pb.Result
	stop bool
}

func failf(code pb.Code, stop bool, format string, args ...any) *uploadErr {
	return &uploadErr{res: &pb.Result{Code: code, Message: fmt.Sprintf(format, args...)}, stop: stop}
}

func serveBlobPut(ctx context.Context, b *BlobStream) {
	s := b.Stream
	_ = s.SetReadDeadline(time.Now().Add(blobHeaderTimeout))
	var put pb.BlobPut
	if err := b.Reader.Read(&put); err != nil {
		s.CancelRead(transport.StreamCodeRefused)
		s.CancelWrite(transport.StreamCodeRefused)
		return
	}
	res, uerr := receiveBlob(ctx, b, &put)
	if uerr != nil {
		res = uerr.res
	}
	_ = s.SetWriteDeadline(time.Now().Add(blobHeaderTimeout))
	_ = wire.WriteFrame(s, res)
	if uerr != nil && uerr.stop {
		s.CancelRead(transport.StreamCodeRefused)
	}
	_ = s.Close()
}

// receiveBlob validates the BlobPut, asks the actor whether the upload is
// allowed at all, applies the session quota and the in-flight limit, and
// only then reads and checks the body, stores it (within the stored-bytes
// cap) and lets the actor apply it.
func receiveBlob(ctx context.Context, b *BlobStream, put *pb.BlobPut) (*pb.Result, *uploadErr) {
	m := b.Manager
	cfg := m.Config()
	mt, text, uerr := checkPut(put, cfg.MaxAvatarBytes, cfg.MaxCommentLength, cfg.MaxAttachmentBytes)
	if uerr != nil {
		return nil, uerr
	}
	if uerr := precheck(ctx, b, put); uerr != nil {
		return nil, uerr
	}
	if !b.quota.allow(put.Size, cfg) {
		return nil, failf(pb.Code_CODE_RATE_LIMITED, true, "blob upload quota exceeded, try again later")
	}
	if !m.blobs.reserve(put.Size, cfg.BlobUploadsInFlightBytes) {
		return nil, failf(pb.Code_CODE_RATE_LIMITED, true, "too many uploads in progress, try again later")
	}
	defer m.blobs.release(put.Size)

	data, uerr := readBody(b, put.Size, m.uploadPacing())
	if uerr != nil {
		return nil, uerr
	}
	if uerr := checkContent(data, put, mt, text); uerr != nil {
		return nil, uerr
	}
	h := model.Hash(sha256.Sum256(data))
	unlock := m.blobs.lockHash(h)
	defer unlock()
	fresh, uerr := storeBlob(ctx, m, model.Blob{Hash: h, Mime: mt, Data: data})
	if uerr != nil {
		return nil, uerr
	}
	done := make(chan *pb.Result, 1)
	if err := m.Actor().Submit(ctx, &state.BlobUploaded{Session: b.Session, Put: put, Hash: h, Fresh: fresh, Done: done}); err != nil {
		return nil, failf(pb.Code_CODE_INTERNAL, false, "server shutting down")
	}
	select {
	case res := <-done:
		return res, nil
	case <-ctx.Done():
		return nil, failf(pb.Code_CODE_INTERNAL, false, "session ended")
	}
}

// precheck asks the actor whether the session may upload for put's purpose
// and target, before any body byte is read.
func precheck(ctx context.Context, b *BlobStream, put *pb.BlobPut) *uploadErr {
	done := make(chan *pb.Result, 1)
	if err := b.Manager.Actor().Submit(ctx, &state.BlobCheck{Session: b.Session, Put: put, Done: done}); err != nil {
		return failf(pb.Code_CODE_INTERNAL, true, "server shutting down")
	}
	select {
	case res := <-done:
		if res.GetCode() != pb.Code_CODE_OK {
			return &uploadErr{res: res, stop: true}
		}
		return nil
	case <-ctx.Done():
		return failf(pb.Code_CODE_INTERNAL, true, "session ended")
	}
}

// storeBlob stores bl unless it is already there, refusing new content
// that would take the store past -blob-store-max-bytes. fresh reports
// whether this call created the blob.
func storeBlob(ctx context.Context, m *Manager, bl model.Blob) (fresh bool, _ *uploadErr) {
	bl.Created = time.Now()
	if m.opts.Now != nil {
		bl.Created = m.opts.Now()
	}
	sctx, cancel := context.WithTimeout(ctx, blobStoreTimeout)
	defer cancel()
	st := m.Store()
	m.blobs.storeMu.Lock()
	defer m.blobs.storeMu.Unlock()
	have, err := st.HasBlobs(sctx, []model.Hash{bl.Hash})
	if err != nil {
		m.Logger().Error("blob: store", "err", err)
		return false, failf(pb.Code_CODE_INTERNAL, false, "could not store the blob")
	}
	fresh = !have[bl.Hash]
	if limit := m.Config().BlobStoreMaxBytes; fresh && limit > 0 {
		used, err := st.BlobBytes(sctx)
		if err != nil {
			m.Logger().Error("blob: store size", "err", err)
			return false, failf(pb.Code_CODE_INTERNAL, false, "could not store the blob")
		}
		if uint64(used)+uint64(len(bl.Data)) > limit {
			m.Logger().Warn("blob: store full", "used", used, "limit", limit)
			return false, failf(pb.Code_CODE_BLOB_TOO_LARGE, false, "the server's blob storage is full")
		}
	}
	// Storing existing content only refreshes its last use.
	if err := st.PutBlob(sctx, bl); err != nil {
		m.Logger().Error("blob: store", "err", err)
		return false, failf(pb.Code_CODE_INTERNAL, false, "could not store the blob")
	}
	return fresh, nil
}

// Allowed media types per purpose.
var (
	avatarMimes     = []string{"image/png", "image/jpeg", "image/webp"}
	attachmentMimes = []string{"image/png", "image/jpeg", "image/webp", "image/gif"}
	textMimes       = []string{"text/markdown", "text/plain"}
)

// blobRules returns the size limit and the allowed media types of purpose.
func blobRules(p pb.BlobPurpose, maxAvatar, maxText, maxAttachment uint32) (uint64, []string, bool) {
	switch p {
	case pb.BlobPurpose_BLOB_PURPOSE_AVATAR:
		return uint64(maxAvatar), avatarMimes, true
	case pb.BlobPurpose_BLOB_PURPOSE_COMMENT, pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION:
		return uint64(maxText), textMimes, true
	case pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT:
		return uint64(maxAttachment), attachmentMimes, true
	}
	return 0, nil, false
}

// checkPut checks the BlobPut header: purpose, hash length, size limit and
// media type. It returns the normalized media type and whether it is text.
func checkPut(put *pb.BlobPut, maxAvatar, maxText, maxAttachment uint32) (string, bool, *uploadErr) {
	limit, mimes, ok := blobRules(put.Purpose, maxAvatar, maxText, maxAttachment)
	if !ok {
		return "", false, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "unknown blob purpose")
	}
	if len(put.Sha256) != sha256.Size {
		return "", false, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "sha256 must be 32 bytes")
	}
	if put.Size == 0 {
		return "", false, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "empty blob")
	}
	if put.Size > limit {
		return "", false, failf(pb.Code_CODE_BLOB_TOO_LARGE, true, "blob larger than %d bytes", limit)
	}
	mt, params, err := mime.ParseMediaType(put.Mime)
	if err != nil {
		return "", false, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "bad mime type %q", put.Mime)
	}
	mt = strings.ToLower(mt)
	allowed := false
	for _, a := range mimes {
		allowed = allowed || a == mt
	}
	if !allowed {
		return "", false, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "mime type %q not allowed here (want one of %s)", mt, strings.Join(mimes, ", "))
	}
	text := strings.HasPrefix(mt, "text/")
	if cs, ok := params["charset"]; ok && text && !strings.EqualFold(cs, "utf-8") {
		return "", false, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "text must be UTF-8")
	}
	return mt, text, nil
}

// readBody reads exactly size bytes and the FIN. The buffer grows as bytes
// arrive (a declared size reserves no memory), and an upload that falls
// below the pacing floor after its grace period is aborted.
func readBody(b *BlobStream, size uint64, pace uploadPacing) ([]byte, *uploadErr) {
	raw := b.Reader.Raw()
	_ = b.Stream.SetReadDeadline(time.Now().Add(transferTimeout(size)))

	var got atomic.Int64
	var slow atomic.Bool
	stop := make(chan struct{})
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		t := time.NewTicker(pace.every)
		defer t.Stop()
		start, last := time.Now(), int64(0)
		for {
			select {
			case <-stop:
				return
			case now := <-t.C:
				n := got.Load()
				if now.Sub(start) >= pace.grace && uint64(n) < size &&
					float64(n-last) < float64(pace.minRate)*pace.every.Seconds() {
					slow.Store(true)
					_ = b.Stream.SetReadDeadline(time.Now())
					return
				}
				last = n
			}
		}
	}()
	finish := func() { close(stop); <-watched }

	buf := bytes.NewBuffer(make([]byte, 0, min(size, 64<<10)))
	chunk := make([]byte, 32<<10)
	for uint64(buf.Len()) < size {
		want := min(uint64(len(chunk)), size-uint64(buf.Len()))
		n, err := raw.Read(chunk[:want])
		buf.Write(chunk[:n])
		got.Add(int64(n))
		if err == nil {
			continue
		}
		finish()
		switch {
		case slow.Load():
			return nil, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "upload slower than %d bytes/s", pace.minRate)
		case errors.Is(err, io.EOF):
			if uint64(buf.Len()) == size {
				return buf.Bytes(), nil // the last bytes came with the FIN
			}
			return nil, failf(pb.Code_CODE_INVALID_ARGUMENT, false, "stream ended after %d of %d bytes", buf.Len(), size)
		}
		return nil, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "reading the blob: %v", err)
	}
	finish()

	_ = b.Stream.SetReadDeadline(time.Now().Add(blobFinTimeout))
	var extra [1]byte
	n, err := raw.Read(extra[:])
	if n > 0 {
		return nil, failf(pb.Code_CODE_BLOB_TOO_LARGE, true, "more than the declared %d bytes", size)
	}
	if !errors.Is(err, io.EOF) {
		return nil, failf(pb.Code_CODE_INVALID_ARGUMENT, true, "no FIN after the blob")
	}
	return buf.Bytes(), nil
}

// checkContent verifies data against the declared hash and media type.
func checkContent(data []byte, put *pb.BlobPut, mt string, text bool) *uploadErr {
	if sum := sha256.Sum256(data); !bytes.Equal(sum[:], put.Sha256) {
		return failf(pb.Code_CODE_INVALID_ARGUMENT, false, "content does not match sha256")
	}
	if text {
		if !utf8.Valid(data) {
			return failf(pb.Code_CODE_INVALID_ARGUMENT, false, "text is not UTF-8")
		}
	} else if got := http.DetectContentType(data); got != mt {
		return failf(pb.Code_CODE_INVALID_ARGUMENT, false, "content is %s, not %s", got, mt)
	}
	return nil
}
