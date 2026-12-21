package session_test

import (
	"crypto/sha256"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
)

func (s *testServer) hasBlob(t *testing.T, data []byte) bool {
	t.Helper()
	h := model.Hash(sha256.Sum256(data))
	have, err := s.m.Store().HasBlobs(ctxT(t), []model.Hash{h})
	if err != nil {
		t.Fatal(err)
	}
	return have[h]
}

func attachmentPut(data []byte) *pb.BlobPut {
	sum := sha256.Sum256(data)
	return &pb.BlobPut{Purpose: pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, Size: uint64(len(data)), Mime: "image/png", Sha256: sum[:]}
}

// An upload the actor would refuse is answered from its header, before any
// body byte, and nothing is stored.
func TestBlobUploadRefusedBeforeBody(t *testing.T) {
	t.Parallel()
	s := startServer(t, withBlobs)
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))

	// Channel description without Write: refused from the header alone.
	desc := []byte("a description long enough to need its own blob, really")
	sum := sha256.Sum256(desc)
	up, err := bob.BlobPutOpen(ctxT(t), &pb.BlobPut{Purpose: pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION,
		Size: uint64(len(desc)), Mime: "text/plain", Sha256: sum[:]})
	if err != nil {
		t.Fatal(err)
	}
	res, err := up.Result(3 * time.Second)
	if err != nil || res.Code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("description without Write, no body sent: %v %v", res, err)
	}

	// Someone else's avatar, body sent: refused and not stored.
	img := fakePNG(t, 1000)
	_, err = bob.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_AVATAR, alice.Session(), "image/png", img)
	if neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("other's avatar: %v", err)
	}
	if s.hasBlob(t, img) {
		t.Fatal("a refused upload was stored")
	}
}

// Each session may upload a bounded number of bytes per minute.
func TestBlobUploadQuota(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, o *session.Options) {
		withBlobs(c, o)
		c.MaxAttachmentBytes = 256 << 10
		c.BlobUploadBytesPerMinute = 512 << 10
	})
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	for i := 0; i < 2; i++ {
		if _, err := a.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", fakePNG(t, 200<<10)); err != nil {
			t.Fatalf("upload %d: %v", i, err)
		}
	}
	img := fakePNG(t, 200<<10)
	if _, err := a.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", img); neoclient.CodeOf(err) != pb.Code_CODE_RATE_LIMITED {
		t.Fatalf("upload over the quota: %v", err)
	}
	if s.hasBlob(t, img) {
		t.Fatal("rate-limited upload stored")
	}
	// Another session has its own quota.
	b := neoclient.Join(t, s.url, s.opts("b", 2))
	if _, err := b.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", img); err != nil {
		t.Fatal(err)
	}
}

// The store holds at most -blob-store-max-bytes of blobs; content already
// stored can still be uploaded again.
func TestBlobStoreCap(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, o *session.Options) {
		withBlobs(c, o)
		c.BlobStoreMaxBytes = 300 << 10
	})
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	first := fakePNG(t, 200<<10)
	if _, err := a.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", first); err != nil {
		t.Fatal(err)
	}
	second := fakePNG(t, 200<<10)
	if _, err := a.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", second); neoclient.CodeOf(err) != pb.Code_CODE_BLOB_TOO_LARGE {
		t.Fatalf("upload past the store cap: %v", err)
	}
	if s.hasBlob(t, second) {
		t.Fatal("upload past the cap stored")
	}
	if _, err := a.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", first); err != nil {
		t.Fatalf("re-upload of stored content: %v", err)
	}
}

func TestBlobPendingCapAndExpiry(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, o *session.Options) {
		withBlobs(c, o)
		c.BlobStoreMaxBytes = 512 << 10
		c.MaxAttachmentBytes = 128 << 10
	})
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))
	first, second, avatar := fakePNG(t, 100<<10), fakePNG(t, 100<<10), fakePNG(t, 100<<10)
	attach := func(c *neoclient.Client, img []byte) (*pb.Result, error) {
		return c.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", img)
	}
	one, err := attach(alice, first)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := attach(bob, second); neoclient.CodeOf(err) != pb.Code_CODE_RATE_LIMITED {
		t.Fatalf("another session exceeded the pending quota: %v", err)
	}
	if _, err := attach(bob, first); err != nil {
		t.Fatalf("deduplicated pending upload: %v", err)
	}
	if _, err := bob.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", avatar); err != nil {
		t.Fatalf("pending attachments blocked a new avatar: %v", err)
	}
	send := func(c *neoclient.Client, h []byte) error {
		_, err := c.Request(ctxT(t), &pb.TextMessageSend{ChannelIds: []uint32{0}, Attachments: [][]byte{h}})
		return err
	}
	if err := send(alice, one.Hash); err != nil {
		t.Fatal(err)
	}
	two, err := attach(bob, second)
	if err != nil {
		t.Fatalf("published attachment still counts against quota: %v", err)
	}

	if n, err := s.m.Store().PrunePendingBlobs(ctxT(t), time.Now().Add(6*time.Minute)); err != nil || n != 1 {
		t.Fatalf("prune unpublished attachment: count %d, %v", n, err)
	}
	if err := send(bob, two.Hash); neoclient.CodeOf(err) != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("expired attachment was accepted from the uploader: %v", err)
	}
	if _, err := attach(alice, fakePNG(t, 100<<10)); err != nil {
		t.Fatalf("unused attachment still counts against quota: %v", err)
	}
	if s.hasBlob(t, second) || !s.hasBlob(t, first) || !s.hasBlob(t, avatar) {
		t.Fatal("expiry did not distinguish abandoned content from the published attachment and avatar")
	}
}

// An upload that stalls below the minimum throughput is aborted.
func TestBlobUploadTooSlow(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, o *session.Options) {
		withBlobs(c, o)
		o.UploadGrace = 500 * time.Millisecond
		o.UploadCheckEvery = 200 * time.Millisecond
	})
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	img := fakePNG(t, 100<<10)
	up, err := a.BlobPutOpen(ctxT(t), attachmentPut(img))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := up.Write(img[:1024]); err != nil {
		t.Fatal(err)
	}
	res, err := up.Result(5 * time.Second)
	if err != nil || res.Code == pb.Code_CODE_OK {
		t.Fatalf("stalled upload: %v %v", res, err)
	}
	// The session is fine and the slot is free.
	if _, err := a.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", fakePNG(t, 1000)); err != nil {
		t.Fatal(err)
	}
}

// Uploads in flight across all sessions are bounded by their declared size.
func TestBlobUploadsInFlightCap(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, o *session.Options) {
		withBlobs(c, o)
		c.MaxAttachmentBytes = 256 << 10
		c.BlobUploadsInFlightBytes = 300 << 10
	})
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	b := neoclient.Join(t, s.url, s.opts("b", 2))
	held := fakePNG(t, 200<<10)
	up, err := a.BlobPutOpen(ctxT(t), attachmentPut(held))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := up.Write(held[:1024]); err != nil {
		t.Fatal(err)
	}
	// Wait until the server has reserved the held upload. Racing b against
	// it instead (retrying b until RATE_LIMITED) let b's upload win when
	// the server was slow to read a's header: a was then the one refused
	// (its stream reset with code 3), b's retries ran into b's own upload
	// quota, also RATE_LIMITED, and the test went on to write to a's dead
	// stream.
	deadline := time.Now().Add(10 * time.Second)
	for s.m.BlobsInFlight() != int64(len(held)) {
		if time.Now().After(deadline) {
			t.Fatalf("the held upload was never reserved (%d bytes in flight)", s.m.BlobsInFlight())
		}
		time.Sleep(5 * time.Millisecond)
	}
	_, err = b.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", fakePNG(t, 200<<10))
	if code := neoclient.CodeOf(err); code != pb.Code_CODE_RATE_LIMITED || !strings.Contains(err.Error(), "uploads in progress") {
		t.Fatalf("second upload while 200 KiB are in flight: %v", err)
	}
	if _, err := up.Write(held[1024:]); err != nil {
		t.Fatal(err)
	}
	if err := up.Finish(); err != nil {
		t.Fatal(err)
	}
	if res, err := up.Result(5 * time.Second); err != nil || res.Code != pb.Code_CODE_OK {
		t.Fatalf("held upload: %v %v", res, err)
	}
	if _, err := b.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", fakePNG(t, 200<<10)); err != nil {
		t.Fatalf("after the held upload finished: %v", err)
	}
}
