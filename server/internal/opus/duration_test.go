package opus

import (
	"testing"
	"time"
)

func TestDuration(t *testing.T) {
	cases := []struct {
		name   string
		packet []byte
		want   time.Duration
		err    error
	}{
		{"empty", nil, 0, ErrEmpty},
		{"SILK WB 20ms", []byte{9 << 3, 1, 2}, 20 * time.Millisecond, nil},
		{"SILK WB 10ms", []byte{8 << 3, 1}, 10 * time.Millisecond, nil},
		{"SILK WB 60ms", []byte{11 << 3, 1}, 60 * time.Millisecond, nil},
		{"CELT FB 2.5ms", []byte{28 << 3, 1}, 2500 * time.Microsecond, nil},
		{"CELT FB 20ms toc only", []byte{31 << 3}, 20 * time.Millisecond, nil},
		{"code 1 even body", []byte{18<<3 | 1, 1, 2}, 20 * time.Millisecond, nil},
		{"code 1 odd body", []byte{18<<3 | 1, 1, 2, 3}, 0, ErrMalformed},
		{"code 2", []byte{18<<3 | 2, 1, 2}, 20 * time.Millisecond, nil},
		{"code 2 no length", []byte{18<<3 | 2}, 0, ErrMalformed},
		{"code 3 no count", []byte{18<<3 | 3}, 0, ErrMalformed},
		{"code 3 zero count", []byte{18<<3 | 3, 0}, 0, ErrMalformed},
		{"code 3 four 5ms", []byte{17<<3 | 3, 4}, 20 * time.Millisecond, nil},
		{"code 3 two 60ms", []byte{11<<3 | 3, 2}, 120 * time.Millisecond, nil},
		{"code 3 three 60ms (too long)", []byte{11<<3 | 3, 3}, 0, ErrMalformed},
		{"stereo bit ignored", []byte{31<<3 | 4}, 20 * time.Millisecond, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Duration(tc.packet)
			if err != tc.err || got != tc.want {
				t.Fatalf("Duration(% x) = %v, %v; want %v, %v", tc.packet, got, err, tc.want, tc.err)
			}
		})
	}
}

// TestDurationAgreesWithFrameUnits: on every valid packet the strict and the
// forgiving reader agree once both are in 10 ms units (FrameUnits rounds half
// up and floors at one).
func TestDurationAgreesWithFrameUnits(t *testing.T) {
	for toc := 0; toc < 256; toc++ {
		for count := 1; count < 64; count++ {
			p := []byte{byte(toc), byte(count), 0}
			d, err := Duration(p)
			if err != nil {
				continue
			}
			want := uint64((d + 5*time.Millisecond) / (10 * time.Millisecond))
			if want < 1 {
				want = 1
			}
			if got := FrameUnits(p); got != want {
				t.Fatalf("toc %#02x count %d: Duration %v (%d units) but FrameUnits %d", toc, count, d, want, got)
			}
		}
	}
}

func BenchmarkDuration(b *testing.B) {
	p := []byte{31 << 3, 1, 2, 3}
	for i := 0; i < b.N; i++ {
		if _, err := Duration(p); err != nil {
			b.Fatal(err)
		}
	}
}
