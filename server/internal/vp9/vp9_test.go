package vp9

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// manifest is testdata/manifest.json, written by
// web/src/video/lab/gen-vectors.mjs and shared with web/src/video/validate.test.ts.
type manifest struct {
	Codecs []struct {
		Codec   string `json:"codec"`
		Allowed bool   `json:"allowed"`
	} `json:"codecs"`
	Vectors []struct {
		Name    string `json:"name"`
		File    string `json:"file"`
		Decl    decl   `json:"decl"`
		Verdict string `json:"verdict"` // ok | invalid
		Info    *struct {
			Keyframe bool `json:"keyframe"`
			Shown    bool `json:"shown"`
			Frames   int  `json:"frames"`
		} `json:"info"`
		Note string `json:"note"`
	} `json:"vectors"`
	GOPs []struct {
		Name   string     `json:"name"`
		Decl   decl       `json:"decl"`
		Frames []gopFrame `json:"frames"`
	} `json:"gops"`
}

type gopFrame struct {
	File string `json:"file"`
	K    bool   `json:"k"`
	// T is the frame's temporal layer id flag (optional, default 0).
	T uint8 `json:"t"`
	// ok | invalid | not-keyframe | unexpected-keyframe | bad-temporal |
	// invalid-stream (an earlier frame already failed)
	Verdict string `json:"verdict"`
}

type decl struct {
	Codec  string `json:"codec"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
	// TemporalLayers is the share's temporal_layers (optional, default 0:
	// none).
	TemporalLayers int `json:"temporalLayers"`
}

func (d decl) config() Config {
	return Config{Width: d.Width, Height: d.Height, TemporalLayers: d.TemporalLayers}
}

func loadManifest(t testing.TB) manifest {
	t.Helper()
	raw, err := os.ReadFile("testdata/manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	var m manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func readVector(t testing.TB, file string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", file))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestVectors(t *testing.T) {
	m := loadManifest(t)
	if len(m.Vectors) < 100 {
		t.Fatalf("only %d vectors", len(m.Vectors))
	}
	for _, v := range m.Vectors {
		info, err := ParseFrame(readVector(t, v.File), v.Decl.config())
		switch v.Verdict {
		case "ok":
			if err != nil {
				t.Errorf("%s (%s): %v", v.Name, v.Note, err)
				continue
			}
			want := Info{Keyframe: v.Info.Keyframe, Shown: v.Info.Shown, Frames: v.Info.Frames}
			if info != want {
				t.Errorf("%s: info %+v, want %+v", v.Name, info, want)
			}
		case "invalid":
			if err == nil {
				t.Errorf("%s (%s): accepted as %+v", v.Name, v.Note, info)
			} else if !errors.Is(err, ErrInvalid) {
				t.Errorf("%s: %v does not wrap ErrInvalid", v.Name, err)
			}
			t.Logf("%s: %v", v.Name, err)
		default:
			t.Fatalf("%s: verdict %q", v.Name, v.Verdict)
		}
	}
}

func TestGOPs(t *testing.T) {
	m := loadManifest(t)
	for _, g := range m.GOPs {
		checkGOP(t, g.Name, g.Decl, g.Frames)
	}
}

func checkGOP(t *testing.T, name string, d decl, frames []gopFrame) {
	t.Helper()
	var gop GOP
	var first error
	for i, f := range frames {
		_, err := gop.Check(f.K, f.T, readVector(t, f.File), d.config())
		var ok bool
		switch f.Verdict {
		case "ok":
			ok = err == nil
		case "invalid":
			ok = errors.Is(err, ErrInvalid)
		case "not-keyframe":
			ok = errors.Is(err, ErrNotKeyframe)
		case "unexpected-keyframe":
			ok = errors.Is(err, ErrUnexpectedKeyframe)
		case "bad-temporal":
			ok = errors.Is(err, ErrTemporalLayer)
		case "invalid-stream":
			ok = err != nil && err == first
		default:
			t.Fatalf("%s: verdict %q", name, f.Verdict)
		}
		if !ok {
			t.Errorf("%s frame %d (%s, K=%v T=%d): got %v, want %s", name, i, f.File, f.K, f.T, err, f.Verdict)
		}
		if err != nil && first == nil {
			first = err
		}
	}
}

// TestGOPTemporal: the T rule (docs/protocol.md section 9, Frame
// validation). These cases are in the shape of manifest "gops" entries
// (decl.temporalLayers, frame "t", verdict "bad-temporal") so they can move
// into testdata/manifest.json when web/src/video/lab/gen-vectors.mjs
// writes them.
func TestGOPTemporal(t *testing.T) {
	d := func(tl int) decl { return decl{Codec: "vp09.00.10.08", Width: 320, Height: 180, TemporalLayers: tl} }
	f := func(file string, k bool, tid uint8, verdict string) gopFrame {
		return gopFrame{File: "real/s320-" + file + ".bin", K: k, T: tid, Verdict: verdict}
	}
	for _, tc := range []struct {
		name   string
		decl   decl
		frames []gopFrame
	}{
		{"l1t3", d(3), []gopFrame{f("00", true, 0, "ok"), f("01", false, 2, "ok"), f("02", false, 1, "ok"), f("03", false, 2, "ok"), f("04", false, 0, "ok")}},
		{"l1t2", d(2), []gopFrame{f("00", true, 0, "ok"), f("01", false, 1, "ok"), f("02", false, 2, "bad-temporal"), f("03", false, 0, "invalid-stream")}},
		{"t-none-0", d(0), []gopFrame{f("00", true, 0, "ok"), f("01", false, 1, "bad-temporal")}},
		{"t-none-1", d(1), []gopFrame{f("00", true, 0, "ok"), f("01", false, 1, "bad-temporal")}},
		{"t3-never", d(3), []gopFrame{f("00", true, 0, "ok"), f("01", false, 3, "bad-temporal")}},
		{"key-t1", d(3), []gopFrame{f("00", true, 1, "bad-temporal"), f("01", false, 0, "invalid-stream")}},
		// The K rules are checked before T.
		{"delta-first-t1", d(3), []gopFrame{f("01", false, 1, "not-keyframe")}},
		{"second-key-t1", d(3), []gopFrame{f("00", true, 0, "ok"), f("08", true, 1, "unexpected-keyframe")}},
	} {
		checkGOP(t, tc.name, tc.decl, tc.frames)
	}
}

func TestCodecAllowed(t *testing.T) {
	for _, c := range loadManifest(t).Codecs {
		if got := CodecAllowed(c.Codec); got != c.Allowed {
			t.Errorf("CodecAllowed(%q) = %v", c.Codec, got)
		}
	}
}

// Every vector's prefixes are either rejected or (when the cut is past the
// header) accepted; nothing panics.
func TestPrefixes(t *testing.T) {
	for _, v := range loadManifest(t).Vectors {
		b := readVector(t, v.File)
		if len(b) > 400 {
			b = b[:400]
		}
		for n := range len(b) {
			if _, err := ParseFrame(b[:n], v.Decl.config()); err != nil && !errors.Is(err, ErrInvalid) {
				t.Fatalf("%s[:%d]: %v", v.Name, n, err)
			}
		}
	}
}

func TestRejectAllocs(t *testing.T) {
	b := []byte{0x00, 1, 2, 3}
	n := testing.AllocsPerRun(100, func() { _, _ = ParseFrame(b, Config{Width: 320, Height: 180}) })
	if n != 0 {
		t.Fatalf("%v allocations per rejected frame", n)
	}
}

func BenchmarkParseKeyframe720(b *testing.B) {
	frame := readVector(b, "real/s720-00.bin")
	cfg := Config{Width: 1280, Height: 720}
	b.SetBytes(int64(len(frame)))
	b.ReportAllocs()
	for b.Loop() {
		if _, err := ParseFrame(frame, cfg); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkParseSuperframe(b *testing.B) {
	frame := readVector(b, "bad/sf-8-frames.bin")
	cfg := Config{Width: 320, Height: 180}
	b.ReportAllocs()
	for b.Loop() {
		if _, err := ParseFrame(frame, cfg); err != nil {
			b.Fatal(err)
		}
	}
}
