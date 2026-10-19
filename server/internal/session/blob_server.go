package session

// Wave 3 (blobs agent) owns this file.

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
	"time"
	"unicode/utf8"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/state"
	"github.com/mumble-neo/server/internal/store"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/wire"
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

// receiveBlob validates the BlobPut, reads and checks the body, stores it and
// lets the actor apply it.
func receiveBlob(ctx context.Context, b *BlobStream, put *pb.BlobPut) (*pb.Result, *uploadErr) {
	m := b.Manager
	data, mt, uerr := readBlob(b, put, m.Config().MaxAvatarBytes, m.Config().MaxCommentLength, m.Config().MaxAttachmentBytes)
	if uerr != nil {
		return nil, uerr
	}
	h := model.Hash(sha256.Sum256(data))
	now := time.Now()
	if m.opts.Now != nil {
		now = m.opts.Now()
	}
	sctx, cancel := context.WithTimeout(ctx, blobStoreTimeout)
	err := m.Store().PutBlob(sctx, model.Blob{Hash: h, Mime: mt, Data: data, Created: now})
	cancel()
	if err != nil {
		m.Logger().Error("blob: store", "err", err)
		return nil, failf(pb.Code_CODE_INTERNAL, false, "could not store the blob")
	}
	done := make(chan *pb.Result, 1)
	if err := m.Actor().Submit(ctx, &state.BlobUploaded{Session: b.Session, Put: put, Hash: h, Done: done}); err != nil {
		return nil, failf(pb.Code_CODE_INTERNAL, false, "server shutting down")
	}
	select {
	case res := <-done:
		return res, nil
	case <-ctx.Done():
		return nil, failf(pb.Code_CODE_INTERNAL, false, "session ended")
	}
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

// readBlob checks the BlobPut header, then reads exactly put.Size bytes and
// the FIN, and checks the content against the hash and the media type. It
// returns the content and the normalized media type.
func readBlob(b *BlobStream, put *pb.BlobPut, maxAvatar, maxText, maxAttachment uint32) ([]byte, string, *uploadErr) {
	limit, mimes, ok := blobRules(put.Purpose, maxAvatar, maxText, maxAttachment)
	if !ok {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, true, "unknown blob purpose")
	}
	if len(put.Sha256) != sha256.Size {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, true, "sha256 must be 32 bytes")
	}
	if put.Size == 0 {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, true, "empty blob")
	}
	if put.Size > limit {
		return nil, "", failf(pb.Code_CODE_BLOB_TOO_LARGE, true, "blob larger than %d bytes", limit)
	}
	mt, params, err := mime.ParseMediaType(put.Mime)
	if err != nil {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, true, "bad mime type %q", put.Mime)
	}
	mt = strings.ToLower(mt)
	allowed := false
	for _, a := range mimes {
		allowed = allowed || a == mt
	}
	if !allowed {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, true, "mime type %q not allowed here (want one of %s)", mt, strings.Join(mimes, ", "))
	}
	text := strings.HasPrefix(mt, "text/")
	if cs, ok := params["charset"]; ok && text && !strings.EqualFold(cs, "utf-8") {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, true, "text must be UTF-8")
	}

	// Exactly Size bytes, then FIN; never more than Size is buffered.
	_ = b.Stream.SetReadDeadline(time.Now().Add(transferTimeout(put.Size)))
	raw := b.Reader.Raw()
	data := make([]byte, put.Size)
	if n, err := io.ReadFull(raw, data); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, false, "stream ended after %d of %d bytes", n, put.Size)
		}
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, true, "reading the blob: %v", err)
	}
	_ = b.Stream.SetReadDeadline(time.Now().Add(blobFinTimeout))
	var extra [1]byte
	n, err := raw.Read(extra[:])
	if n > 0 {
		return nil, "", failf(pb.Code_CODE_BLOB_TOO_LARGE, true, "more than the declared %d bytes", put.Size)
	}
	if !errors.Is(err, io.EOF) {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, true, "no FIN after the blob")
	}

	if sum := sha256.Sum256(data); !bytes.Equal(sum[:], put.Sha256) {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, false, "content does not match sha256")
	}
	if text {
		if !utf8.Valid(data) {
			return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, false, "text is not UTF-8")
		}
	} else if got := http.DetectContentType(data); got != mt {
		return nil, "", failf(pb.Code_CODE_INVALID_ARGUMENT, false, "content is %s, not %s", got, mt)
	}
	return data, mt, nil
}
