package vp9

import (
	"errors"
	"testing"
)

// FuzzParseFrame is seeded with every golden vector. ParseFrame must never
// panic, must wrap ErrInvalid on every failure, and an accepted frame must
// describe 1..8 frames.
func FuzzParseFrame(f *testing.F) {
	for _, v := range loadManifest(f).Vectors {
		f.Add(readVector(f, v.File), uint16(v.Decl.Width), uint16(v.Decl.Height))
	}
	f.Fuzz(func(t *testing.T, b []byte, w, h uint16) {
		cfg := Config{Width: int(w), Height: int(h)}
		info, err := ParseFrame(b, cfg)
		if err != nil {
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("error %v does not wrap ErrInvalid", err)
			}
			return
		}
		if info.Frames < 1 || info.Frames > MaxSuperframeFrames {
			t.Fatalf("accepted with %d frames", info.Frames)
		}
		if again, err := ParseFrame(b, cfg); err != nil || again != info {
			t.Fatalf("not deterministic: %+v/%v vs %+v", again, err, info)
		}
	})
}

// FuzzGOP feeds a stream of frames to one GOP: the input is split into
// frames of [flags u8][len u8][len bytes], flags bit 0 being K and bits 1-2
// T (as on the wire), after a real keyframe so the fuzzer reaches the
// later-frame rules. The share has 3 temporal layers.
func FuzzGOP(f *testing.F) {
	m := loadManifest(f)
	for _, g := range m.GOPs {
		var in []byte
		for i, fr := range g.Frames[1:] {
			b := readVector(f, fr.File)
			if len(b) > 255 {
				continue
			}
			k := byte(i%3) << 1
			if fr.K {
				k |= 1
			}
			in = append(append(in, k, byte(len(b))), b...)
		}
		f.Add(in)
	}
	key := readVector(f, "real/s320-00.bin")
	cfg := Config{Width: 320, Height: 180, TemporalLayers: 3}
	f.Fuzz(func(t *testing.T, in []byte) {
		var g GOP
		if _, err := g.Check(true, 0, key, cfg); err != nil {
			t.Fatal(err)
		}
		var failed error
		for len(in) >= 2 {
			k, tid, n := in[0]&1 == 1, in[0]>>1&3, int(in[1])
			in = in[2:]
			n = min(n, len(in))
			b := in[:n]
			in = in[n:]
			info, err := g.Check(k, tid, b, cfg)
			switch {
			case failed != nil:
				if err != failed {
					t.Fatalf("a failed GOP accepted a frame (%v)", err)
				}
			case err != nil:
				failed = err
			case k || info.Keyframe:
				t.Fatalf("accepted a keyframe inside a GOP")
			case tid >= 3:
				t.Fatalf("accepted temporal layer %d of 3", tid)
			}
		}
	})
}
