package wire

import (
	"bytes"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/pb"
)

// posBitsEqual compares sealed positions (opaque bytes).
func posBitsEqual(a, b Position) bool { return a == b }

func FuzzClientVoice(f *testing.F) {
	f.Add([]byte{0x00, 0, 0, 2, 0xF8, 1, 2})
	f.Add(append([]byte{0x03, 31, 0xff, 0xff}, make([]byte, PositionSize+2)...))
	f.Fuzz(func(t *testing.T, b []byte) {
		v, err := ParseClientVoice(b)
		if err != nil {
			return
		}
		out := v.AppendTo(nil)
		if !bytes.Equal(out, b) {
			t.Fatalf("re-encode differs\n in %x\nout %x", b, out)
		}
		relay := AppendRelay(nil, &v, ContextNormal, 12345, true)
		sv, err := ParseServerVoice(relay)
		if err != nil {
			t.Fatalf("relay does not parse: %v", err)
		}
		if sv.Seq != v.Seq || sv.Terminator != v.Terminator || sv.HasPos != v.HasPos ||
			!posBitsEqual(sv.Pos, v.Pos) || !bytes.Equal(sv.Body, v.Body) || sv.Sender != 12345 {
			t.Fatalf("relay lost data: %+v vs %+v", sv, v)
		}
	})
}

func FuzzServerVoice(f *testing.F) {
	f.Add([]byte{0x00, 2, 0xAC, 0x02, 0x00, 0x02, 1, 2, 3})
	f.Add([]byte{0x01, 0, 0x01, 0, 0})
	f.Fuzz(func(t *testing.T, b []byte) {
		v, err := ParseServerVoice(b)
		if err != nil {
			return
		}
		again, err := ParseServerVoice(v.AppendTo(nil))
		if err != nil {
			t.Fatalf("re-encode does not parse: %v", err)
		}
		if again.Sender != v.Sender || again.Seq != v.Seq || again.Context != v.Context ||
			!posBitsEqual(again.Pos, v.Pos) || !bytes.Equal(again.Body, v.Body) {
			t.Fatalf("round trip: %+v vs %+v", again, v)
		}
	})
}

func FuzzPing(f *testing.F) {
	f.Add(AppendPing(nil, 99))
	f.Fuzz(func(t *testing.T, b []byte) {
		ts, err := ParsePing(b)
		if err != nil {
			return
		}
		if !bytes.Equal(AppendPing(nil, ts), b) {
			t.Fatal("ping round trip")
		}
	})
}

func FuzzFrame(f *testing.F) {
	seed, _ := EncodeFrame(&pb.ClientMessage{Req: 1, Msg: &pb.ClientMessage_Hello{Hello: &pb.Hello{ProtoMajor: 1}}})
	f.Add(seed)
	f.Add([]byte{0xff, 0xff, 0xff, 0xff, 0x0f})
	f.Fuzz(func(t *testing.T, b []byte) {
		r := NewReader(bytes.NewReader(b))
		for i := 0; i < 8; i++ {
			if err := r.Read(&pb.ClientMessage{}); err != nil {
				return
			}
		}
	})
}

// FuzzVideoFrame: a frame that parses has no reserved flag bits and
// survives a re-encode (K, T, ts and data), and so does a 0x14 header.
func FuzzVideoFrame(f *testing.F) {
	f.Add([]byte{3, 0x05, 0, 0, 0, 9, 1, 2, 3})
	f.Add([]byte{1, 0xf8, 0, 0, 0, 0, 0x82})
	f.Add([]byte{0xac, 0x02, 0, 0, 0, 9, 1, 0, 0, 0, 7})
	f.Fuzz(func(t *testing.T, b []byte) {
		if fr, err := ReadVideoFrame(bytes.NewReader(b), nil, 1<<16); err == nil {
			if fr.Flags()&VideoFlagsReserved != 0 || fr.Temporal > 3 {
				t.Fatalf("parsed flags %#x T %d", fr.Flags(), fr.Temporal)
			}
			again, err := ReadVideoFrame(bytes.NewReader(AppendVideoFrame(nil, fr)), nil, 1<<16)
			if err != nil || again.Keyframe != fr.Keyframe || again.Temporal != fr.Temporal || again.TS != fr.TS || !bytes.Equal(again.Data, fr.Data) {
				t.Fatalf("re-encode: %+v %v, want %+v", again, err, fr)
			}
		}
		if h, err := ReadVideoDownHeader(bytes.NewReader(b)); err == nil {
			again, err := ReadVideoDownHeader(bytes.NewReader(AppendVideoDownHeader(nil, h)))
			if err != nil || again != h {
				t.Fatalf("header re-encode: %+v %v, want %+v", again, err, h)
			}
		}
	})
}
