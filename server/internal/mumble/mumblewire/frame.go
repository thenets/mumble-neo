package mumblewire

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sync"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
)

// TCP control frame layout (big endian):
//
//	[type u16][length u32][payload: length bytes]
//
// The payload is the protobuf encoding of the mumblepb message for that type,
// except for UDPTunnel, whose payload is a raw voice or ping packet in the
// same format as on UDP but not encrypted (mumblepb.UDPTunnel.Packet is never
// protobuf-encoded on the wire, whatever Mumble.proto suggests).

// HeaderSize is the size of a frame header: type u16 and length u32.
const HeaderSize = 6

// DefaultMaxFrameSize is the largest payload a Reader accepts unless told
// otherwise: murmur's own limit (0x7fffff, src/Connection.cpp), so anything a
// stock server would take fits.
const DefaultMaxFrameSize = 0x7fffff

// ErrFrameTooLarge is returned when a frame's declared payload length exceeds
// the Reader's limit (or a payload given to Writer exceeds the u32 length).
// The caller must treat the connection as broken.
var ErrFrameTooLarge = errors.New("mumblewire: control frame too large")

// Frame is one control frame: its type and its raw payload.
type Frame struct {
	Type    MessageType
	Payload []byte
}

// Reader reads control frames from a stream. It buffers, so once a stream is
// wrapped every read must go through it. It is not safe for concurrent use.
type Reader struct {
	br  *bufio.Reader
	max int
	hdr [HeaderSize]byte
}

// NewReader wraps r with a limit of DefaultMaxFrameSize. If r is already a
// *bufio.Reader it is used directly.
func NewReader(r io.Reader) *Reader {
	br, ok := r.(*bufio.Reader)
	if !ok {
		br = bufio.NewReaderSize(r, 16<<10)
	}
	return &Reader{br: br, max: DefaultMaxFrameSize}
}

// SetMaxFrameSize changes the largest payload accepted (at least 0).
func (r *Reader) SetMaxFrameSize(n int) { r.max = max(n, 0) }

// ReadFrame reads the next frame. The payload is a fresh slice owned by the
// caller. It returns io.EOF only on a clean end of stream before any byte of a
// frame, io.ErrUnexpectedEOF for a truncated frame and ErrFrameTooLarge for an
// oversize one (whose payload is not read).
func (r *Reader) ReadFrame() (Frame, error) {
	if _, err := io.ReadFull(r.br, r.hdr[:]); err != nil {
		return Frame{}, err
	}
	t := MessageType(binary.BigEndian.Uint16(r.hdr[0:2]))
	n := binary.BigEndian.Uint32(r.hdr[2:6])
	if uint64(n) > uint64(r.max) {
		return Frame{Type: t}, fmt.Errorf("%w: %s of %d bytes", ErrFrameTooLarge, t, n)
	}
	payload := make([]byte, n)
	if _, err := io.ReadFull(r.br, payload); err != nil {
		if err == io.EOF {
			err = io.ErrUnexpectedEOF
		}
		return Frame{Type: t}, err
	}
	return Frame{Type: t, Payload: payload}, nil
}

// ReadMessage reads the next frame and decodes it (see DecodeMessage). For a frame
// of an unknown type it returns the type, a nil message and a nil error: the
// frame is consumed and the caller may ignore it, as Mumble does.
func (r *Reader) ReadMessage() (MessageType, proto.Message, error) {
	f, err := r.ReadFrame()
	if err != nil {
		return f.Type, nil, err
	}
	m, err := DecodeMessage(f)
	return f.Type, m, err
}

// DecodeMessage turns a frame into its message: a *mumblepb.UDPTunnel holding the
// raw packet for UDPTunnel, the unmarshalled message for the other known
// types, and nil (no error) for an unknown type. Required proto2 fields are
// enforced, as upstream's ParseFromArray does.
func DecodeMessage(f Frame) (proto.Message, error) {
	if f.Type == TypeUDPTunnel {
		return &mumblepb.UDPTunnel{Packet: f.Payload}, nil
	}
	m := NewMessage(f.Type)
	if m == nil {
		return nil, nil
	}
	if err := proto.Unmarshal(f.Payload, m); err != nil {
		return nil, fmt.Errorf("mumblewire: decode %s: %w", f.Type, err)
	}
	return m, nil
}

// EncodeMessage returns the frame for m. A *mumblepb.UDPTunnel's Packet becomes the
// raw payload.
func EncodeMessage(m proto.Message) (Frame, error) {
	t, ok := TypeOf(m)
	if !ok {
		return Frame{}, fmt.Errorf("mumblewire: %T is not a Mumble control message", m)
	}
	if tun, ok := m.(*mumblepb.UDPTunnel); ok {
		return Frame{Type: t, Payload: tun.GetPacket()}, nil
	}
	b, err := proto.Marshal(m)
	if err != nil {
		return Frame{}, fmt.Errorf("mumblewire: encode %s: %w", t, err)
	}
	return Frame{Type: t, Payload: b}, nil
}

// AppendFrame appends the header and payload of one frame to dst.
func AppendFrame(dst []byte, t MessageType, payload []byte) []byte {
	dst = binary.BigEndian.AppendUint16(dst, uint16(t))
	dst = binary.BigEndian.AppendUint32(dst, uint32(len(payload)))
	return append(dst, payload...)
}

// Writer writes control frames to a stream. Each frame goes out in a single
// Write call, and Writer is safe for concurrent use, so goroutines can share
// one connection without interleaving frames.
type Writer struct {
	mu  sync.Mutex
	w   io.Writer
	buf []byte
}

// NewWriter wraps w. Writes are not buffered beyond one frame: there is
// nothing to flush.
func NewWriter(w io.Writer) *Writer { return &Writer{w: w} }

// WriteFrame writes one frame.
func (w *Writer) WriteFrame(t MessageType, payload []byte) error {
	if uint64(len(payload)) > 0xffffffff {
		return ErrFrameTooLarge
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf = AppendFrame(w.buf[:0], t, payload)
	_, err := w.w.Write(w.buf)
	if cap(w.buf) > 64<<10 {
		w.buf = nil // do not pin a large avatar's buffer
	}
	return err
}

// WriteMessage encodes m (see EncodeMessage) and writes it as one frame.
func (w *Writer) WriteMessage(m proto.Message) error {
	f, err := EncodeMessage(m)
	if err != nil {
		return err
	}
	return w.WriteFrame(f.Type, f.Payload)
}
