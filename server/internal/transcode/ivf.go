package transcode

import (
	"encoding/binary"
	"errors"
	"io"
)

// IVF is the container on both ends of the ffmpeg pipe: a 32-byte file
// header, then per frame a 12-byte header (size u32, pts u64, little endian)
// and the frame. It needs no probing, has no index to seek back to and
// carries a pts per frame, so it streams through a pipe frame by frame.

const (
	ivfFileHeaderLen  = 32
	ivfFrameHeaderLen = 12
)

var errIVF = errors.New("transcode: bad IVF stream")

// ivfFileHeader is the header of a VP9 IVF stream of the given size whose
// pts unit is num/den seconds.
func ivfFileHeader(width, height int, den, num uint32) []byte {
	h := make([]byte, ivfFileHeaderLen)
	copy(h, "DKIF")
	binary.LittleEndian.PutUint16(h[4:], 0)  // version
	binary.LittleEndian.PutUint16(h[6:], 32) // header length
	copy(h[8:], "VP90")
	binary.LittleEndian.PutUint16(h[12:], uint16(width))
	binary.LittleEndian.PutUint16(h[14:], uint16(height))
	binary.LittleEndian.PutUint32(h[16:], den) // time base denominator (rate)
	binary.LittleEndian.PutUint32(h[20:], num) // time base numerator (scale)
	// [24:28] frame count and [28:32] unused stay 0: unknown on a pipe.
	return h
}

// ivfFrame is a frame header followed by data, in one buffer.
func ivfFrame(pts int64, data []byte) []byte {
	b := make([]byte, ivfFrameHeaderLen+len(data))
	binary.LittleEndian.PutUint32(b, uint32(len(data)))
	binary.LittleEndian.PutUint64(b[4:], uint64(pts))
	copy(b[ivfFrameHeaderLen:], data)
	return b
}

// ivfReader reads an IVF stream.
type ivfReader struct {
	r        io.Reader
	den, num uint32
	maxFrame int
	hdr      [ivfFrameHeaderLen]byte
}

// readHeader reads and checks the file header.
func (ir *ivfReader) readHeader() error {
	var h [ivfFileHeaderLen]byte
	if _, err := io.ReadFull(ir.r, h[:]); err != nil {
		return err
	}
	if string(h[:4]) != "DKIF" || string(h[8:12]) != "VP90" {
		return errIVF
	}
	hl := int(binary.LittleEndian.Uint16(h[6:]))
	if hl < ivfFileHeaderLen || hl > 1024 {
		return errIVF
	}
	ir.den = binary.LittleEndian.Uint32(h[16:])
	ir.num = binary.LittleEndian.Uint32(h[20:])
	if ir.den == 0 || ir.num == 0 {
		return errIVF
	}
	if hl > ivfFileHeaderLen {
		if _, err := io.CopyN(io.Discard, ir.r, int64(hl-ivfFileHeaderLen)); err != nil {
			return err
		}
	}
	return nil
}

// next reads one frame into a new buffer and returns it with its pts in
// microseconds.
func (ir *ivfReader) next() ([]byte, int64, error) {
	if _, err := io.ReadFull(ir.r, ir.hdr[:]); err != nil {
		return nil, 0, err
	}
	n := binary.LittleEndian.Uint32(ir.hdr[:])
	if n == 0 || int64(n) > int64(ir.maxFrame) {
		return nil, 0, errIVF
	}
	pts := int64(binary.LittleEndian.Uint64(ir.hdr[4:]))
	b := make([]byte, n)
	if _, err := io.ReadFull(ir.r, b); err != nil {
		if err == io.EOF {
			err = io.ErrUnexpectedEOF
		}
		return nil, 0, err
	}
	return b, ir.micros(pts), nil
}

// micros converts a pts in num/den seconds to microseconds without
// overflowing for any realistic pts.
func (ir *ivfReader) micros(pts int64) int64 {
	den, num := int64(ir.den), int64(ir.num)
	return pts/den*1e6*num + pts%den*1e6*num/den
}
