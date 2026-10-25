package opusnorm

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// feeder pushes packets with Mumble sequence numbers and collects output.
type feeder struct {
	t   testing.TB
	n   *Normaliser
	seq uint64
	out [][]byte
}

func newFeeder(t testing.TB, bitrate int) *feeder {
	t.Helper()
	n, err := New(bitrate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(n.Close)
	return &feeder{t: t, n: n}
}

// push sends p at the current sequence number, then advances it by units.
func (f *feeder) push(p []byte, units uint64) {
	f.t.Helper()
	out, err := f.n.Push(p, f.seq)
	if err != nil {
		f.t.Fatalf("push at %d: %v", f.seq, err)
	}
	f.out = append(f.out, out...)
	f.seq += units
}

func (f *feeder) end() { f.out = append(f.out, f.n.End()...) }

// decodeAll checks every output packet and decodes the whole stream.
func (f *feeder) decodeAll() []int16 {
	f.t.Helper()
	ref := newCodec(f.t, encConfig{bitrate: 16000})
	var pcm []int16
	for _, p := range f.out {
		pcm = append(pcm, checkVoice(f.t, ref, p)...)
	}
	return pcm
}

func checkTone(t *testing.T, pcm []int16, minSNR float64) {
	t.Helper()
	snr, dom := toneQuality(pcm, 440)
	if dom != 440 || snr < minSNR {
		t.Errorf("decoded tone: dominant %v Hz, SNR %.1f dB (want 440 Hz, >= %v dB)", dom, snr, minSNR)
	}
}

// frames20 is the number of 20 ms output packets samples of input should
// make: rounded up, as End pads the last one.
func frames20(samples int) int { return (samples + frameSamples20 - 1) / frameSamples20 }

func TestPacketSizes(t *testing.T) {
	for _, ms := range []int{10, 20, 40, 60} {
		for _, cfg := range []encConfig{
			{bitrate: 16000, bandwidth: opusBandwidthWideband}, // SILK
			{bitrate: 64000}, // hybrid or CELT
		} {
			t.Run(fmt.Sprintf("%dms_%dk", ms, cfg.bitrate/1000), func(t *testing.T) {
				in := newCodec(t, cfg).stream(ms, testRate)
				f := newFeeder(t, 40000)
				var want Stats
				for _, p := range in {
					switch s := frameSamples(p[0]); {
					case ms == 20:
						want.Passed++
					case s == frameSamples20:
						want.Split++
					default:
						want.Decoded++
					}
					f.push(p, uint64(ms/10))
				}
				f.end()
				total := len(in) * ms * 48
				if got, want := len(f.out), frames20(total); got != want {
					t.Fatalf("%d output packets, want %d", got, want)
				}
				st := f.n.Stats()
				t.Logf("toc %#x; stats %+v", in[0][0], st)
				if st.Passed != want.Passed || st.Split != want.Split || st.Decoded != want.Decoded {
					t.Errorf("stats %+v, want %d passed, %d split, %d decoded", st, want.Passed, want.Split, want.Decoded)
				}
				if ms == 20 {
					for i := range in {
						if !bytes.Equal(in[i], f.out[i]) {
							t.Fatalf("packet %d changed on pass-through", i)
						}
					}
				}
				checkTone(t, f.decodeAll(), 10)
			})
		}
	}
}

// Every Mumble packet length must be exercised through both the split and
// the decode path: 40 and 60 ms are single SILK frames at low bitrates and
// several 20 ms frames above.
func TestLongPacketsCoverBothPaths(t *testing.T) {
	for _, ms := range []int{40, 60} {
		silk := newCodec(t, encConfig{bitrate: 16000, bandwidth: opusBandwidthWideband}).stream(ms, 2880)
		celt := newCodec(t, encConfig{bitrate: 64000}).stream(ms, 2880)
		var pp parsed
		if err := parse(silk[0], &pp); err != nil || len(pp.frames) != 1 || pp.perSamples != ms*48 {
			t.Errorf("%d ms at 16 kbit/s: toc %#x, not one %d ms frame", ms, silk[0][0], ms)
		}
		if s := frameSamples(celt[0][0]); s != frameSamples20 || celt[0][0]&3 == 0 {
			t.Errorf("%d ms at 64 kbit/s: toc %#x, not 20 ms frames", ms, celt[0][0])
		}
	}
}

func TestMultiFramePackets(t *testing.T) {
	// CELT throughout, so that every frame has the same configuration (one
	// TOC per packet); at constant bitrate every frame has the same size, as
	// code 1 needs.
	cbr := newCodec(t, encConfig{bitrate: 64000, application: appAudio}).stream(20, 2*testRate)
	vbr := newCodec(t, encConfig{bitrate: 64000, application: appAudio, vbr: true}).stream(20, 2*testRate)
	ten := newCodec(t, encConfig{bitrate: 64000, application: appAudio}).stream(10, 2*testRate)

	for _, tc := range []struct {
		name  string
		src   [][]byte // code-0 packets, of 20 or 10 ms
		per   int      // frames per packet
		pack  func(frames [][]byte) []byte
		split bool
	}{
		{"code1_2x20", cbr, 2, func(f [][]byte) []byte { return code1(f[0], f[1]) }, true},
		{"code2_2x20", vbr, 2, func(f [][]byte) []byte { return code2(f[0], f[1]) }, true},
		{"code3_cbr_3x20", cbr, 3, func(f [][]byte) []byte { return code3(f, false, 0) }, true},
		{"code3_vbr_pad_3x20", vbr, 3, func(f [][]byte) []byte { return code3(f, true, 300) }, true},
		{"code1_2x10", ten, 2, func(f [][]byte) []byte { return code1(f[0], f[1]) }, false},
		{"code3_vbr_4x10", ten, 4, func(f [][]byte) []byte { return code3(f, true, 3) }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFeeder(t, 32000)
			units := uint64(frameSamples(tc.src[0][0]) / unitSamples * tc.per)
			samples := 0
			for i := 0; i+tc.per <= len(tc.src); i += tc.per {
				f.push(tc.pack(tc.src[i:i+tc.per]), units)
				samples += int(units) * unitSamples
			}
			f.end()
			if got, want := len(f.out), frames20(samples); got != want {
				t.Fatalf("%d output packets, want %d", got, want)
			}
			st := f.n.Stats()
			if tc.split && (st.Decoded != 0 || st.Split == 0) {
				t.Errorf("not split: %+v", st)
			}
			if tc.split {
				// Splitting keeps every frame's bytes: the output is the
				// source stream's packets (as code 0).
				for i, p := range f.out {
					if !bytes.Equal(p[1:], frameOf(tc.src[i])) || p[0] != tc.src[i][0]&^3 {
						t.Fatalf("split frame %d differs from the source frame", i)
					}
				}
			}
			if tc.name == "code1_2x10" && st.Passed == 0 {
				t.Errorf("a 20 ms packet of two 10 ms frames was not passed through: %+v", st)
			}
			checkTone(t, f.decodeAll(), 10)
		})
	}
}

// Lost packets are concealed: the output covers the gaps, and pass-through
// resumes once nothing is buffered.
func TestGapsConcealed(t *testing.T) {
	for _, ms := range []int{10, 20, 40, 60} {
		for _, fec := range []bool{false, true} {
			t.Run(fmt.Sprintf("%dms_fec=%v", ms, fec), func(t *testing.T) {
				in := newCodec(t, encConfig{bitrate: 24000, fec: fec}).stream(ms, 2*testRate)
				f := newFeeder(t, 24000)
				units := uint64(ms / 10)
				lost := map[int]bool{10: true, 20: true, 21: true}
				switch ms {
				case 10:
					lost[30], lost[31], lost[32] = true, true, true
				case 60:
					// 240 ms, the longest gap concealed: more than
					// libopus conceals in one call.
					lost[25], lost[26], lost[27], lost[28] = true, true, true, true
				}
				for i, p := range in {
					if lost[i] {
						f.seq += units
						continue
					}
					f.push(p, units)
				}
				f.end()
				total := len(in) * ms * 48
				if got, want := len(f.out), frames20(total); got != want {
					t.Fatalf("%d output packets, want %d (stats %+v)", got, want, f.n.Stats())
				}
				st := f.n.Stats()
				if want := uint64(len(lost)) * units; st.Concealed != want {
					t.Errorf("concealed %d units, want %d", st.Concealed, want)
				}
				if ms == 20 && st.Passed < uint64(len(in)-len(lost))*3/4 {
					t.Errorf("pass-through did not resume after a gap: %+v", st)
				}
				// Concealed audio is a guess, so the tone is less clean.
				checkTone(t, f.decodeAll(), 3)
			})
		}
	}
}

// Normalisers share the compiled module but nothing else: they run in
// parallel (go test -race).
func TestConcurrentNormalisers(t *testing.T) {
	streams := [][][]byte{
		newCodec(t, encConfig{bitrate: 24000}).stream(10, testRate/2),
		newCodec(t, encConfig{bitrate: 24000}).stream(60, testRate/2),
	}
	done := make(chan error)
	for g := 0; g < 8; g++ {
		go func() {
			n, err := New(24000)
			if err != nil {
				done <- err
				return
			}
			defer n.Close()
			in := streams[g%2]
			units := uint64(1) // 10 ms packets
			if g%2 == 1 {
				units = 6
			}
			total := 0
			for i, p := range in {
				out, err := n.Push(p, uint64(i)*units)
				if err != nil {
					done <- err
					return
				}
				total += len(out)
			}
			total += len(n.End())
			if want := frames20(len(in) * int(units) * unitSamples); total != want {
				err = fmt.Errorf("goroutine %d: %d packets, want %d", g, total, want)
			}
			done <- err
		}()
	}
	for range 8 {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
}

func TestLateAndDuplicatePacketsDropped(t *testing.T) {
	in := newCodec(t, encConfig{bitrate: 24000}).stream(20, testRate/2)
	f := newFeeder(t, 24000)
	for i, p := range in {
		f.push(p, 2)
		if i == 5 {
			out, err := f.n.Push(p, f.seq-2) // duplicate
			if err != nil || len(out) != 0 {
				t.Fatalf("duplicate: %d packets, %v", len(out), err)
			}
			out, err = f.n.Push(in[2], f.seq-8) // late
			if err != nil || len(out) != 0 {
				t.Fatalf("late: %d packets, %v", len(out), err)
			}
		}
	}
	f.end()
	if st := f.n.Stats(); st.Late != 2 || len(f.out) != len(in) {
		t.Errorf("late %d (want 2), %d packets out (want %d)", st.Late, len(f.out), len(in))
	}
}

// A gap too long to conceal, or a sequence that restarts, starts a new
// stream instead of inventing audio.
func TestDiscontinuities(t *testing.T) {
	in := newCodec(t, encConfig{bitrate: 24000}).stream(10, testRate/2)
	f := newFeeder(t, 24000)
	for i, p := range in {
		switch i {
		case 15:
			f.seq += 100 // a second of silence without a terminator
		case 30:
			f.seq = 0 // the client restarted its sequence
		}
		f.push(p, 1)
	}
	f.end()
	st := f.n.Stats()
	if st.Restarts != 2 || st.Concealed != 0 {
		t.Errorf("stats %+v, want 2 restarts and nothing concealed", st)
	}
	// 15 + 15 + 20 ten-ms packets, each stretch padded to 20 ms.
	if want := frames20(15*480) + frames20(15*480) + frames20(20*480); len(f.out) != want {
		t.Errorf("%d packets out, want %d", len(f.out), want)
	}
	f.decodeAll()
}

func TestStereoDownmixed(t *testing.T) {
	for _, ms := range []int{20, 40} {
		in := newCodec(t, encConfig{channels: 2, bitrate: 64000, application: appAudio}).stream(ms, testRate)
		if in[0][0]&0x4 == 0 {
			t.Fatalf("test encoder made a mono packet")
		}
		f := newFeeder(t, 40000)
		for _, p := range in {
			f.push(p, uint64(ms/10))
		}
		f.end()
		if len(f.out) != frames20(testRate) {
			t.Fatalf("%d packets out", len(f.out))
		}
		checkTone(t, f.decodeAll(), 10)
	}
}

func TestInvalidPacketsDropped(t *testing.T) {
	good := newCodec(t, encConfig{bitrate: 24000}).stream(20, 4*960)
	f := newFeeder(t, 24000)
	bad := [][]byte{
		nil,
		{0x48 | 1, 1, 2, 3},      // code 1, odd body
		{0x48 | 2},               // code 2 without a length
		{0x48 | 2, 200, 1},       // code 2, first frame longer than the packet
		{0x48 | 3},               // code 3 without a count
		{0x48 | 3, 0},            // code 3, no frames
		{0x48 | 3, 7},            // 7 x 20 ms is over 120 ms
		{0x48 | 3, 0x43, 250, 1}, // padding longer than the packet
		{0x48 | 3, 0x82, 252},    // VBR length cut short
		make([]byte, MaxInputBytes+1),
		append([]byte{0x48}, make([]byte, 1276)...), // a frame over 1275 bytes
	}
	f.push(good[0], 2)
	for _, p := range bad {
		out, err := f.n.Push(p, f.seq)
		if !errors.Is(err, ErrInvalidPacket) || len(out) != 0 {
			t.Errorf("% x...: %d packets, %v", p[:min(len(p), 4)], len(out), err)
		}
	}
	for _, p := range good[1:] {
		f.push(p, 2)
	}
	if st := f.n.Stats(); st.Invalid != uint64(len(bad)) || len(f.out) != len(good) {
		t.Errorf("stats %+v, %d out", st, len(f.out))
	}
}

// libopus keeps its scratch on the stack (VAR_ARRAYS). The stack sits at the
// bottom of memory (--stack-first) so an overflow traps rather than corrupt
// anything, and this measures how much of it the heaviest calls use: a
// stereo, fullband, high-complexity 60 ms encode, and decoding it.
func TestStackHeadroom(t *testing.T) {
	c := newCodec(t, encConfig{channels: 2, bitrate: 256000, application: appAudio, bandwidth: opusBandwidthFullband})
	if err := c.in.encoderCtl(c.enc, ctlSetComplexity, 10); err != nil {
		t.Fatal(err)
	}
	stereo, err := c.in.newDecoder(2)
	if err != nil {
		t.Fatal(err)
	}
	for _, ms := range []int{10, 20, 40, 60} {
		for _, p := range c.stream(ms, 9600) {
			c.decode(p)
			if _, err := c.in.decodeInto(nil, stereo, p, maxFrameSamples, 2, false); err != nil {
				t.Fatal(err)
			}
		}
	}
	silk := newCodec(t, encConfig{bitrate: 12000, fec: true})
	for _, p := range silk.stream(60, 9600) {
		silk.decode(p)
	}
	for _, in := range []*instance{c.in, silk.in} {
		end, _ := in.call1(in.mod.ExportedFunction("emscripten_stack_get_end"))
		base, _ := in.call1(in.mod.ExportedFunction("emscripten_stack_get_base"))
		if end != 0 {
			t.Fatalf("stack is not at the bottom of memory: [%d, %d)", end, base)
		}
		mem, _ := in.mem.Read(end, base-end)
		low := bytes.IndexFunc(mem, func(r rune) bool { return r != 0 })
		used := int(base-end) - low
		t.Logf("stack: %d of %d bytes used; linear memory %d bytes", used, base-end, in.mem.Size())
		if used > int(base-end)/2 {
			t.Errorf("libopus used %d of a %d-byte stack: less than half left", used, base-end)
		}
	}
}

func TestEndAndReuse(t *testing.T) {
	in := newCodec(t, encConfig{bitrate: 24000}).stream(10, 4800)
	f := newFeeder(t, 24000)
	if out := f.n.End(); len(out) != 0 {
		t.Fatalf("End with nothing buffered made %d packets", len(out))
	}
	for round := 0; round < 3; round++ {
		f.out = nil
		f.push(in[0], 1) // 10 ms: buffered
		if len(f.out) != 0 {
			t.Fatalf("10 ms made a packet")
		}
		f.end()
		if len(f.out) != 1 {
			t.Fatalf("End made %d packets, want 1", len(f.out))
		}
		f.decodeAll()
		f.seq = 1000 // a new stretch elsewhere in the sequence: no gap after End
	}
	if st := f.n.Stats(); st.Concealed != 0 || st.Restarts != 0 {
		t.Errorf("stats %+v", st)
	}
}

func FuzzPush(f *testing.F) {
	c := newCodec(f, encConfig{bitrate: 24000})
	for _, ms := range []int{10, 20, 40, 60} {
		for _, p := range c.stream(ms, 2*2880) {
			f.Add(append([]byte{byte(len(p)), 0}, p...))
		}
	}
	f.Add([]byte{3, 1, 0x4b | 3, 0x83, 0})
	f.Add([]byte{0xff, 0xff, 0x00})

	n, err := New(24000)
	if err != nil {
		f.Fatal(err)
	}
	ref := newCodec(f, encConfig{bitrate: 24000})
	f.Fuzz(func(t *testing.T, data []byte) {
		ref.t = t
		// data: a series of [length, sequence step, packet...].
		seq := uint64(0)
		var out [][]byte
		for len(data) >= 2 {
			l, step := int(data[0]), uint64(data[1])
			data = data[2:]
			l = min(l, len(data))
			got, err := n.Push(data[:l], seq)
			if err != nil && !errors.Is(err, ErrInvalidPacket) {
				t.Fatalf("push: %v", err)
			}
			out = append(out, got...)
			data = data[l:]
			seq += step % 16
		}
		out = append(out, n.End()...)
		for _, p := range out {
			checkVoice(t, ref, p)
		}
	})
}
