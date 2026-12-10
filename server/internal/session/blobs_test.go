package session_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

func withBlobs(_ *config.Config, o *session.Options) { o.Blobs = session.Blobs{} }

// fakePNG is n bytes that sniff as image/png.
func fakePNG(t *testing.T, n int) []byte {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	copy(b, "\x89PNG\r\n\x1a\n")
	return b
}

func TestBlobAvatarRoundTrip(t *testing.T) {
	t.Parallel()
	s := startServer(t, withBlobs)
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))
	if _, err := bob.WaitUser("alice", 5*time.Second); err != nil {
		t.Fatal(err)
	}

	avatar := fakePNG(t, 128<<10) // exactly the default max_avatar_bytes
	res, err := alice.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", avatar)
	if err != nil {
		t.Fatal(err)
	}
	want := sha256.Sum256(avatar)
	if !bytes.Equal(res.Hash, want[:]) {
		t.Fatalf("result hash %x", res.Hash)
	}
	// Bob gets the avatar_hash delta and can fetch the blob.
	if err := bob.WaitState(5*time.Second, func(st *neoclient.State) bool {
		u := st.Users[alice.Session()]
		return u != nil && bytes.Equal(u.AvatarHash, want[:])
	}); err != nil {
		t.Fatalf("bob never saw the avatar: %v", err)
	}
	hdr, data, err := bob.BlobGet(ctxT(t), want[:])
	if err != nil {
		t.Fatal(err)
	}
	if hdr.Mime != "image/png" || hdr.Size != uint64(len(avatar)) || !bytes.Equal(data, avatar) {
		t.Fatalf("fetched %v, %d bytes", hdr, len(data))
	}

	// reset_avatar clears it for everyone.
	if _, err := alice.Request(ctxT(t), &pb.UserStateChange{ResetAvatar: protoBool(true)}); err != nil {
		t.Fatal(err)
	}
	if err := bob.WaitState(5*time.Second, func(st *neoclient.State) bool {
		u := st.Users[alice.Session()]
		return u != nil && len(u.AvatarHash) == 0
	}); err != nil {
		t.Fatalf("reset never seen: %v", err)
	}
	if v := append(alice.Violations(), bob.Violations()...); len(v) > 0 {
		t.Fatal(v)
	}
}

func protoBool(b bool) *bool { return &b }

func TestBlobCommentDescriptionAttachment(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, o *session.Options) {
		withBlobs(c, o)
		c.InlineTextThreshold = 16
	})
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))

	comment := []byte("A **long** markdown comment, well past the inline threshold.")
	res, err := alice.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_COMMENT, 0, "text/markdown; charset=utf-8", comment)
	if err != nil {
		t.Fatal(err)
	}
	if err := bob.WaitState(5*time.Second, func(st *neoclient.State) bool {
		u := st.Users[alice.Session()]
		return u != nil && bytes.Equal(u.CommentHash, res.Hash)
	}); err != nil {
		t.Fatalf("comment hash not seen: %v", err)
	}
	hdr, data, err := bob.BlobGet(ctxT(t), res.Hash)
	if err != nil || !bytes.Equal(data, comment) || hdr.Mime != "text/markdown" {
		t.Fatalf("comment fetch: %v %v %q", err, hdr, data)
	}

	// Channel description without Write on root.
	_, err = bob.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION, 0, "text/plain", []byte("my root now, long enough to be a blob"))
	if neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("description without Write: %v", err)
	}
	// Someone else's avatar.
	_, err = bob.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_AVATAR, alice.Session(), "image/png", fakePNG(t, 100))
	if neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("other's avatar: %v", err)
	}

	// Attachment: large-ish image, fetched back intact, usable in text.
	img := fakePNG(t, 128<<10)
	res, err = alice.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", img)
	if err != nil {
		t.Fatal(err)
	}
	if _, data, err := bob.BlobGet(ctxT(t), res.Hash); err != nil || !bytes.Equal(data, img) {
		t.Fatalf("attachment fetch: %v", err)
	}
	if _, err := alice.Request(ctxT(t), &pb.TextMessageSend{ChannelIds: []uint32{0}, Message: "look", Attachments: [][]byte{res.Hash}}); err != nil {
		t.Fatal(err)
	}
	if tm := bob.AwaitChat(t, "look", 5*time.Second); len(tm.Attachments) != 1 || !bytes.Equal(tm.Attachments[0], res.Hash) {
		t.Fatalf("attachment not delivered: %v", tm)
	}
}

func TestBlobUploadRejects(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, o *session.Options) {
		withBlobs(c, o)
		c.MaxAvatarBytes = 1000
		c.MaxCommentLength = 100
	})
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	img := fakePNG(t, 200)
	sum := sha256.Sum256(img)
	put := func(p *pb.BlobPut, data []byte) pb.Code {
		t.Helper()
		res, err := a.BlobPutRaw(ctxT(t), p, data)
		if res == nil {
			t.Fatalf("no result: %v", err)
		}
		return res.Code
	}
	avatar := func(mime string, size uint64, hash []byte) *pb.BlobPut {
		return &pb.BlobPut{Purpose: pb.BlobPurpose_BLOB_PURPOSE_AVATAR, Size: size, Mime: mime, Sha256: hash}
	}
	bad := sha256.Sum256([]byte("other"))
	cases := []struct {
		name string
		put  *pb.BlobPut
		data []byte
		want pb.Code
	}{
		{"hash mismatch", avatar("image/png", 200, bad[:]), img, pb.Code_CODE_INVALID_ARGUMENT},
		{"short hash", avatar("image/png", 200, sum[:5]), img, pb.Code_CODE_INVALID_ARGUMENT},
		{"declared too large", avatar("image/png", 1001, sum[:]), img, pb.Code_CODE_BLOB_TOO_LARGE},
		{"more bytes than declared", avatar("image/png", 100, sum[:]), img, pb.Code_CODE_BLOB_TOO_LARGE},
		{"fewer bytes than declared", avatar("image/png", 300, sum[:]), img, pb.Code_CODE_INVALID_ARGUMENT},
		{"svg avatar", avatar("image/svg+xml", 200, sum[:]), img, pb.Code_CODE_INVALID_ARGUMENT},
		{"gif avatar", avatar("image/gif", 200, sum[:]), img, pb.Code_CODE_INVALID_ARGUMENT},
		{"mime lies about content", avatar("image/jpeg", 200, sum[:]), img, pb.Code_CODE_INVALID_ARGUMENT},
		{"empty", avatar("image/png", 0, sum[:]), nil, pb.Code_CODE_INVALID_ARGUMENT},
		{"no purpose", &pb.BlobPut{Size: 200, Mime: "image/png", Sha256: sum[:]}, img, pb.Code_CODE_INVALID_ARGUMENT},
	}
	for _, c := range cases {
		if got := put(c.put, c.data); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	text := func(mime string, data []byte, purpose pb.BlobPurpose) pb.Code {
		h := sha256.Sum256(data)
		return put(&pb.BlobPut{Purpose: purpose, Size: uint64(len(data)), Mime: mime, Sha256: h[:]}, data)
	}
	if got := text("text/html", []byte("<b>hi</b>"), pb.BlobPurpose_BLOB_PURPOSE_COMMENT); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Errorf("html comment: %v", got)
	}
	if got := text("text/plain", []byte{0xff, 0xfe, 'x'}, pb.BlobPurpose_BLOB_PURPOSE_COMMENT); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Errorf("non-UTF-8 comment: %v", got)
	}
	if got := text("text/plain; charset=latin1", []byte("x"), pb.BlobPurpose_BLOB_PURPOSE_COMMENT); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Errorf("latin1 comment: %v", got)
	}
	if got := text("text/plain", bytes.Repeat([]byte("x"), 101), pb.BlobPurpose_BLOB_PURPOSE_COMMENT); got != pb.Code_CODE_BLOB_TOO_LARGE {
		t.Errorf("comment over max_comment_length: %v", got)
	}
	if got := text("text/plain", []byte("notes"), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Errorf("text attachment: %v", got)
	}

	// Nothing rejected was applied, the session is healthy.
	if u := a.Self(); len(u.AvatarHash) != 0 {
		t.Fatalf("avatar set by a rejected upload: %x", u.AvatarHash)
	}
	if _, err := a.Request(ctxT(t), &pb.UserStateChange{SelfMute: protoBool(true)}); err != nil {
		t.Fatal(err)
	}
	if hdr, _, _ := a.BlobGet(ctxT(t), bad[:]); hdr == nil || hdr.Code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown blob: %v", hdr)
	}
	if hdr, _, _ := a.BlobGet(ctxT(t), []byte{1, 2, 3}); hdr == nil || hdr.Code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("short hash fetch: %v", hdr)
	}
}

// gate holds blob streams inside the handler to observe the session layer's
// concurrency cap.
type gate struct {
	inner   session.BlobHandler
	hold    atomic.Bool
	cur     atomic.Int32
	max     atomic.Int32
	entered chan struct{}
	release chan struct{}
}

func (g *gate) ServeBlob(ctx context.Context, b *session.BlobStream) {
	if !g.hold.Load() {
		g.inner.ServeBlob(ctx, b)
		return
	}
	n := g.cur.Add(1)
	for {
		m := g.max.Load()
		if n <= m || g.max.CompareAndSwap(m, n) {
			break
		}
	}
	g.entered <- struct{}{}
	<-g.release
	g.inner.ServeBlob(ctx, b)
	g.cur.Add(-1)
}

func TestBlobConcurrencyLimit(t *testing.T) {
	t.Parallel()
	g := &gate{inner: session.Blobs{}, entered: make(chan struct{}, 16), release: make(chan struct{})}
	s := startServer(t, func(_ *config.Config, o *session.Options) { o.Blobs = g })
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	img := fakePNG(t, 4096)
	res, err := a.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", img)
	if err != nil {
		t.Fatal(err)
	}
	g.hold.Store(true)

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	get := func() {
		defer wg.Done()
		_, data, err := a.BlobGet(ctxT(t), res.Hash)
		if err == nil && !bytes.Equal(data, img) {
			t.Error("corrupt blob")
		}
		errs <- err
	}
	for range wire.MaxBlobStreams {
		wg.Add(1)
		go get()
	}
	for range wire.MaxBlobStreams {
		select {
		case <-g.entered:
		case <-time.After(5 * time.Second):
			t.Fatal("streams never reached the handler")
		}
	}
	// Two more while all slots are taken: refused.
	for range 2 {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, _, err := a.BlobGet(ctx, res.Hash)
		cancel()
		if err == nil {
			t.Fatal("a fifth concurrent blob stream was served")
		}
	}
	close(g.release)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("held stream failed: %v", err)
		}
	}
	if m := g.max.Load(); m != int32(wire.MaxBlobStreams) {
		t.Fatalf("max concurrent %d, want %d", m, wire.MaxBlobStreams)
	}
	// Slots are free again.
	if _, _, err := a.BlobGet(ctxT(t), res.Hash); err != nil {
		t.Fatal(err)
	}
}
