package wire

import (
	"bytes"
	"math"
	"testing"

	"github.com/mumble-neo/server/internal/pb"
)

// posBitsEqual compares positions bit for bit (NaN is valid on the wire).
func posBitsEqual(a, b Position) bool {
	return math.Float32bits(a.X) == math.Float32bits(b.X) &&
		math.Float32bits(a.Y) == math.Float32bits(b.Y) &&
		math.Float32bits(a.Z) == math.Float32bits(b.Z)
}

func FuzzClientVoice(f *testing.F) {
	f.Add([]byte{0x00, 0, 0, 2, 0xF8, 1, 2})
	f.Add([]byte{0x03, 31, 0xff, 0xff, 0, 0, 0x80, 0x3f, 0, 0, 0, 0x40, 0, 0, 0x40, 0x40})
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
			!posBitsEqual(sv.Pos, v.Pos) || !bytes.Equal(sv.Opus, v.Opus) || sv.Sender != 12345 {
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
			!posBitsEqual(again.Pos, v.Pos) || !bytes.Equal(again.Opus, v.Opus) {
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
