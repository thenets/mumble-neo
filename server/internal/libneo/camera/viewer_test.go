package camera

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/wire"
)

type fakeDown struct {
	cancelled bool
	code      uint32
}

func (f *fakeDown) Cancel(code uint32) {
	if !f.cancelled {
		f.cancelled, f.code = true, code
	}
}

var camLimits = Limits{MaxWidth: 1280, MaxHeight: 720, MaxFrameBytes: 256 << 10, AnyOrientation: true}

func info320(fps int) Info {
	return Info{ShareID: 9, Codec: "vp09.00.10.08", Width: 320, Height: 180, Fps: fps, Layers: []LayerInfo{{320, 180, 150_000, false}}, TemporalLayers: 1}
}

// info720 is a two-layer camera: 1280x720 and 320x180 (recorded frames
// exist at both sizes).
func info720() Info {
	return Info{ShareID: 9, Codec: "vp09.00.10.08", Width: 1280, Height: 720, Fps: 30,
		Layers: []LayerInfo{{1280, 720, 1_500_000, false}, {320, 180, 300_000, false}}, TemporalLayers: 1}
}

func real720(t testing.TB, i int) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "vp9", "testdata", "real", "s720-0"+string(rune('0'+i))+".bin"))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func key(t testing.TB, ts uint32) wire.VideoFrame {
	return wire.VideoFrame{Keyframe: true, TS: ts, Data: realFrame(t, 0)}
}

func delta(t testing.TB, n int, ts uint32) wire.VideoFrame {
	return wire.VideoFrame{TS: ts, Data: deltaFrame(t, n)}
}

func hdr(layer uint8, gop uint32) wire.VideoHeader {
	return wire.VideoHeader{Sender: 3, ShareID: 9, Layer: layer, GOP: gop}
}

func accept(t testing.TB, v *Viewer, h wire.VideoHeader, now float64) (*Stream, *fakeDown) {
	t.Helper()
	d := &fakeDown{}
	st, err := v.Accept(h, d, now)
	if err != nil {
		t.Fatalf("accept %+v: %v", h, err)
	}
	return st, d
}

func TestViewerRefusesStreams(t *testing.T) {
	v := NewViewer(3, info320(30), camLimits, 0)
	cases := []struct {
		h    wire.VideoHeader
		err  error
		code uint32
	}{
		{wire.VideoHeader{Sender: 3, ShareID: 10, GOP: 1}, ErrNotWatched, wire.VideoResetEnded},
		{hdr(1, 1), ErrBadLayer, wire.VideoResetInvalid},
	}
	for _, c := range cases {
		d := &fakeDown{}
		if _, err := v.Accept(c.h, d, 0); err != c.err || d.code != c.code {
			t.Errorf("%+v: err %v code %#x, want %v %#x", c.h, err, d.code, c.err, c.code)
		}
	}
	accept(t, v, hdr(0, 5), 0)
	d := &fakeDown{}
	if _, err := v.Accept(hdr(0, 3), d, 0); err != ErrOldGop || d.code != wire.VideoResetSuperseded {
		t.Errorf("old gop: %v %#x", err, d.code)
	}
	// A declaration outside the limits is never delivered.
	big := info320(30)
	big.Width, big.Height, big.Layers = 1920, 1080, []LayerInfo{{1920, 1080, 1, false}}
	u := NewViewer(3, big, camLimits, 0)
	if u.Unsupported() == "" {
		t.Fatal("1920x1080 camera accepted under 1280x720")
	}
	d = &fakeDown{}
	if _, err := u.Accept(hdr(0, 1), d, 0); err == nil || d.code != wire.VideoResetEnded {
		t.Fatalf("unsupported: %v %#x", err, d.code)
	}
	// An upright camera fits in either orientation.
	up := info320(30)
	up.Width, up.Height, up.Layers = 720, 1280, nil
	if NewViewer(3, up, camLimits, 0).Unsupported() != "" {
		t.Fatal("upright 720x1280 refused")
	}
}

func TestViewerDeliversInOrder(t *testing.T) {
	v := NewViewer(3, info320(30), camLimits, 0)
	st, _ := accept(t, v, hdr(0, 1), 0)
	// A delta before any keyframe cannot be: the GOP's first frame must be a key.
	out := v.OnFrame(st, key(t, 0), 1)
	if len(out) != 1 || !out[0].Keyframe || out[0].Width != 320 || out[0].Height != 180 || out[0].Reset {
		t.Fatalf("keyframe delivery %+v", out)
	}
	last := out[0].TimestampUs
	for i := 1; i < 8; i++ {
		out = v.OnFrame(st, delta(t, i, uint32(i)*33_333), 1+float64(i)*33.3)
		if len(out) != 1 || out[0].Keyframe || out[0].TimestampUs <= last {
			t.Fatalf("frame %d: %+v", i, out)
		}
		last = out[0].TimestampUs
	}
	if s := v.Stats(2000); s.Frames != 8 || s.Keyframes != 1 || s.Layer != 0 || s.LayerWidth != 320 {
		t.Fatalf("stats %+v", s)
	}
}

func TestViewerSupersede(t *testing.T) {
	v := NewViewer(3, info320(30), camLimits, 0)
	a, da := accept(t, v, hdr(0, 1), 0)
	v.OnFrame(a, key(t, 0), 1)
	v.OnFrame(a, delta(t, 0, 33_000), 34)
	b, _ := accept(t, v, hdr(0, 2), 50)
	// The old GOP goes on until the new keyframe arrives.
	if out := v.OnFrame(a, delta(t, 1, 66_000), 67); len(out) != 1 {
		t.Fatalf("old gop tail before the new key: %+v", out)
	}
	if out := v.OnFrame(b, wire.VideoFrame{Keyframe: true, Data: realFrame(t, 8)}, 80); len(out) != 1 || !out[0].Keyframe {
		t.Fatalf("new key: %+v", out)
	}
	if !da.cancelled || da.code != wire.VideoResetSuperseded {
		t.Fatalf("old stream: cancelled %v code %#x", da.cancelled, da.code)
	}
	if out := v.OnFrame(a, delta(t, 2, 99_000), 100); out != nil {
		t.Fatalf("superseded tail delivered: %+v", out)
	}
}

func TestViewerFailedFrameResets(t *testing.T) {
	v := NewViewer(3, info320(30), camLimits, 0)
	a, da := accept(t, v, hdr(0, 1), 0)
	v.OnFrame(a, key(t, 0), 1)
	out := v.OnFrame(a, wire.VideoFrame{TS: 1, Data: []byte{0xff, 0xfe, 0x01}}, 2)
	if len(out) != 1 || !out[0].Reset || !da.cancelled || da.code != wire.VideoResetInvalid {
		t.Fatalf("bad frame: %+v cancelled %v %#x", out, da.cancelled, da.code)
	}
	// Nothing until the next keyframe; one Reset only.
	b, _ := accept(t, v, hdr(0, 2), 10)
	if out := v.OnFrame(b, key(t, 0), 11); len(out) != 1 || !out[0].Keyframe {
		t.Fatalf("recovery: %+v", out)
	}
	if s := v.Stats(20); s.Resets != 1 || s.Rejected != 1 {
		t.Fatalf("stats %+v", s)
	}
	// A stream the server reset mid-GOP resets too.
	if out := v.OnStreamEnd(b, false); len(out) != 1 || !out[0].Reset {
		t.Fatalf("stream lost: %+v", out)
	}
	// A clean end does not.
	c, _ := accept(t, v, hdr(0, 3), 30)
	v.OnFrame(c, key(t, 0), 31)
	if out := v.OnStreamEnd(c, true); out != nil {
		t.Fatalf("clean end: %+v", out)
	}
}

func TestViewerDropGop(t *testing.T) {
	v := NewViewer(3, info320(30), camLimits, 0)
	a, da := accept(t, v, hdr(0, 1), 0)
	v.OnFrame(a, key(t, 0), 1)
	out := v.DropGop()
	if len(out) != 1 || !out[0].Reset || da.code != wire.VideoResetCongestion {
		t.Fatalf("drop gop: %+v %#x", out, da.code)
	}
	// A second DropGop before anything was delivered tells the host nothing new.
	if out := v.DropGop(); len(out) != 0 {
		t.Fatalf("second drop: %+v", out)
	}
}

func TestViewerLayerSwitch(t *testing.T) {
	v := NewViewer(3, info720(), camLimits, 0)
	small, _ := accept(t, v, hdr(1, 1), 0)
	out := v.OnFrame(small, key(t, 0), 1)
	if len(out) != 1 || out[0].Width != 320 || out[0].Height != 180 || out[0].Layer != 1 {
		t.Fatalf("small layer: %+v", out)
	}
	prev := out[0].TimestampUs
	big, _ := accept(t, v, hdr(0, 2), 40)
	out = v.OnFrame(big, wire.VideoFrame{Keyframe: true, Data: real720(t, 0)}, 41)
	if len(out) != 1 || out[0].Width != 1280 || out[0].Height != 720 || out[0].Layer != 0 {
		t.Fatalf("top layer: %+v", out)
	}
	if out[0].TimestampUs <= prev {
		t.Fatalf("timeline went back across gops: %d after %d", out[0].TimestampUs, prev)
	}
	if s := v.Stats(100); s.LayerSwitches != 1 || s.LayerWidth != 1280 {
		t.Fatalf("stats %+v", s)
	}
	// A 320x180 keyframe on the 1280x720 layer is invalid.
	bad, d := accept(t, v, hdr(0, 3), 60)
	v.OnFrame(bad, key(t, 0), 61)
	if d.code != wire.VideoResetInvalid {
		t.Fatalf("wrong size on layer 0: %#x", d.code)
	}
}

func TestViewerTimelineAndPresent(t *testing.T) {
	v := NewViewer(3, info320(30), camLimits, 1000)
	var last int64
	now := 1000.0
	for g := uint32(1); g <= 3; g++ {
		st, _ := accept(t, v, hdr(0, g), now)
		for i := range 8 {
			f := delta(t, i, uint32(i)*33_333)
			if i == 0 {
				f = key(t, 0)
			}
			out := v.OnFrame(st, f, now+2)
			if len(out) != 1 {
				t.Fatalf("gop %d frame %d: %+v", g, i, out)
			}
			if out[0].TimestampUs <= last {
				t.Fatalf("timeline not monotonic: %d after %d", out[0].TimestampUs, last)
			}
			if out[0].PresentMs <= 0 {
				t.Fatalf("30 fps camera without a present time: %+v", out[0])
			}
			last = out[0].TimestampUs
			now += frameMs
		}
	}
	// A slow camera is shown as soon as decoded.
	slow := NewViewer(3, info320(10), camLimits, 0)
	st, _ := accept(t, slow, hdr(0, 1), 0)
	if out := slow.OnFrame(st, key(t, 0), 1); len(out) != 1 || out[0].PresentMs != 0 {
		t.Fatalf("slow camera: %+v", out)
	}
}

func TestViewerUpdate(t *testing.T) {
	v := NewViewer(3, info320(30), camLimits, 0)
	a, da := accept(t, v, hdr(0, 1), 0)
	v.OnFrame(a, key(t, 0), 1)
	// Same declaration, new frame rate only: nothing void.
	same := info320(24)
	if out := v.Update(same); out != nil || da.cancelled {
		t.Fatalf("fps-only update: %+v", out)
	}
	// A restarted camera (new share id): streams end, the host resets.
	n := info320(30)
	n.ShareID = 10
	out := v.Update(n)
	if len(out) != 1 || !out[0].Reset || da.code != wire.VideoResetEnded {
		t.Fatalf("restart: %+v %#x", out, da.code)
	}
	// gop numbering starts again for the new camera.
	if _, err := v.Accept(wire.VideoHeader{Sender: 3, ShareID: 10, GOP: 1}, &fakeDown{}, 10); err != nil {
		t.Fatal(err)
	}
	v.Close()
	d := &fakeDown{}
	if _, err := v.Accept(wire.VideoHeader{Sender: 3, ShareID: 10, GOP: 2}, d, 20); err == nil || d.code != wire.VideoResetEnded {
		t.Fatalf("closed viewer accepted: %v", err)
	}
}

// applyOps is vp9/mutations_test.go's, for its testdata.
func applyOps(b []byte, ops [][]any) []byte {
	b = bytes.Clone(b)
	for _, op := range ops {
		kind, _ := op[0].(string)
		p := int(op[1].(float64))
		switch kind {
		case "f":
			if p < len(b)*8 {
				b[p/8] ^= 0x80 >> (p % 8)
			}
		case "s":
			if p < len(b) {
				b[p] = byte(op[2].(float64))
			}
		case "i":
			if p <= len(b) {
				b = append(b[:p], append([]byte{byte(op[2].(float64))}, b[p:]...)...)
			}
		case "d":
			if p < len(b) {
				b = append(b[:p], b[p+1:]...)
			}
		case "t":
			if p <= len(b) {
				b = b[:p]
			}
		}
	}
	return b
}

func TestViewerMutations(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "vp9", "testdata", "mutations.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Cases []struct {
			Base string  `json:"base"`
			Ops  [][]any `json:"ops"`
			W    int     `json:"w"`
			H    int     `json:"h"`
			OK   bool    `json:"ok"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, c := range m.Cases {
		// Only the cases judged at the recorded size (others declare
		// another size, so their verdict is about that).
		if !strings.HasPrefix(c.Base, "real/s320-") || c.W != 320 || c.H != 180 {
			continue
		}
		base, err := os.ReadFile(filepath.Join("..", "..", "vp9", "testdata", c.Base+".bin"))
		if err != nil {
			t.Fatal(err)
		}
		data := applyOps(base, c.Ops)
		isKey := c.Base == "real/s320-00" || c.Base == "real/s320-08"
		v := NewViewer(3, info320(30), camLimits, 0)
		st, d := accept(t, v, hdr(0, 1), 0)
		var out []Delivery
		if isKey {
			out = v.OnFrame(st, wire.VideoFrame{Keyframe: true, Data: data}, 1)
		} else {
			v.OnFrame(st, key(t, 0), 1)
			out = v.OnFrame(st, wire.VideoFrame{Data: data}, 2)
		}
		if !c.OK && !d.cancelled {
			t.Fatalf("%s %v: invalid frame not cancelled (%+v)", c.Base, c.Ops, out)
		}
		if d.cancelled && d.code != wire.VideoResetInvalid {
			t.Fatalf("%s: cancel code %#x", c.Base, d.code)
		}
		n++
	}
	if n < 100 {
		t.Fatalf("only %d mutation cases", n)
	}
}
