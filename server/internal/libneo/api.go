package libneo

import (
	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/server/internal/libneo/lnpb"
	"github.com/mumble-neo/server/internal/pb"
)

// The operations behind the rest of the ABI. Each validates its arguments
// (so the C layer's contract is already enforced) and, until the facade is
// built, returns ErrNotImplemented.

// Connect starts connecting with opts (an lnpb.ConnectOptions); progress
// comes as Status events.
func (c *Client) Connect(opts []byte) int32 {
	var o lnpb.ConnectOptions
	if err := proto.Unmarshal(opts, &o); err != nil || o.GetAddress() == "" {
		return ErrInvalid
	}
	return ErrNotImplemented
}

// Disconnect closes the session and stops reconnecting.
func (c *Client) Disconnect() int32 { return ErrNotImplemented }

// RetryNow skips the wait before the next reconnect attempt.
func (c *Client) RetryNow() int32 { return ErrNotImplemented }

// Send sends msg (a neo.v1.ClientMessage) and returns the request id the
// core assigned (> 0), or an error code.
func (c *Client) Send(msg []byte) int64 {
	var m pb.ClientMessage
	if err := proto.Unmarshal(msg, &m); err != nil || m.GetMsg() == nil {
		return ErrInvalid
	}
	return ErrNotImplemented
}

// SendVoice seals and sends one Opus frame to target (0 your channel, 1-30
// a voice target, 31 loopback).
func (c *Client) SendVoice(target uint8, seq uint16, flags uint8, pos *[3]float32, opus []byte) int32 {
	if target > 31 || flags&^(VoiceTerminator|VoicePositional) != 0 || (flags&VoicePositional != 0) != (pos != nil) {
		return ErrInvalid
	}
	return ErrNotImplemented
}

// BlobGet starts fetching the blob with this SHA-256; it returns the
// transfer id (> 0) its BlobEvents carry, or an error code.
func (c *Client) BlobGet(hash []byte) int64 {
	if len(hash) != 32 {
		return ErrInvalid
	}
	return ErrNotImplemented
}

// BlobPut starts uploading data with the metadata in put (an lnpb.BlobPut);
// it returns the transfer id (> 0), or an error code.
func (c *Client) BlobPut(put, data []byte) int64 {
	var p lnpb.BlobPut
	if err := proto.Unmarshal(put, &p); err != nil || len(data) == 0 {
		return ErrInvalid
	}
	return ErrNotImplemented
}

// BlobCancel cancels a transfer; its BlobEvent says cancelled.
func (c *Client) BlobCancel(id int64) int32 {
	if id <= 0 {
		return ErrInvalid
	}
	return ErrNotImplemented
}
