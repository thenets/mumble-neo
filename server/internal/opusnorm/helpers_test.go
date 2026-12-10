package opusnorm

import (
	"math"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/opus"
)

// The tests make real Opus with the same embedded libopus: a 440 Hz tone
// encoded the way classic clients send it (10, 20, 40, 60 ms; SILK at low
// bitrates, hybrid or CELT at high ones; single and multi-frame packets).

const testRate = 48000

// tone is n samples per channel of a sine at freq Hz, starting at sample
// offset, interleaved over channels.
func tone(freq float64, offset, n, channels int) []int16 {
	pcm := make([]int16, n*channels)
	for i := 0; i < n; i++ {
		v := int16(0.3 * 32767 * math.Sin(2*math.Pi*freq*float64(offset+i)/testRate))
		for c := 0; c < channels; c++ {
			pcm[i*channels+c] = v
		}
	}
	return pcm
}

// codec is a test encoder and decoder in an instance of their own.
type codec struct {
	t        testing.TB
	in       *instance
	enc, dec uint32
	channels int
}

type encConfig struct {
	channels    int
	bitrate     int
	application int
	vbr         bool
	bandwidth   int // 0: libopus decides
	fec         bool
}

func newCodec(t testing.TB, cfg encConfig) *codec {
	t.Helper()
	in, err := newInstance()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(in.close)
	if cfg.channels == 0 {
		cfg.channels = 1
	}
	if cfg.application == 0 {
		cfg.application = appVoIP
	}
	enc, err := in.newEncoder(cfg.channels, cfg.application)
	if err != nil {
		t.Fatal(err)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(in.encoderCtl(enc, ctlSetBitrate, cfg.bitrate))
	vbr := 0
	if cfg.vbr {
		vbr = 1
	}
	must(in.encoderCtl(enc, ctlSetVBR, vbr))
	if cfg.bandwidth != 0 {
		must(in.encoderCtl(enc, ctlSetBandwidth, cfg.bandwidth))
	}
	if cfg.fec {
		must(in.encoderCtl(enc, ctlSetInbandFEC, 1))
		must(in.encoderCtl(enc, ctlSetLossPerc, 20))
	}
	dec, err := in.newDecoder(1)
	if err != nil {
		t.Fatal(err)
	}
	return &codec{t: t, in: in, enc: enc, dec: dec, channels: cfg.channels}
}

func (c *codec) encode(pcm []int16) []byte {
	c.t.Helper()
	p, err := c.in.encodeInto(nil, c.enc, pcm, c.channels)
	if err != nil {
		c.t.Fatal(err)
	}
	return p
}

// stream encodes ms-long packets of a 440 Hz tone, total samples per
// channel.
func (c *codec) stream(ms, total int) [][]byte {
	c.t.Helper()
	n := ms * testRate / 1000
	var out [][]byte
	for off := 0; off+n <= total; off += n {
		out = append(out, c.encode(tone(440, off, n, c.channels)))
	}
	return out
}

// decode decodes a packet to mono with the codec's decoder (which follows
// the stream it is given).
func (c *codec) decode(p []byte) []int16 {
	c.t.Helper()
	pcm, err := c.in.decodeInto(nil, c.dec, p, maxFrameSamples, 1, false)
	if err != nil {
		c.t.Fatalf("decode %d bytes (toc %#x): %v", len(p), p[0], err)
	}
	return pcm
}

// checkVoice asserts what a neo receiver does about a packet: one 20 ms
// Opus packet of at most 1275 bytes (internal/opus Duration, the rule
// web/src/audio/opusToc.ts applies), mono, which libopus decodes to exactly
// 960 samples. It returns the decoded audio.
func checkVoice(t testing.TB, c *codec, p []byte) []int16 {
	t.Helper()
	d, err := opus.Duration(p)
	if err != nil || d != 20*time.Millisecond {
		t.Fatalf("output packet duration %v, %v (toc %#x, %d bytes)", d, err, p[0], len(p))
	}
	if len(p) > opus.MaxPacketBytes {
		t.Fatalf("output packet of %d bytes", len(p))
	}
	if p[0]&0x4 != 0 {
		t.Fatalf("stereo output packet (toc %#x)", p[0])
	}
	pcm := c.decode(p)
	if len(pcm) != frameSamples20 {
		t.Fatalf("output packet decodes to %d samples", len(pcm))
	}
	return pcm
}

// toneQuality fits a sine at freq to pcm (by least squares over the middle,
// away from codec start-up and padding) and returns the signal to residual
// ratio in dB, and the dominant frequency in 10 Hz steps from 100 to 4000.
func toneQuality(pcm []int16, freq float64) (snr, dominant float64) {
	lo, hi := len(pcm)/5, len(pcm)*4/5
	x := make([]float64, hi-lo)
	for i := range x {
		x[i] = float64(pcm[lo+i])
	}
	// Goertzel: the power at f without a sine per sample.
	power := func(f float64) float64 {
		k := 2 * math.Cos(2*math.Pi*f/testRate)
		var s1, s2 float64
		for _, v := range x {
			s1, s2 = v+k*s1-s2, s1
		}
		return s1*s1 + s2*s2 - k*s1*s2
	}
	best := 0.0
	for f := 100.0; f <= 4000; f += 10 {
		if p := power(f); p > best {
			best, dominant = p, f
		}
	}
	var a, b float64
	for i, v := range x {
		ph := 2 * math.Pi * freq * float64(lo+i) / testRate
		a += v * math.Sin(ph)
		b += v * math.Cos(ph)
	}
	a, b = 2*a/float64(len(x)), 2*b/float64(len(x))
	var sig, res float64
	for i, v := range x {
		ph := 2 * math.Pi * freq * float64(lo+i) / testRate
		fit := a*math.Sin(ph) + b*math.Cos(ph)
		sig += fit * fit
		res += (v - fit) * (v - fit)
	}
	return 10 * math.Log10(sig/max(res, 1e-9)), dominant
}

// Multi-frame packets (RFC 6716 section 3.2), built from code-0 packets of
// one configuration.

// frameOf is the one frame of a single-frame packet (code 0, or code 3
// with one frame and padding, as libopus's constant bitrate SILK makes).
func frameOf(p []byte) []byte {
	var pp parsed
	if err := parse(p, &pp); err != nil || len(pp.frames) != 1 {
		panic("not a single-frame packet")
	}
	return pp.frames[0]
}

// sameConfig panics unless every packet has the same TOC configuration and
// channel count, as frames of one packet must.
func sameConfig(ps ...[]byte) {
	for _, p := range ps {
		if p[0]&^3 != ps[0][0]&^3 {
			panic("frames of different configurations")
		}
	}
}

func code1(a, b []byte) []byte {
	sameConfig(a, b)
	fa, fb := frameOf(a), frameOf(b)
	if len(fa) != len(fb) {
		panic("code 1 needs equal frames")
	}
	p := []byte{a[0]&^0x3 | 1}
	p = append(p, fa...)
	return append(p, fb...)
}

func appendLength(p []byte, n int) []byte {
	if n < 252 {
		return append(p, byte(n))
	}
	return append(p, byte(252+(n-252)%4), byte((n-252-(n-252)%4)/4))
}

func code2(a, b []byte) []byte {
	sameConfig(a, b)
	fa, fb := frameOf(a), frameOf(b)
	p := []byte{a[0]&^0x3 | 2}
	p = appendLength(p, len(fa))
	p = append(p, fa...)
	return append(p, fb...)
}

// code3 packs frames (single-frame packets) with VBR lengths when vbr, and pad
// bytes of padding.
func code3(frames [][]byte, vbr bool, pad int) []byte {
	ch := byte(len(frames))
	if vbr {
		ch |= 0x80
	}
	if pad > 0 {
		ch |= 0x40
	}
	sameConfig(frames...)
	p := []byte{frames[0][0]&^0x3 | 3, ch}
	if pad > 0 {
		left := pad
		for left >= 255 {
			p = append(p, 255)
			left -= 254
		}
		p = append(p, byte(left))
	}
	if vbr {
		for _, f := range frames[:len(frames)-1] {
			p = appendLength(p, len(frameOf(f)))
		}
	}
	for _, f := range frames {
		p = append(p, frameOf(f)...)
	}
	return append(p, make([]byte, pad)...)
}
