// Package transcode runs the server's one transcoded screen-share layer
// (docs/protocol.md section 9, "Transcoded layer"): it decodes the frames of
// a share's smallest VP9 layer and re-encodes them to a small, low-bitrate
// VP9 rung. The server binary is static and links no codec, so the work is
// done by an ffmpeg child process, fed IVF on stdin and read as IVF on
// stdout; a crash or a decoder bug stays in that process.
//
// Every output frame is validated with package vp9 against the output size
// before it is handed on, exactly like client video.
package transcode

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Defaults for the options.
const (
	DefaultThreads          = 2
	DefaultQueue            = 16
	DefaultKeyframeInterval = 2 * time.Second
	DefaultGrace            = 200 * time.Millisecond
	// maxOutputFrame bounds one frame read from ffmpeg; anything larger
	// means the stream is out of sync (a 640x360 keyframe is a few KiB).
	maxOutputFrame = 4 << 20
)

// Transcoder is the interface package video consumes, spelled as an alias
// of an interface literal so that it is identical to any other declaration
// of the same method set that is also an alias.
type Transcoder = interface {
	Push(f wire.VideoFrame)
	Close() error
}

// Option tunes Factory and New.
type Option func(*options)

type options struct {
	logger   *slog.Logger
	threads  int
	queue    int
	keyInt   time.Duration
	grace    time.Duration
	onInput  func(ptsMicros int64) // tests: a queued source frame's pts
	onOutput func(ptsMicros int64) // tests: the output frame's absolute pts
}

// WithLogger sets the logger (default slog.Default()); ffmpeg's stderr is
// logged at debug level.
func WithLogger(l *slog.Logger) Option { return func(o *options) { o.logger = l } }

// WithThreads sets the encoder's thread count (default 2). The decoder runs
// on one thread: frame threading would delay every frame.
func WithThreads(n int) Option { return func(o *options) { o.threads = n } }

// WithQueue sets how many source frames may wait for ffmpeg (default 16).
func WithQueue(n int) Option { return func(o *options) { o.queue = n } }

// WithKeyframeInterval sets the forced keyframe interval (default 2 s).
func WithKeyframeInterval(d time.Duration) Option { return func(o *options) { o.keyInt = d } }

// WithGrace sets how long Close waits for ffmpeg to exit on its own after
// its stdin is closed before it SIGKILLs it (default 200 ms).
func WithGrace(d time.Duration) Option { return func(o *options) { o.grace = d } }

// Errors.
var (
	ErrNoFFmpeg = errors.New("transcode: ffmpeg not found")
	ErrNoVP9    = errors.New("transcode: ffmpeg lacks the libvpx-vp9 encoder or a VP9 decoder")
	ErrConfig   = errors.New("transcode: bad configuration")
)

// probe is the cached result of Available for one ffmpeg path.
type probe struct {
	path    string // resolved
	decoder string // "vp9" (ffmpeg's own) or "libvpx-vp9"
	err     error
}

var (
	probeMu    sync.Mutex
	probeCache = map[string]*probe{}
)

// Available reports whether ffmpeg (a name looked up in PATH, or a path)
// resolves and has the libvpx-vp9 encoder and a VP9 decoder. The probe runs
// once per name; later calls return the cached answer.
func Available(ffmpeg string) error { return getProbe(ffmpeg).err }

func getProbe(ffmpeg string) *probe {
	probeMu.Lock()
	defer probeMu.Unlock()
	if p, ok := probeCache[ffmpeg]; ok {
		return p
	}
	p := runProbe(ffmpeg)
	probeCache[ffmpeg] = p
	return p
}

func runProbe(ffmpeg string) *probe {
	if ffmpeg == "" {
		return &probe{err: ErrNoFFmpeg}
	}
	path, err := exec.LookPath(ffmpeg)
	if err != nil {
		return &probe{err: fmt.Errorf("%w: %v", ErrNoFFmpeg, err)}
	}
	list := func(kind string) (map[string]bool, error) {
		out, err := exec.Command(path, "-hide_banner", "-nostdin", "-loglevel", "error", "-"+kind).Output()
		if err != nil {
			return nil, fmt.Errorf("%w: %s -%s: %v", ErrNoFFmpeg, path, kind, err)
		}
		// Lines look like " V....D libvpx-vp9           libvpx VP9 (codec vp9)".
		names := map[string]bool{}
		for line := range strings.Lines(string(out)) {
			f := strings.Fields(line)
			if len(f) >= 2 && strings.HasPrefix(f[0], "V") {
				names[f[1]] = true
			}
		}
		return names, nil
	}
	enc, err := list("encoders")
	if err != nil {
		return &probe{err: err}
	}
	dec, err := list("decoders")
	if err != nil {
		return &probe{err: err}
	}
	p := &probe{path: path}
	switch {
	case !enc["libvpx-vp9"]:
		p.err = ErrNoVP9
	case dec["vp9"]:
		p.decoder = "vp9"
	case dec["libvpx-vp9"]:
		p.decoder = "libvpx-vp9"
	default:
		p.err = ErrNoVP9
	}
	return p
}

// Factory returns a constructor with package video's TranscoderFactory
// signature, running the given ffmpeg.
func Factory(ffmpeg string, opts ...Option) func(src, out vp9.Config, fps int, bitrate int, emit func(wire.VideoFrame)) (Transcoder, error) {
	return func(src, out vp9.Config, fps int, bitrate int, emit func(wire.VideoFrame)) (Transcoder, error) {
		t, err := New(ffmpeg, src, out, fps, bitrate, emit, opts...)
		if err != nil {
			return nil, err // a nil interface, not a nil *Process in one
		}
		return t, nil
	}
}

// Stats are a transcoder's counters.
type Stats struct {
	// Pushed counts source frames queued for ffmpeg; Dropped source frames
	// refused (queue full, waiting for a keyframe, ffmpeg gone).
	Pushed, Dropped uint64
	// Emitted counts output frames handed to emit; Invalid output frames
	// that failed validation; Skipped valid output frames dropped while
	// waiting for a keyframe after an invalid one.
	Emitted, Invalid, Skipped uint64
}

// Process is one running transcoder: one ffmpeg child.
type Process struct {
	src, out vp9.Config
	emit     func(wire.VideoFrame)
	opts     options
	log      *slog.Logger
	cmd      *exec.Cmd

	stdin          *os.File // our write end
	stdout, stderr *os.File // our read ends

	queue  chan []byte   // IVF frames (header + data) for the writer
	done   chan struct{} // closed by Close
	exited chan struct{} // closed once ffmpeg has been reaped
	wg     sync.WaitGroup
	closed atomic.Bool

	// Push state, under mu.
	mu       sync.Mutex
	started  bool // a source keyframe was queued
	needKey  bool // drop until the next source keyframe
	gopBase  int64
	lastPTS  int64
	lastPush time.Time

	exitErr   error // set by the reaper before exited is closed
	closeOnce sync.Once
	closeErr  error

	pushed, dropped, emitted, invalid, skipped atomic.Uint64
}

// New starts a transcoder: ffmpeg decodes frames of size src pushed with
// Push and encodes them at out's size, fps frames per second and about
// bitrate bits per second, with a keyframe every 2 s. emit is called, from
// one goroutine, with every valid output frame (Data is its own buffer); it
// must not call Close. emit is never called after Close returns.
func New(ffmpeg string, src, out vp9.Config, fps, bitrate int, emit func(wire.VideoFrame), opts ...Option) (*Process, error) {
	o := options{threads: DefaultThreads, queue: DefaultQueue, keyInt: DefaultKeyframeInterval, grace: DefaultGrace}
	for _, f := range opts {
		f(&o)
	}
	if o.logger == nil {
		o.logger = slog.Default()
	}
	o.threads = max(o.threads, 1)
	o.queue = max(o.queue, 1)
	if o.keyInt <= 0 {
		o.keyInt = DefaultKeyframeInterval
	}
	if !dimsOK(src) || !dimsOK(out) || fps < 1 || fps > 240 || bitrate < 1000 || emit == nil {
		return nil, fmt.Errorf("%w: src %dx%d out %dx%d fps %d bitrate %d", ErrConfig, src.Width, src.Height, out.Width, out.Height, fps, bitrate)
	}
	p := getProbe(ffmpeg)
	if p.err != nil {
		return nil, p.err
	}

	t := &Process{
		src: src, out: out, emit: emit, opts: o,
		log:     o.logger.With("component", "transcode", "out", fmt.Sprintf("%dx%d@%d", out.Width, out.Height, fps), "bitrate", bitrate),
		queue:   make(chan []byte, o.queue),
		done:    make(chan struct{}),
		exited:  make(chan struct{}),
		needKey: true,
	}
	t.cmd = exec.Command(p.path, Args(p.decoder, out, fps, bitrate, o.threads, o.keyInt)...)
	t.cmd.Env = []string{} // no inherited AV_LOG_FORCE_* and the like
	configure(t.cmd)

	var files []*os.File // child ends, closed after Start
	pipe := func() (r, w *os.File, err error) {
		r, w, err = os.Pipe()
		if err == nil {
			files = append(files, r, w)
		}
		return
	}
	cleanup := func() {
		for _, f := range files {
			f.Close()
		}
	}
	inR, inW, err := pipe()
	if err != nil {
		cleanup()
		return nil, err
	}
	outR, outW, err := pipe()
	if err != nil {
		cleanup()
		return nil, err
	}
	errR, errW, err := pipe()
	if err != nil {
		cleanup()
		return nil, err
	}
	t.cmd.Stdin, t.cmd.Stdout, t.cmd.Stderr = inR, outW, errW
	if err := t.cmd.Start(); err != nil {
		cleanup()
		return nil, fmt.Errorf("transcode: start ffmpeg: %w", err)
	}
	inR.Close()
	outW.Close()
	errW.Close()
	t.stdin, t.stdout, t.stderr = inW, outR, errR

	t.wg.Add(3)
	go t.writeLoop()
	go t.readLoop()
	go t.logLoop()
	go t.reap()

	// The file header goes first; Push only queues frames after it.
	t.queue <- ivfFileHeader(src.Width, src.Height, 1_000_000, 1)
	return t, nil
}

func dimsOK(c vp9.Config) bool {
	return c.Width >= 2 && c.Width <= 65535 && c.Height >= 2 && c.Height <= 65535
}

// Args is ffmpeg's command line (without the program name) for a decoder
// ("vp9" or "libvpx-vp9") and an output of out's size at fps and bitrate.
func Args(decoder string, out vp9.Config, fps, bitrate, threads int, keyInt time.Duration) []string {
	gop := max(1, int(math.Round(keyInt.Seconds()*float64(fps))))
	br := strconv.Itoa(bitrate)
	return []string{
		"-hide_banner", "-nostdin", "-nostats", "-loglevel", "error",
		// Input: IVF, said up front, and stream probing cut to the first
		// packet. Not -fflags nobuffer: it throws away the packets probing
		// read, the source keyframe among them, and nothing comes out
		// until the next one.
		"-probesize", "32", "-analyzeduration", "1", "-fpsprobesize", "0",
		"-flags", "low_delay",
		"-threads", "1", // decoder: frame threading would hold frames back
		"-f", "ivf", "-c:v", decoder, "-i", "pipe:0",
		"-map", "0:v:0", "-an", "-sn", "-dn",
		// Cap the rate with select, not fps: fps holds every frame until
		// the next one shows when its slot ends (~70 ms more latency at
		// 30 fps in, unbounded for a share that only sends on change);
		// select decides on the frame itself. A frame is kept when at
		// least 95% of an output interval passed since the last kept one,
		// so a 30 fps source gives exactly every third frame.
		"-vf", fmt.Sprintf("select='isnan(prev_selected_t)+gte(t-prev_selected_t,%.6f)',scale=%d:%d:flags=bilinear,format=yuv420p",
			0.95/float64(fps), out.Width, out.Height),
		"-filter_threads", "1",
		"-fps_mode", "passthrough",
		"-c:v", "libvpx-vp9", "-profile:v", "0", "-pix_fmt", "yuv420p",
		"-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1",
		"-threads", strconv.Itoa(threads),
		"-lag-in-frames", "0", "-auto-alt-ref", "0", "-error-resilient", "1",
		// CBR: minrate = maxrate = target; a half-second buffer.
		"-b:v", br, "-minrate", br, "-maxrate", br, "-bufsize", strconv.Itoa(max(bitrate/2, 1000)),
		// Keyframes come from the clock (force_key_frames, every keyInt of
		// source time); -g, which counts frames and so drifts with the
		// selected rate, is only a backstop well behind it.
		"-g", strconv.Itoa(3 * gop),
		// Half an output interval early, so the frame nearest each mark
		// takes it rather than the one after.
		"-force_key_frames", fmt.Sprintf("expr:gte(t,n_forced*%g-%g)", keyInt.Seconds(), 0.5/float64(fps)),
		"-f", "ivf", "-flush_packets", "1", "pipe:1",
	}
}

// Push queues a source frame (a frame of the src layer as relayed: TS in
// µs since its GOP's keyframe). It never blocks: when ffmpeg is behind and
// the queue is full the frame is dropped, and so is everything after it up
// to the next source keyframe, the first point the decoder can restart
// cleanly from. Frames before the first keyframe are dropped too. Data is
// copied.
func (t *Process) Push(f wire.VideoFrame) {
	if t.closed.Load() || len(f.Data) == 0 {
		t.dropped.Add(1)
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	if f.Keyframe {
		// Source pts keep increasing across GOPs: a new GOP starts after
		// the last frame by the wall time between the two pushes (at
		// least 1 ms), whatever its own TS says.
		var base int64
		if t.started {
			base = t.lastPTS + max(now.Sub(t.lastPush).Microseconds(), 1000)
		}
		t.gopBase = base - int64(f.TS)
	} else if t.needKey {
		t.dropped.Add(1)
		return
	}
	pts := t.gopBase + int64(f.TS)
	if t.started && pts <= t.lastPTS {
		pts = t.lastPTS + 1
	}
	select {
	case t.queue <- ivfFrame(pts, f.Data):
		t.pushed.Add(1)
		if t.opts.onInput != nil {
			t.opts.onInput(pts)
		}
		t.started, t.needKey = true, false
		t.lastPTS, t.lastPush = pts, now
	default:
		t.dropped.Add(1)
		t.needKey = true
	}
}

// writeLoop feeds ffmpeg's stdin from the queue.
func (t *Process) writeLoop() {
	defer t.wg.Done()
	for {
		select {
		case <-t.done:
			return
		case b := <-t.queue:
			if _, err := t.stdin.Write(b); err != nil {
				if !t.closed.Load() {
					t.log.Debug("ffmpeg stdin", "err", err)
				}
				// ffmpeg is gone: drain so Push keeps dropping cheaply
				// rather than filling the queue, until Close.
				for {
					select {
					case <-t.done:
						return
					case <-t.queue:
						t.dropped.Add(1)
					}
				}
			}
		}
	}
}

// readLoop parses ffmpeg's IVF output, validates each frame and emits it.
func (t *Process) readLoop() {
	defer t.wg.Done()
	ir := &ivfReader{r: bufio.NewReaderSize(t.stdout, 64<<10), maxFrame: maxOutputFrame}
	err := ir.readHeader()
	needKey := true
	var keyPTS int64
	for err == nil {
		var data []byte
		var pts int64
		data, pts, err = ir.next()
		if err != nil {
			break
		}
		info, verr := vp9.ParseFrame(data, t.out)
		switch {
		case verr != nil:
			t.invalid.Add(1)
			needKey = true
			t.log.Debug("invalid output frame", "err", verr, "bytes", len(data))
			continue
		case info.Keyframe:
			needKey, keyPTS = false, pts
		case needKey:
			t.skipped.Add(1)
			continue
		}
		if t.opts.onOutput != nil {
			t.opts.onOutput(pts)
		}
		ts := min(max(pts-keyPTS, 0), math.MaxUint32)
		if t.closed.Load() {
			continue // keep draining until ffmpeg is gone
		}
		t.emitted.Add(1)
		t.emit(wire.VideoFrame{Keyframe: info.Keyframe, TS: uint32(ts), Data: data})
	}
	if !t.closed.Load() && err != io.EOF {
		// Out of sync with ffmpeg: nothing more can be trusted. Killing it
		// lets the reaper see the end.
		t.log.Warn("ffmpeg output unreadable; stopping the transcoder", "err", err)
		select {
		case <-t.exited:
		default:
			killGroup(t.cmd)
		}
	}
	io.Copy(io.Discard, t.stdout) // until every writer is gone
}

// logLoop logs ffmpeg's stderr, a line at a time, at debug level.
func (t *Process) logLoop() {
	defer t.wg.Done()
	sc := bufio.NewScanner(t.stderr)
	sc.Buffer(make([]byte, 0, 4096), 64<<10)
	for sc.Scan() {
		if line := bytes.TrimSpace(sc.Bytes()); len(line) > 0 {
			t.log.Debug("ffmpeg", "line", string(line))
		}
	}
	io.Copy(io.Discard, t.stderr)
}

// reap waits for ffmpeg to exit.
func (t *Process) reap() {
	err := t.cmd.Wait()
	if !t.closed.Load() {
		if err == nil {
			err = errors.New("exited")
		}
		t.exitErr = fmt.Errorf("transcode: ffmpeg ended before Close: %w", err)
		t.log.Warn("ffmpeg ended", "err", err)
	}
	close(t.exited)
}

// Exited is closed once the ffmpeg process has ended, by Close or on its own.
func (t *Process) Exited() <-chan struct{} { return t.exited }

// Close stops the transcoder: it closes ffmpeg's stdin, gives it the grace
// period to exit, SIGKILLs its process group, reaps it and waits for every
// goroutine. It returns an error only if ffmpeg had ended on its own before.
// Close is idempotent and safe to call concurrently with Push.
func (t *Process) Close() error {
	t.closeOnce.Do(func() {
		t.closed.Store(true)
		close(t.done)
		t.stdin.Close()
		select {
		case <-t.exited:
		case <-time.After(t.opts.grace):
			killGroup(t.cmd)
			<-t.exited
		}
		// The process is reaped; a leftover holder of the pipes (none is
		// expected) must not keep the readers alive.
		t.stdout.Close()
		t.stderr.Close()
		t.wg.Wait()
		t.closeErr = t.exitErr
	})
	return t.closeErr
}

// Stats returns the counters.
func (t *Process) Stats() Stats {
	return Stats{
		Pushed: t.pushed.Load(), Dropped: t.dropped.Load(),
		Emitted: t.emitted.Load(), Invalid: t.invalid.Load(), Skipped: t.skipped.Load(),
	}
}
