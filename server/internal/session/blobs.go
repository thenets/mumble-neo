package session

import (
	"context"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// BlobStream is one blob stream (kind 0x01 fetch or 0x02 upload) of an
// admitted session, kind byte already consumed.
type BlobStream struct {
	Kind wire.StreamKind
	// Stream is the raw bidi stream (write replies to it, Close for FIN).
	Stream transport.Stream
	// Reader wraps Stream for framed reads; use Reader.Raw() for the raw
	// bytes after the BlobPut frame (never read Stream directly).
	Reader  *wire.Reader
	Session model.SessionID
	// Manager gives access to the store (Store()), config (Config()), the
	// actor (Actor(): Submit state.BlobUploaded / state.Func) and logger.
	Manager *Manager
	// quota is the session's upload byte bucket (nil = unlimited).
	quota *uploadQuota
}

// BlobHandler serves blob streams. ServeBlob runs on its own goroutine; the
// session layer has already enforced the limit of wire.MaxBlobStreams
// concurrent streams per session, and releases the slot when ServeBlob
// returns. ctx ends with the session. The handler must close or reset the
// stream before returning.
type BlobHandler interface {
	ServeBlob(ctx context.Context, b *BlobStream)
}

// BlobHandlerFunc adapts a function to BlobHandler.
type BlobHandlerFunc func(ctx context.Context, b *BlobStream)

// ServeBlob implements BlobHandler.
func (f BlobHandlerFunc) ServeBlob(ctx context.Context, b *BlobStream) { f(ctx, b) }

// UnimplementedBlobs answers every blob request with CODE_UNIMPLEMENTED.
// It is the safe fallback when Options.Blobs is nil (tests that do not
// exercise blobs); the server always installs the real blob handler.
type UnimplementedBlobs struct{}

// ServeBlob implements BlobHandler.
func (UnimplementedBlobs) ServeBlob(_ context.Context, b *BlobStream) {
	_ = b.Stream.SetDeadline(time.Now().Add(10 * time.Second))
	switch b.Kind {
	case wire.StreamBlobGet:
		var get pb.BlobGet
		if err := b.Reader.Read(&get); err != nil {
			b.Stream.CancelWrite(transport.StreamCodeRefused)
			return
		}
		_ = wire.WriteFrame(b.Stream, &pb.BlobHeader{Hash: get.Hash, Code: pb.Code_CODE_UNIMPLEMENTED})
	default:
		var put pb.BlobPut
		if err := b.Reader.Read(&put); err != nil {
			b.Stream.CancelWrite(transport.StreamCodeRefused)
			return
		}
		b.Stream.CancelRead(transport.StreamCodeRefused)
		_ = wire.WriteFrame(b.Stream, &pb.Result{Code: pb.Code_CODE_UNIMPLEMENTED, Message: "blob upload is not implemented yet"})
	}
	_ = b.Stream.Close()
}
