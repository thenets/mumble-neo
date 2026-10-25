package mumblewire

import "errors"

// Mumble's varint (upstream PacketDataStream), used by the legacy UDP
// format. The prefix of the first byte selects the form; values are big
// endian:
//
//	0xxxxxxx                       7-bit positive
//	10xxxxxx + 1 byte              14-bit positive
//	110xxxxx + 2 bytes             21-bit positive
//	1110xxxx + 3 bytes             28-bit positive
//	111100__ + 4 bytes             32-bit positive
//	111101__ + 8 bytes             64-bit
//	111110__ + varint              negative: ^(the following varint)
//	111111xx                       negative two-bit: ^xx (-1 to -4)
//
// The encoder uses the negative forms only for a value whose top bit is set
// and whose complement fits in 32 bits (the sign extension of a negative
// int32 or int64 down to -2^32); every other value is written as positive,
// using the 64-bit form when it needs more than 32 bits.

// ErrVarint is returned for a truncated or invalid varint.
var ErrVarint = errors.New("mumblewire: bad varint")

// MaxVarintLen is the longest encoding: the 64-bit form.
const MaxVarintLen = 9

// AppendVarint appends the Mumble varint encoding of v. For a signed value,
// pass uint64(int64(x)): negative numbers then take the negative forms.
func AppendVarint(dst []byte, v uint64) []byte {
	i := v
	if i&0x8000000000000000 != 0 && ^i < 0x100000000 {
		i = ^i
		if i <= 0x3 {
			return append(dst, 0xFC|byte(i))
		}
		dst = append(dst, 0xF8)
	}
	switch {
	case i < 0x80:
		return append(dst, byte(i))
	case i < 0x4000:
		return append(dst, byte(i>>8)|0x80, byte(i))
	case i < 0x200000:
		return append(dst, byte(i>>16)|0xC0, byte(i>>8), byte(i))
	case i < 0x10000000:
		return append(dst, byte(i>>24)|0xE0, byte(i>>16), byte(i>>8), byte(i))
	case i < 0x100000000:
		return append(dst, 0xF0, byte(i>>24), byte(i>>16), byte(i>>8), byte(i))
	default:
		return append(dst, 0xF4, byte(i>>56), byte(i>>48), byte(i>>40), byte(i>>32),
			byte(i>>24), byte(i>>16), byte(i>>8), byte(i))
	}
}

// ReadVarint decodes one varint from the front of b, returning the value
// and the number of bytes used. A negative value comes back as its two's
// complement (int64(v) recovers it).
func ReadVarint(b []byte) (v uint64, n int, err error) {
	return readVarint(b, 0)
}

func readVarint(b []byte, depth int) (uint64, int, error) {
	if len(b) == 0 {
		return 0, 0, ErrVarint
	}
	c := b[0]
	be := func(k int) (uint64, bool) { // the k bytes after the first
		if len(b) < 1+k {
			return 0, false
		}
		var r uint64
		for _, x := range b[1 : 1+k] {
			r = r<<8 | uint64(x)
		}
		return r, true
	}
	switch {
	case c&0x80 == 0x00:
		return uint64(c & 0x7F), 1, nil
	case c&0xC0 == 0x80:
		r, ok := be(1)
		if !ok {
			return 0, 0, ErrVarint
		}
		return uint64(c&0x3F)<<8 | r, 2, nil
	case c&0xF0 == 0xF0:
		switch c & 0xFC {
		case 0xF0:
			r, ok := be(4)
			if !ok {
				return 0, 0, ErrVarint
			}
			return r, 5, nil
		case 0xF4:
			r, ok := be(8)
			if !ok {
				return 0, 0, ErrVarint
			}
			return r, 9, nil
		case 0xF8:
			// Upstream gives up past 8 levels; one is all an encoder writes.
			if depth >= 8 {
				return 0, 0, ErrVarint
			}
			r, k, err := readVarint(b[1:], depth+1)
			if err != nil {
				return 0, 0, err
			}
			return ^r, 1 + k, nil
		default: // 0xFC
			return ^uint64(c & 0x03), 1, nil
		}
	case c&0xF0 == 0xE0:
		r, ok := be(3)
		if !ok {
			return 0, 0, ErrVarint
		}
		return uint64(c&0x0F)<<24 | r, 4, nil
	default: // 110xxxxx
		r, ok := be(2)
		if !ok {
			return 0, 0, ErrVarint
		}
		return uint64(c&0x1F)<<16 | r, 3, nil
	}
}
