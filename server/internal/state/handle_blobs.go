package state

// Wave 3 (blobs agent) owns this file.

import (
	"slices"
	"unicode/utf8"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
)

// handleBlobUploaded applies a stored blob: AVATAR / COMMENT set the
// uploader's avatar_hash / comment (another user's can only be cleared, with
// ResetUserContent, through UserStateChange); CHANNEL_DESCRIPTION needs Write
// on target_id; ATTACHMENT is only recorded so a later TextMessageSend may
// reference it. Returns the Result for the upload stream (hash set on OK).
//
// The session layer has already checked size, mime type, UTF-8 and the hash,
// and stored the blob.
func (a *Actor) handleBlobUploaded(b *BlobUploaded) *pb.Result {
	c, ok := a.clients[b.Session]
	if !ok {
		return statusf(pb.Code_CODE_NOT_FOUND, "session is gone").result()
	}
	if b.Put == nil || b.Hash.IsZero() {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "missing blob").result()
	}
	k := &call{c: c}
	var st *Status
	switch b.Put.Purpose {
	case pb.BlobPurpose_BLOB_PURPOSE_AVATAR:
		st = a.applyAvatar(k, b.Put.TargetId, b.Hash)
	case pb.BlobPurpose_BLOB_PURPOSE_COMMENT:
		st = a.applyComment(k, b.Put.TargetId, b.Hash)
	case pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION:
		st = a.applyDescription(k, b.Put.TargetId, b.Hash)
	case pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT:
		a.recordAttachment(c, b.Hash)
	default:
		st = statusf(pb.Code_CODE_INVALID_ARGUMENT, "unknown blob purpose")
	}
	if st != nil {
		return st.result()
	}
	return &pb.Result{Code: pb.Code_CODE_OK, Hash: slices.Clone(b.Hash[:])}
}

// otherUserContent answers an upload aimed at another user's avatar or
// comment: with ResetUserContent it may only be cleared (UserStateChange),
// never replaced, so the upload fails either way.
func (a *Actor) otherUserContent(k *call, target *client, what string) *Status {
	if st := protected(k.c, target); st != nil {
		return st
	}
	if st := a.need(k.c, model.RootChannel, model.PermResetUserContent); st != nil {
		return st
	}
	return statusf(pb.Code_CODE_INVALID_ARGUMENT, "another user's %s can only be cleared", what)
}

func (a *Actor) applyAvatar(k *call, target uint32, h model.Hash) *Status {
	t, st := a.target(k, target)
	if st != nil {
		return st
	}
	if t != k.c {
		return a.otherUserContent(k, t, "avatar")
	}
	if t.avatarHash == h {
		return nil
	}
	t.avatarHash = h
	a.broadcastUser(t, &pb.UserState{Session: uint32(t.session), Actor: uint32(k.c.session), AvatarHash: hashBytes(h)})
	a.storeUser(t)
	return nil
}

func (a *Actor) applyComment(k *call, target uint32, h model.Hash) *Status {
	t, st := a.target(k, target)
	if st != nil {
		return st
	}
	if t != k.c {
		return a.otherUserContent(k, t, "comment")
	}
	text, st := a.blobText(h)
	if st != nil {
		return st
	}
	// The UserStateChange path checks the length, decides inline vs hash,
	// broadcasts and persists.
	return a.handleUserStateChange(k, &pb.UserStateChange{Comment: &text})
}

func (a *Actor) applyDescription(k *call, target uint32, h model.Hash) *Status {
	ch, st := a.channel(target)
	if st != nil {
		return st
	}
	if st := a.need(k.c, ch.ID, model.PermWrite); st != nil {
		return st
	}
	text, st := a.blobText(h)
	if st != nil {
		return st
	}
	return a.handleChannelUpdate(k, &pb.ChannelUpdate{ChannelId: uint32(ch.ID), Description: &text})
}

// blobText loads a (small) text blob the session layer just stored.
func (a *Actor) blobText(h model.Hash) (string, *Status) {
	ctx, cancel := a.storeCtx()
	defer cancel()
	b, err := a.store().GetBlob(ctx, h)
	if err != nil {
		a.log.Error("state: load uploaded text blob", "err", err)
		return "", statusf(pb.Code_CODE_INTERNAL, "could not load the uploaded text")
	}
	if uint32(len(b.Data)) > a.cfg.MaxCommentLength {
		return "", statusf(pb.Code_CODE_TEXT_TOO_LONG, "text longer than %d bytes", a.cfg.MaxCommentLength)
	}
	if !utf8.Valid(b.Data) {
		return "", statusf(pb.Code_CODE_INVALID_ARGUMENT, "text is not UTF-8")
	}
	return string(b.Data), nil
}
