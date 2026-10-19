// Wave 0 (integrator) owns this file.

package wire

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"

	"google.golang.org/protobuf/encoding/protodelim"
	"google.golang.org/protobuf/proto"
)

// MaxFrameSize is the largest protobuf message (excluding its length prefix)
// allowed on a control or blob stream: 256 KiB.
const MaxFrameSize = 256 << 10

// ErrFrameTooLarge is returned when a frame's declared or actual size exceeds
// MaxFrameSize. The caller must treat the stream as broken.
var ErrFrameTooLarge = errors.New("wire: frame exceeds 256 KiB")

// Reader reads uvarint-length-delimited protobuf frames from a stream.
// It buffers, so once a stream is wrapped every read must go through it
// (Raw gives access to the buffered bytes for the raw blob payload that
// follows a BlobPut / BlobHeader frame).
type Reader struct {
	br *bufio.Reader
}

// NewReader wraps r. If r is already a *bufio.Reader it is used directly.
func NewReader(r io.Reader) *Reader {
	if br, ok := r.(*bufio.Reader); ok {
		return &Reader{br: br}
	}
	return &Reader{br: bufio.NewReaderSize(r, 4096)}
}

// Read decodes the next frame into m. It returns io.EOF only on a clean end
// of stream before any byte of a frame, io.ErrUnexpectedEOF for a truncated
// frame and ErrFrameTooLarge for an oversize one.
func (r *Reader) Read(m proto.Message) error {
	err := protodelim.UnmarshalOptions{MaxSize: MaxFrameSize}.UnmarshalFrom(r.br, m)
	if err == nil {
		return nil
	}
	var tooLarge *protodelim.SizeTooLargeError
	if errors.As(err, &tooLarge) {
		return ErrFrameTooLarge
	}
	return err
}

// Raw returns the underlying buffered reader, positioned right after the last
// frame read. Use it to read the raw bytes that follow a blob header.
func (r *Reader) Raw() *bufio.Reader { return r.br }

// ReadByte implements io.ByteReader (used to read the stream kind byte through
// the same buffer).
func (r *Reader) ReadByte() (byte, error) { return r.br.ReadByte() }

// AppendFrame appends uvarint(len) || marshal(m) to dst. The server marshals a
// delta once with AppendFrame and enqueues the same bytes for every
// recipient.
func AppendFrame(dst []byte, m proto.Message) ([]byte, error) {
	size := proto.Size(m)
	if size > MaxFrameSize {
		return dst, ErrFrameTooLarge
	}
	dst = binary.AppendUvarint(dst, uint64(size))
	out, err := proto.MarshalOptions{UseCachedSize: true}.MarshalAppend(dst, m)
	if err != nil {
		return dst, fmt.Errorf("wire: marshal frame: %w", err)
	}
	return out, nil
}

// EncodeFrame is AppendFrame into a fresh slice.
func EncodeFrame(m proto.Message) ([]byte, error) { return AppendFrame(nil, m) }

// WriteFrame writes one frame to w in a single Write call.
func WriteFrame(w io.Writer, m proto.Message) error {
	b, err := EncodeFrame(m)
	if err != nil {
		return err
	}
	_, err = w.Write(b)
	return err
}
