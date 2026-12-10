//go:build unix

package transcode

import (
	"bytes"
	"cmp"
	"errors"
	"io"
	"log/slog"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// ffmpegName is the ffmpeg under test (TRANSCODE_FFMPEG, e.g. the image's
// cut-down build); the test source is always made with the one in PATH,
// which needs lavfi.
var ffmpegName = cmp.Or(os.Getenv("TRANSCODE_FFMPEG"), "ffmpeg")

var (
	src720 = vp9.Config{Width: 1280, Height: 720}
	out360 = vp9.Config{Width: 640, Height: 360}
)

func quietLogger() *slog.Logger {
	if testing.Verbose() && os.Getenv("TRANSCODE_DEBUG") != "" {
		return slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func needFFmpeg(t testing.TB) {
	t.Helper()
	if err := Available(ffmpegName); err != nil {
		t.Skipf("no usable ffmpeg: %v", err)
	}
}

// srcFrame is one frame of the generated source, as the relay would push it.
type srcFrame struct {
	wire.VideoFrame
	at time.Duration // offset from the stream start
}

var (
	sourceOnce   sync.Once
	sourceFrames []srcFrame
	sourceErr    error
)

// source is 8 s of testsrc2 at 1280x720, 30 fps, encoded the way a sharer
// would (libvpx-vp9 realtime, a keyframe every 2 s), split into frames.
func source(t testing.TB) []srcFrame {
	t.Helper()
	needFFmpeg(t)
	sourceOnce.Do(func() {
		dir, err := os.MkdirTemp("", "transcode-src")
		if err != nil {
			sourceErr = err
			return
		}
		defer os.RemoveAll(dir)
		file := filepath.Join(dir, "src.ivf")
		cmd := exec.Command("ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error",
			"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-t", "8",
			"-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1",
			"-lag-in-frames", "0", "-g", "60", "-keyint_min", "60", "-b:v", "1500k",
			"-pix_fmt", "yuv420p", "-f", "ivf", file)
		if out, err := cmd.CombinedOutput(); err != nil {
			sourceErr = errors.New(err.Error() + ": " + string(out))
			return
		}
		b, err := os.ReadFile(file)
		if err != nil {
			sourceErr = err
			return
		}
		ir := &ivfReader{r: bytes.NewReader(b), maxFrame: 8 << 20}
		if sourceErr = ir.readHeader(); sourceErr != nil {
			return
		}
		var keyPTS int64
		for {
			data, pts, err := ir.next()
			if err == io.EOF {
				break
			}
			if err != nil {
				sourceErr = err
				return
			}
			info, err := vp9.ParseFrame(data, src720)
			if err != nil {
				sourceErr = err
				return
			}
			if info.Keyframe {
				keyPTS = pts
			}
			sourceFrames = append(sourceFrames, srcFrame{
				VideoFrame: wire.VideoFrame{Keyframe: info.Keyframe, TS: uint32(pts - keyPTS), Data: data},
				at:         time.Duration(pts) * time.Microsecond,
			})
		}
	})
	if sourceErr != nil {
		t.Fatalf("source: %v", sourceErr)
	}
	if len(sourceFrames) < 200 || !sourceFrames[0].Keyframe {
		t.Fatalf("source: %d frames", len(sourceFrames))
	}
	return sourceFrames
}

// feed pushes frames at their real-time pace and returns the longest Push.
func feed(p *Process, frames []srcFrame) time.Duration {
	start := time.Now()
	var longest time.Duration
	for _, f := range frames {
		time.Sleep(time.Until(start.Add(f.at - frames[0].at)))
		t0 := time.Now()
		p.Push(f.VideoFrame)
		longest = max(longest, time.Since(t0))
	}
	return longest
}

type emitted struct {
	f  wire.VideoFrame
	at time.Time
}

type collector struct {
	mu     sync.Mutex
	frames []emitted
}

func (c *collector) emit(f wire.VideoFrame) {
	c.mu.Lock()
	c.frames = append(c.frames, emitted{f, time.Now()})
	c.mu.Unlock()
}

func (c *collector) snapshot() []emitted {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.frames)
}

// waitGoroutines waits for the goroutine count to fall back to n.
func waitGoroutines(t *testing.T, n int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for runtime.NumGoroutine() > n {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<20)
			t.Fatalf("goroutines: %d, want ≤ %d\n%s", runtime.NumGoroutine(), n, buf[:runtime.Stack(buf, true)])
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// assertGone checks that the process is reaped (no zombie, no process).
func assertGone(t *testing.T, p *Process) {
	t.Helper()
	pid := p.cmd.Process.Pid
	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("ffmpeg pid %d still exists after Close (kill 0: %v)", pid, err)
	}
	if err := syscall.Kill(-pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("ffmpeg process group %d still exists after Close (kill 0: %v)", pid, err)
	}
}

func TestTranscode(t *testing.T) {
	if testing.Short() {
		t.Skip("real-time: 8 s")
	}
	frames := source(t)
	before := runtime.NumGoroutine()

	const fps, bitrate = 10, 300_000
	var mu sync.Mutex
	pushedAt := map[int64]time.Time{}
	var outLatency []time.Duration
	var inPTS []int64
	c := &collector{}
	p, err := New(ffmpegName, src720, out360, fps, bitrate, c.emit, WithLogger(quietLogger()),
		withHooks(func(pts int64) {
			mu.Lock()
			pushedAt[pts] = time.Now()
			inPTS = append(inPTS, pts)
			mu.Unlock()
		}, func(pts int64) {
			now := time.Now()
			mu.Lock()
			defer mu.Unlock()
			// The source frame the fps filter picked for this slot: the
			// one nearest the output pts.
			i := sort.Search(len(inPTS), func(i int) bool { return inPTS[i] >= pts })
			best := -1
			for _, j := range []int{i - 1, i} {
				if j >= 0 && j < len(inPTS) && (best < 0 || abs(inPTS[j]-pts) < abs(inPTS[best]-pts)) {
					best = j
				}
			}
			if best >= 0 && abs(inPTS[best]-pts) < 20_000 {
				outLatency = append(outLatency, now.Sub(pushedAt[inPTS[best]]))
			}
		}))
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	longest := feed(p, frames)
	time.Sleep(300 * time.Millisecond) // let the last frames out
	wall := time.Since(start)
	if err := p.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	assertGone(t, p)
	waitGoroutines(t, before)

	out := c.snapshot()
	st := p.Stats()
	t.Logf("stats %+v, longest Push %v", st, longest)
	if st.Dropped != 0 || st.Invalid != 0 {
		t.Errorf("dropped %d source frames, %d invalid output frames", st.Dropped, st.Invalid)
	}
	if longest > 5*time.Millisecond {
		t.Errorf("a Push took %v", longest)
	}

	// Count and pace.
	dur := frames[len(frames)-1].at - frames[0].at + time.Second/30
	want := int(dur.Seconds() * fps)
	if len(out) < want*85/100 || len(out) > want*110/100+1 {
		t.Errorf("%d output frames for %v at %d fps, want about %d", len(out), dur, fps, want)
	}

	// Every frame valid at the output size, GOP rules hold, keyframes at
	// least every ~2 s, TS increasing within a GOP.
	var gop vp9.GOP
	var bytesOut int
	var lastKeyAt time.Time
	var keys int
	var lastTS, lastTSBefore uint32
	for i, e := range out {
		if e.f.Keyframe {
			gop = vp9.GOP{}
			if !lastKeyAt.IsZero() {
				if gap := e.at.Sub(lastKeyAt); gap > 2300*time.Millisecond {
					t.Errorf("frame %d: %v since the last keyframe", i, gap)
				}
			}
			lastKeyAt = e.at
			keys++
			if e.f.TS != 0 {
				t.Errorf("frame %d: keyframe TS %d", i, e.f.TS)
			}
		} else if i == 0 {
			t.Fatalf("first output frame is not a keyframe")
		} else if e.f.TS <= lastTS {
			t.Errorf("frame %d: TS %d after %d", i, e.f.TS, lastTS)
		}
		lastTS = e.f.TS
		if _, err := gop.Check(e.f.Keyframe, 0, e.f.Data, out360); err != nil {
			t.Errorf("frame %d: %v", i, err)
		}
		if i > 0 && !e.f.Keyframe && e.f.TS-lastTSBefore < 95_000 {
			t.Errorf("frame %d: TS %d only %d µs after the previous frame", i, e.f.TS, e.f.TS-lastTSBefore)
		}
		lastTSBefore = e.f.TS
		bytesOut += len(e.f.Data)
	}
	if keys < 4 || keys > 5 {
		t.Errorf("%d keyframes in %v", keys, dur)
	}
	kbps := float64(bytesOut*8) / dur.Seconds() / 1000
	t.Logf("output: %d frames, %d keyframes, %.0f kbit/s (target %d)", len(out), keys, kbps, bitrate/1000)
	if kbps < 0.5*bitrate/1000 || kbps > 1.5*bitrate/1000 {
		t.Errorf("average bitrate %.0f kbit/s, target %d", kbps, bitrate/1000)
	}

	// Latency.
	mu.Lock()
	lat := slices.Clone(outLatency)
	mu.Unlock()
	if len(lat) < len(out)*8/10 {
		t.Fatalf("matched %d of %d output frames to a source frame", len(lat), len(out))
	}
	slices.Sort(lat)
	p50, p95, worst := lat[len(lat)/2], lat[len(lat)*95/100], lat[len(lat)-1]
	t.Logf("latency push→emit over %d frames: p50 %v, p95 %v, max %v", len(lat), p50, p95, worst)
	if p95 > 250*time.Millisecond || worst > 500*time.Millisecond {
		t.Errorf("latency p95 %v max %v", p95, worst)
	}

	// CPU.
	ps := p.cmd.ProcessState
	cpu := ps.UserTime() + ps.SystemTime()
	t.Logf("ffmpeg CPU: %v over %v wall = %.0f%% of one core (1280x720@30 → 640x360@10)", cpu, wall.Round(time.Millisecond), 100*cpu.Seconds()/wall.Seconds())
}

func abs(x int64) int64 {
	if x < 0 {
		return -x
	}
	return x
}

func withHooks(in, out func(int64)) Option {
	return func(o *options) { o.onInput, o.onOutput = in, out }
}

// A stalled ffmpeg (SIGSTOP) must not block Push; once it runs again the
// output resumes at the next source keyframe.
func TestStalledFFmpegNeverBlocksPush(t *testing.T) {
	if testing.Short() {
		t.Skip("real-time")
	}
	frames := source(t)
	before := runtime.NumGoroutine()
	c := &collector{}
	p, err := New(ffmpegName, src720, out360, 10, 300_000, c.emit, WithLogger(quietLogger()), WithQueue(8))
	if err != nil {
		t.Fatal(err)
	}
	pid := p.cmd.Process.Pid
	feed(p, frames[:30]) // 1 s running
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	// 2.5 s stalled, frames as fast as they come: ~75 frames of up to
	// 100+ KiB, far more than the pipe and the queue hold.
	stalled := frames[30:105]
	var longest time.Duration
	for _, f := range stalled {
		t0 := time.Now()
		p.Push(f.VideoFrame)
		longest = max(longest, time.Since(t0))
	}
	if longest > 5*time.Millisecond {
		t.Errorf("Push took %v with ffmpeg stopped", longest)
	}
	dropped := p.Stats().Dropped
	if dropped == 0 {
		t.Errorf("no frame dropped while ffmpeg was stopped")
	}
	n := len(c.snapshot())
	if err := syscall.Kill(pid, syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}
	feed(p, frames[105:]) // includes the keyframes at 4 s and 6 s
	time.Sleep(300 * time.Millisecond)
	if err := p.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	out := c.snapshot()
	t.Logf("longest Push while stopped %v; stats %+v; %d frames before the stall resumed, %d after", longest, p.Stats(), n, len(out)-n)
	if len(out)-n < 20 {
		t.Errorf("only %d frames after SIGCONT", len(out)-n)
	}
	var gop vp9.GOP
	for i, e := range out {
		if e.f.Keyframe {
			gop = vp9.GOP{}
		}
		if _, err := gop.Check(e.f.Keyframe, 0, e.f.Data, out360); err != nil {
			t.Errorf("frame %d: %v", i, err)
		}
	}
	assertGone(t, p)
	waitGoroutines(t, before)
}

// Close on a stopped ffmpeg: the grace period passes, SIGKILL takes it.
func TestCloseStoppedFFmpeg(t *testing.T) {
	needFFmpeg(t)
	before := runtime.NumGoroutine()
	p, err := New(ffmpegName, src720, out360, 10, 300_000, func(wire.VideoFrame) {}, WithLogger(quietLogger()))
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(p.cmd.Process.Pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	t0 := time.Now()
	p.Close()
	if d := time.Since(t0); d > 2*time.Second {
		t.Errorf("Close took %v", d)
	}
	assertGone(t, p)
	waitGoroutines(t, before)
}

// Garbage in: ffmpeg may complain or quit, but nothing hangs or panics.
func TestGarbageInput(t *testing.T) {
	needFFmpeg(t)
	before := runtime.NumGoroutine()
	c := &collector{}
	p, err := New(ffmpegName, src720, out360, 10, 300_000, c.emit, WithLogger(quietLogger()))
	if err != nil {
		t.Fatal(err)
	}
	r := rand.New(rand.NewPCG(1, 2))
	var longest time.Duration
	for i := range 300 {
		b := make([]byte, 1+r.IntN(20000))
		for j := range b {
			b[j] = byte(r.Uint32())
		}
		if i%10 == 0 {
			b[0] = 0x82 // looks like a profile 0 keyframe's first byte
		}
		t0 := time.Now()
		p.Push(wire.VideoFrame{Keyframe: i%10 == 0, TS: uint32(i%10) * 33_333, Data: b})
		longest = max(longest, time.Since(t0))
		if i%30 == 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
	time.Sleep(200 * time.Millisecond)
	done := make(chan error, 1)
	go func() { done <- p.Close() }()
	select {
	case err := <-done:
		t.Logf("Close: %v; stats %+v; longest Push %v", err, p.Stats(), longest)
	case <-time.After(5 * time.Second):
		t.Fatal("Close hung after garbage input")
	}
	if longest > 5*time.Millisecond {
		t.Errorf("Push took %v", longest)
	}
	for i, e := range c.snapshot() {
		if _, err := vp9.ParseFrame(e.f.Data, out360); err != nil {
			t.Errorf("emitted invalid frame %d: %v", i, err)
		}
	}
	assertGone(t, p)
	waitGoroutines(t, before)
}

// ffmpeg dying on its own: Push keeps returning, Exited closes, Close
// reports it.
func TestFFmpegCrash(t *testing.T) {
	frames := source(t)
	before := runtime.NumGoroutine()
	p, err := New(ffmpegName, src720, out360, 10, 300_000, func(wire.VideoFrame) {}, WithLogger(quietLogger()))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range frames[:10] {
		p.Push(f.VideoFrame)
	}
	syscall.Kill(p.cmd.Process.Pid, syscall.SIGKILL)
	select {
	case <-p.Exited():
	case <-time.After(5 * time.Second):
		t.Fatal("Exited not closed after the crash")
	}
	var longest time.Duration
	for _, f := range frames {
		t0 := time.Now()
		p.Push(f.VideoFrame)
		longest = max(longest, time.Since(t0))
	}
	if longest > 5*time.Millisecond {
		t.Errorf("Push took %v after the crash", longest)
	}
	if err := p.Close(); err == nil || !strings.Contains(err.Error(), "before Close") {
		t.Errorf("Close after a crash: %v", err)
	}
	assertGone(t, p)
	waitGoroutines(t, before)
}

// Frames before the first keyframe are dropped; nothing reaches ffmpeg.
func TestDropsBeforeKeyframe(t *testing.T) {
	frames := source(t)
	p, err := New(ffmpegName, src720, out360, 10, 300_000, func(wire.VideoFrame) {}, WithLogger(quietLogger()))
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	for _, f := range frames[1:20] {
		p.Push(f.VideoFrame)
	}
	if st := p.Stats(); st.Pushed != 0 || st.Dropped != 19 {
		t.Errorf("stats %+v, want 0 pushed, 19 dropped", st)
	}
	p.Push(frames[0].VideoFrame)
	if st := p.Stats(); st.Pushed != 1 {
		t.Errorf("stats %+v after the keyframe", st)
	}
}

func TestStartLatency(t *testing.T) {
	frames := source(t)
	first := make(chan time.Time, 1)
	t0 := time.Now()
	p, err := New(ffmpegName, src720, out360, 10, 300_000, func(f wire.VideoFrame) {
		select {
		case first <- time.Now():
		default:
		}
	}, WithLogger(quietLogger()))
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	started := time.Now()
	go feed(p, frames[:15])
	select {
	case at := <-first:
		t.Logf("New took %v; first output frame %v after the first push", started.Sub(t0), at.Sub(started))
		if at.Sub(started) > time.Second {
			t.Errorf("first frame after %v", at.Sub(started))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no output")
	}
}

func TestAvailable(t *testing.T) {
	if err := Available("/nonexistent/ffmpeg"); !errors.Is(err, ErrNoFFmpeg) {
		t.Errorf("missing binary: %v", err)
	}
	if err := Available(""); !errors.Is(err, ErrNoFFmpeg) {
		t.Errorf("empty name: %v", err)
	}
	// Some binary that runs but is not ffmpeg.
	if path, err := exec.LookPath("true"); err == nil {
		if err := Available(path); err == nil {
			t.Errorf("%s accepted as ffmpeg", path)
		}
	}
	if _, err := New("/nonexistent/ffmpeg", src720, out360, 10, 300_000, func(wire.VideoFrame) {}); err == nil {
		t.Error("New with a missing ffmpeg succeeded")
	}
}

func TestFactoryConfig(t *testing.T) {
	f := Factory("/nonexistent/ffmpeg")
	for _, c := range []struct {
		src, out     vp9.Config
		fps, bitrate int
	}{
		{vp9.Config{}, out360, 10, 300_000},
		{src720, vp9.Config{Width: 1, Height: 360}, 10, 300_000},
		{src720, out360, 0, 300_000},
		{src720, out360, 10, 0},
	} {
		tr, err := f(c.src, c.out, c.fps, c.bitrate, func(wire.VideoFrame) {})
		if !errors.Is(err, ErrConfig) || tr != nil {
			t.Errorf("%+v: %v, %v", c, tr, err)
		}
	}
	if tr, err := f(src720, out360, 10, 300_000, nil); err == nil || tr != nil {
		t.Errorf("nil emit: %v, %v", tr, err)
	}
}

func TestArgs(t *testing.T) {
	a := strings.Join(Args("vp9", out360, 10, 250_000, 2, 2*time.Second), " ")
	for _, want := range []string{
		"-f ivf -c:v vp9 -i pipe:0",
		"select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.095000)',scale=640:360",
		"-c:v libvpx-vp9 -profile:v 0 -pix_fmt yuv420p",
		"-deadline realtime -cpu-used 8 -row-mt 1 -threads 2",
		"-lag-in-frames 0", "-error-resilient 1",
		"-b:v 250000 -minrate 250000 -maxrate 250000",
		"-g 60", "expr:gte(t,n_forced*2-0.05)",
		"-f ivf -flush_packets 1 pipe:1",
		"-loglevel error", "-nostdin",
	} {
		if !strings.Contains(a, want) {
			t.Errorf("args lack %q:\n%s", want, a)
		}
	}
}

func TestIVFRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	buf.Write(ivfFileHeader(640, 360, 1_000_000, 1))
	buf.Write(ivfFrame(0, []byte{1, 2, 3}))
	buf.Write(ivfFrame(123456, []byte{4}))
	ir := &ivfReader{r: &buf, maxFrame: 10}
	if err := ir.readHeader(); err != nil {
		t.Fatal(err)
	}
	d, pts, err := ir.next()
	if err != nil || pts != 0 || !bytes.Equal(d, []byte{1, 2, 3}) {
		t.Fatalf("%v %d %v", d, pts, err)
	}
	d, pts, err = ir.next()
	if err != nil || pts != 123456 || !bytes.Equal(d, []byte{4}) {
		t.Fatalf("%v %d %v", d, pts, err)
	}
	if _, _, err := ir.next(); err != io.EOF {
		t.Fatalf("end: %v", err)
	}
	// 1/10 s units.
	ir = &ivfReader{den: 10, num: 1}
	if got := ir.micros(25); got != 2_500_000 {
		t.Errorf("micros(25) at 1/10 = %d", got)
	}
	// Oversized and empty frames are refused.
	buf.Reset()
	buf.Write(ivfFileHeader(640, 360, 10, 1))
	buf.Write(ivfFrame(0, make([]byte, 11)))
	ir = &ivfReader{r: &buf, maxFrame: 10}
	ir.readHeader()
	if _, _, err := ir.next(); !errors.Is(err, errIVF) {
		t.Errorf("oversized: %v", err)
	}
	ir = &ivfReader{r: bytes.NewReader([]byte("RIFF0000000000000000000000000000"))}
	if err := ir.readHeader(); !errors.Is(err, errIVF) {
		t.Errorf("bad magic: %v", err)
	}
}

// Factory's result is assignable to a named factory type spelled like
// package video's, as long as that names the interface by the alias.
type factoryType func(src, out vp9.Config, fps int, bitrate int, emit func(wire.VideoFrame)) (Transcoder, error)

var _ factoryType = Factory(ffmpegName)
