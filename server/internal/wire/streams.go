package wire

import (
	"fmt"
	"io"
)

// StreamKind is the first byte of every WebTransport stream; it says what the
// stream carries.
type StreamKind byte

const (
	// StreamControl (client-opened bidi) carries ClientMessage / ServerMessage
	// frames. Exactly one per session, and it must be the first stream.
	StreamControl StreamKind = 0x00
	// StreamBlobGet (client-opened bidi): client writes one BlobGet frame;
	// server answers with one BlobHeader frame, then the raw bytes, then FIN.
	StreamBlobGet StreamKind = 0x01
	// StreamBlobPut (client-opened bidi): client writes one BlobPut frame, the
	// raw bytes and FIN; server answers with one Result frame and FIN.
	StreamBlobPut StreamKind = 0x02
	// StreamVoiceUp (client-opened uni) carries c->s voice datagram bodies,
	// each prefixed by uvarint(len), for oversize frames or clients without
	// datagram support. At most one per session.
	StreamVoiceUp StreamKind = 0x03
	// StreamVideoUp (client-opened uni) carries one GOP of one screen share:
	// a VideoUpHeader, then frames (see video.go). At most
	// MaxVideoUpStreams per session.
	StreamVideoUp StreamKind = 0x04
	// StreamCameraUp (client-opened uni) carries one GOP of one camera, in
	// exactly the StreamVideoUp format (docs/protocol.md section 12).
	StreamCameraUp StreamKind = 0x05
	// StreamVoiceDown (server-opened uni) carries s->c voice datagram bodies
	// in the same framing as StreamVoiceUp.
	StreamVoiceDown StreamKind = 0x13
	// StreamVideoDown (server-opened uni) carries one GOP of one screen share
	// to a viewer: a VideoDownHeader, then frames in the StreamVideoUp
	// framing.
	StreamVideoDown StreamKind = 0x14
	// StreamCameraDown (server-opened uni) carries one GOP of one camera to
	// a viewer, in exactly the StreamVideoDown format.
	StreamCameraDown StreamKind = 0x15
)

// MaxBlobStreams is how many blob streams (fetch + upload) a session may
// have open at once; more are reset.
const MaxBlobStreams = 4

// String names the kind for logs.
func (k StreamKind) String() string {
	switch k {
	case StreamControl:
		return "control"
	case StreamBlobGet:
		return "blob-get"
	case StreamBlobPut:
		return "blob-put"
	case StreamVoiceUp:
		return "voice-up"
	case StreamVoiceDown:
		return "voice-down"
	case StreamVideoUp:
		return "video-up"
	case StreamVideoDown:
		return "video-down"
	case StreamCameraUp:
		return "camera-up"
	case StreamCameraDown:
		return "camera-down"
	}
	return fmt.Sprintf("unknown(0x%02x)", byte(k))
}

// ClientBidi reports whether a client may open a bidirectional stream of
// this kind.
func (k StreamKind) ClientBidi() bool {
	return k == StreamControl || k == StreamBlobGet || k == StreamBlobPut
}

// ClientUni reports whether a client may open a unidirectional stream of
// this kind.
func (k StreamKind) ClientUni() bool {
	return k == StreamVoiceUp || k == StreamVideoUp || k == StreamCameraUp
}

// ReadStreamKind reads the kind byte that starts a stream.
func ReadStreamKind(r io.Reader) (StreamKind, error) {
	if br, ok := r.(io.ByteReader); ok {
		b, err := br.ReadByte()
		return StreamKind(b), err
	}
	var b [1]byte
	if _, err := io.ReadFull(r, b[:]); err != nil {
		return 0, err
	}
	return StreamKind(b[0]), nil
}

// WriteStreamKind writes the kind byte that starts a stream.
func WriteStreamKind(w io.Writer, k StreamKind) error {
	_, err := w.Write([]byte{byte(k)})
	return err
}
