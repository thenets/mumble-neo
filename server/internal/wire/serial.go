// Wave 0 (integrator) owns this file.

package wire

// Voice sequence numbers count 10 ms units of audio (a 20 ms frame adds 2) in
// a 16-bit field that wraps. They are compared with RFC 1982 serial number
// arithmetic (SERIAL_BITS = 16): a is "before" b when b is ahead of a by less
// than half the space.
//
// RFC 1982 leaves a distance of exactly 2^15 undefined. SeqLess reports false
// in both directions for that case (neither is before the other), and
// SeqDiff returns -32768 for it. Receivers should treat jumps that large as a
// new talk spurt anyway.

// SeqDiff returns a - b as a signed distance in [-32768, 32767].
func SeqDiff(a, b uint16) int { return int(int16(a - b)) }

// SeqLess reports whether a comes before b.
func SeqLess(a, b uint16) bool {
	d := SeqDiff(a, b)
	return d < 0 && d != -32768
}

// SeqAdd advances s by n units, wrapping.
func SeqAdd(s uint16, n int) uint16 { return s + uint16(n) }
