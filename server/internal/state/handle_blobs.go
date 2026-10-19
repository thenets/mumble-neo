package state

// Wave 3 (blobs agent) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handleBlobUploaded applies a stored blob: AVATAR / COMMENT set the
// uploader's (or, with ResetUserContent, clear another user's) avatar_hash /
// comment_hash; CHANNEL_DESCRIPTION needs Write on target_id; ATTACHMENT is
// only recorded so a later TextMessageSend may reference it. Returns the
// Result for the upload stream (hash set on OK).
func (a *Actor) handleBlobUploaded(b *BlobUploaded) *pb.Result {
	return unimplemented("blob upload").result()
}
