package state

import (
	"bytes"
	"crypto/sha256"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

// upload stores data like the session layer does and runs BlobUploaded.
func (h *harness) upload(c *client, purpose pb.BlobPurpose, target uint32, mime string, data []byte) *pb.Result {
	h.t.Helper()
	hash := model.Hash(sha256.Sum256(data))
	if err := h.st.PutBlob(ctxT(h.t), model.Blob{Hash: hash, Mime: mime, Data: data, Created: h.now}); err != nil {
		h.t.Fatal(err)
	}
	done := make(chan *pb.Result, 1)
	h.a.handle(&BlobUploaded{Session: c.session, Put: &pb.BlobPut{Purpose: purpose, TargetId: target, Size: uint64(len(data)), Mime: mime, Sha256: hash[:]}, Hash: hash, Done: done})
	h.a.afterDrain()
	return <-done
}

func lastUserState(conn *tconn, s model.SessionID) *pb.UserState {
	us := userStates(conn.all(), s)
	if len(us) == 0 {
		return nil
	}
	return us[len(us)-1]
}

var pngBytes = append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{7}, 64)...)

func TestBlobAvatarSelfBroadcastAndPersist(t *testing.T) {
	h := newHarness(t, nil)
	id, err := h.st.CreateUser(ctxT(t), model.RegisteredUser{Name: "reg"}, model.UserKey{Fingerprint: fpOf("reg")})
	if err != nil {
		t.Fatal(err)
	}
	_, a := h.join("reg", withFP(fpOf("reg")))
	bconn, _ := h.join("b")

	res := h.upload(a, pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", pngBytes)
	want := sha256.Sum256(pngBytes)
	if res.Code != pb.Code_CODE_OK || !bytes.Equal(res.Hash, want[:]) {
		t.Fatalf("avatar upload: %v", res)
	}
	if a.avatarHash != want {
		t.Fatal("avatar hash not set")
	}
	if us := lastUserState(bconn, a.session); us == nil || !bytes.Equal(us.AvatarHash, want[:]) || us.Actor != uint32(a.session) {
		t.Fatalf("b did not see the avatar delta: %v", us)
	}
	if u, err := h.st.User(ctxT(t), id); err != nil || u.AvatarHash != want {
		t.Fatalf("avatar not persisted: %v %x", err, u.AvatarHash)
	}
	// Explicit target = own session works too.
	if res := h.upload(a, pb.BlobPurpose_BLOB_PURPOSE_AVATAR, uint32(a.session), "image/png", pngBytes); res.Code != pb.Code_CODE_OK {
		t.Fatalf("self by session: %v", res)
	}

	// reset_avatar (UserStateChange) clears it and persists the clear.
	h.mustOK(a, &pb.UserStateChange{ResetAvatar: proto.Bool(true)})
	if us := lastUserState(bconn, a.session); us == nil || us.AvatarHash == nil || len(us.AvatarHash) != 0 {
		t.Fatalf("reset delta: %v", us)
	}
	if u, _ := h.st.User(ctxT(t), id); !u.AvatarHash.IsZero() || !a.avatarHash.IsZero() {
		t.Fatal("reset not applied")
	}
}

func TestBlobOtherUsersContent(t *testing.T) {
	h := newHarness(t, nil)
	_, a := h.join("a")
	_, b := h.join("b")
	_, adm := h.join("adm")
	h.admin(adm)
	h.upload(b, pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", pngBytes)
	before := b.avatarHash

	for _, p := range []pb.BlobPurpose{pb.BlobPurpose_BLOB_PURPOSE_AVATAR, pb.BlobPurpose_BLOB_PURPOSE_COMMENT} {
		mime := "image/png"
		data := append(slicesClone(pngBytes), 1)
		if p == pb.BlobPurpose_BLOB_PURPOSE_COMMENT {
			mime, data = "text/markdown", []byte("hijacked")
		}
		if res := h.upload(a, p, uint32(b.session), mime, data); res.Code != pb.Code_CODE_PERMISSION_DENIED {
			t.Fatalf("%v on another user without ResetUserContent: %v", p, res)
		}
		if res := h.upload(adm, p, uint32(b.session), mime, data); res.Code != pb.Code_CODE_INVALID_ARGUMENT {
			t.Fatalf("%v on another user with ResetUserContent: %v", p, res)
		}
		if res := h.upload(a, p, 999, mime, data); res.Code != pb.Code_CODE_NOT_FOUND {
			t.Fatalf("%v on unknown session: %v", p, res)
		}
	}
	if b.avatarHash != before || b.comment != "" {
		t.Fatal("another user's content changed")
	}
	// The admin may clear it (core UserStateChange path).
	h.mustOK(adm, &pb.UserStateChange{Session: uint32(b.session), ResetAvatar: proto.Bool(true)})
	if !b.avatarHash.IsZero() {
		t.Fatal("admin reset failed")
	}
	if got := h.code(a, &pb.UserStateChange{Session: uint32(adm.session), ResetAvatar: proto.Bool(true)}); got != pb.Code_CODE_ADMIN_PROTECTED && got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("unprivileged reset: %v", got)
	}
}

func slicesClone(b []byte) []byte { return append([]byte(nil), b...) }

func TestBlobComment(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.InlineTextThreshold = 8; c.MaxCommentLength = 40 })
	id, _ := h.st.CreateUser(ctxT(t), model.RegisteredUser{Name: "reg"}, model.UserKey{Fingerprint: fpOf("reg")})
	_, a := h.join("reg", withFP(fpOf("reg")))
	bconn, _ := h.join("b")

	long := []byte("a long **markdown** comment")
	res := h.upload(a, pb.BlobPurpose_BLOB_PURPOSE_COMMENT, 0, "text/markdown", long)
	want := sha256.Sum256(long)
	if res.Code != pb.Code_CODE_OK || !bytes.Equal(res.Hash, want[:]) {
		t.Fatalf("comment upload: %v", res)
	}
	us := lastUserState(bconn, a.session)
	if us == nil || !bytes.Equal(us.CommentHash, want[:]) || us.Comment != nil {
		t.Fatalf("comment delta: %v", us)
	}
	if u, _ := h.st.User(ctxT(t), id); u.CommentHash != want || u.Comment != string(long) {
		t.Fatalf("comment not persisted: %+v", u)
	}
	// A short text blob is sent inline like a UserStateChange comment.
	res = h.upload(a, pb.BlobPurpose_BLOB_PURPOSE_COMMENT, 0, "text/plain", []byte("hi"))
	if res.Code != pb.Code_CODE_OK {
		t.Fatal(res)
	}
	if us := lastUserState(bconn, a.session); us.GetComment() != "hi" || len(us.CommentHash) != 0 {
		t.Fatalf("short comment delta: %v", us)
	}
	// Over max_comment_length (the session layer checks it too).
	tooLong := bytes.Repeat([]byte("x"), 41)
	if res := h.upload(a, pb.BlobPurpose_BLOB_PURPOSE_COMMENT, 0, "text/plain", tooLong); res.Code != pb.Code_CODE_TEXT_TOO_LONG {
		t.Fatalf("too long: %v", res)
	}
}

func TestBlobChannelDescription(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.InlineTextThreshold = 8 })
	_, adm := h.join("adm")
	h.admin(adm)
	ch := h.newChannel(adm, model.RootChannel, "room")
	uconn, u := h.join("u")

	desc := []byte("# Room\n\nA long description of the room.")
	want := sha256.Sum256(desc)
	if res := h.upload(u, pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION, uint32(ch), "text/markdown", desc); res.Code != pb.Code_CODE_PERMISSION_DENIED || res.ChannelId != uint32(ch) {
		t.Fatalf("description without Write: %v", res)
	}
	if res := h.upload(adm, pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION, 4242, "text/markdown", desc); res.Code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown channel: %v", res)
	}
	mark := uconn.mark()
	res := h.upload(adm, pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION, uint32(ch), "text/markdown", desc)
	if res.Code != pb.Code_CODE_OK || !bytes.Equal(res.Hash, want[:]) {
		t.Fatalf("description upload: %v", res)
	}
	var cs *pb.ChannelState
	for _, m := range uconn.since(mark) {
		if c := m.GetChannelState(); c != nil && c.ChannelId == uint32(ch) {
			cs = c
		}
	}
	if cs == nil || !bytes.Equal(cs.DescriptionHash, want[:]) {
		t.Fatalf("description delta: %v", cs)
	}
	chans, _ := h.st.Channels(ctxT(t))
	found := false
	for _, c := range chans {
		if c.ID == ch {
			found = c.DescriptionHash == want && c.Description == string(desc)
		}
	}
	if !found {
		t.Fatal("description not persisted")
	}
}

func TestBlobAttachmentRecorded(t *testing.T) {
	h := newHarness(t, nil)
	_, a := h.join("a")
	res := h.upload(a, pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", pngBytes)
	if res.Code != pb.Code_CODE_OK {
		t.Fatal(res)
	}
	if st := h.a.checkAttachments(a, [][]byte{res.Hash}); st != nil {
		t.Fatalf("own attachment: %v", st)
	}
	_, b := h.join("b")
	if st := h.a.checkAttachments(b, [][]byte{res.Hash}); st != nil {
		t.Fatalf("forwarded attachment: %v", st)
	}
	if st := h.a.checkAttachments(b, [][]byte{make([]byte, 32)}); st == nil || st.Code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown attachment: %v", st)
	}
	if st := h.a.checkAttachments(b, [][]byte{{1, 2}}); st == nil || st.Code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("short hash: %v", st)
	}
	// Bad purpose.
	if res := h.upload(a, pb.BlobPurpose_BLOB_PURPOSE_UNSPECIFIED, 0, "image/png", pngBytes); res.Code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("unspecified purpose: %v", res)
	}
}

func TestPruneBlobs(t *testing.T) {
	h := newHarness(t, nil)
	old := time.Now().Add(-h.cfg.BlobGCAge - 24*time.Hour)
	put := func(s string) model.Hash {
		hash := model.Hash(sha256.Sum256([]byte(s)))
		if err := h.st.PutBlob(ctxT(t), model.Blob{Hash: hash, Mime: "text/plain", Data: []byte(s), Created: old}); err != nil {
			t.Fatal(err)
		}
		return hash
	}
	online, stored, desc, orphan := put("online avatar"), put("stored comment"), put("description"), put("orphan")
	if _, err := h.st.CreateUser(ctxT(t), model.RegisteredUser{Name: "off", CommentHash: stored}, model.UserKey{Fingerprint: fpOf("off")}); err != nil {
		t.Fatal(err)
	}
	_, a := h.join("a")
	a.avatarHash = online
	h.a.chans[model.RootChannel].DescriptionHash = desc
	fresh := model.Hash(sha256.Sum256([]byte("fresh")))
	_ = h.st.PutBlob(ctxT(t), model.Blob{Hash: fresh, Mime: "text/plain", Data: []byte("fresh"), Created: time.Now()})

	ctx, cancel := contextWithCancel()
	stopped := make(chan struct{})
	go func() { _ = h.a.Run(ctx); close(stopped) }()
	defer func() { cancel(); <-stopped }()
	n, err := PruneBlobs(ctxT(t), h.a, h.st, time.Now())
	if err != nil || n != 1 {
		t.Fatalf("pruned %d, %v", n, err)
	}
	for _, k := range []model.Hash{online, stored, desc, fresh} {
		if _, err := h.st.GetBlob(ctxT(t), k); err != nil {
			t.Fatalf("referenced/fresh blob pruned: %v", err)
		}
	}
	if _, err := h.st.GetBlob(ctxT(t), orphan); err == nil {
		t.Fatal("orphan kept")
	}
}

// A guest (unregistered key) keeps their avatar across sessions: it is
// stored by key fingerprint, given back on the next join with that key (and
// to no other key), cleared by a reset, and kept by blob garbage collection.
func TestGuestAvatarPersistsAcrossSessions(t *testing.T) {
	h := newHarness(t, nil)
	_, g := h.join("guest", withFP(fpOf("guest")))
	if res := h.upload(g, pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", pngBytes); res.Code != pb.Code_CODE_OK {
		t.Fatalf("avatar upload: %v", res)
	}
	want := model.Hash(sha256.Sum256(pngBytes))
	h.leave(g)

	_, g = h.join("guest", withFP(fpOf("guest")))
	if g.avatarHash != want {
		t.Fatalf("guest avatar lost on rejoin: %x", g.avatarHash)
	}
	_, other := h.join("other", withFP(fpOf("other")))
	if !other.avatarHash.IsZero() {
		t.Fatal("another key got the guest's avatar")
	}

	// Kept by garbage collection while the guest is away.
	h.leave(g)
	ctx, cancel := contextWithCancel()
	stopped := make(chan struct{})
	go func() { _ = h.a.Run(ctx); close(stopped) }()
	if _, err := PruneBlobs(ctxT(t), h.a, h.st, time.Now().Add(h.cfg.BlobGCAge+24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	cancel()
	<-stopped
	if _, err := h.st.GetBlob(ctxT(t), want); err != nil {
		t.Fatalf("an away guest's avatar was pruned: %v", err)
	}

	// A reset is remembered too.
	_, g = h.join("guest", withFP(fpOf("guest")))
	h.mustOK(g, &pb.UserStateChange{ResetAvatar: proto.Bool(true)})
	h.leave(g)
	if _, g = h.join("guest", withFP(fpOf("guest"))); !g.avatarHash.IsZero() {
		t.Fatal("reset avatar came back")
	}
}
