package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/netimpair"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

const mediaFPS = 30

type mediaLayer struct {
	width, height, kbps uint32
}

func (l mediaLayer) spec() *pb.ScreenShareLayer {
	return &pb.ScreenShareLayer{Width: l.width, Height: l.height, Bitrate: l.kbps * 1000}
}

func ffmpeg(t *testing.T, input []byte, args ...string) []byte {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ffmpeg", append([]string{"-hide_banner", "-loglevel", "error", "-xerror", "-filter_threads", "1"}, args...)...)
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		if e, ok := err.(*exec.ExitError); ok {
			t.Fatalf("ffmpeg %v: %v\n%s", args, err, e.Stderr)
		}
		t.Fatal(err)
	}
	return out
}

func encodeLayer(t *testing.T, layer mediaLayer) []wire.VideoFrame {
	t.Helper()
	rate := fmt.Sprintf("%dk", layer.kbps)
	args := []string{"-f", "lavfi", "-i",
		fmt.Sprintf("testsrc2=size=%dx%d:rate=%d,noise=alls=12:allf=t+u", layer.width, layer.height, mediaFPS),
		"-frames:v", "30", "-an", "-c:v", "libvpx-vp9", "-threads", "1",
		"-deadline", "realtime", "-cpu-used", "8", "-lag-in-frames", "0",
		"-g", "30", "-b:v", rate, "-minrate", rate, "-maxrate", rate, "-bufsize", rate}
	ivf := ffmpeg(t, nil, append(args, "-f", "ivf", "pipe:1")...)
	if len(ivf) < 32 || string(ivf[:4]) != "DKIF" {
		t.Fatal("missing IVF header")
	}
	in := bytes.NewReader(ivf[32:])
	var frames []wire.VideoFrame
	for in.Len() > 0 {
		var header [12]byte
		if _, err := io.ReadFull(in, header[:]); err != nil {
			t.Fatal(err)
		}
		size := binary.LittleEndian.Uint32(header[:4])
		if uint64(size) > uint64(in.Len()) {
			t.Fatalf("IVF packet is truncated: %d bytes", size)
		}
		data := make([]byte, size)
		if _, err := io.ReadFull(in, data); err != nil {
			t.Fatal(err)
		}
		frames = append(frames, wire.VideoFrame{Keyframe: len(frames) == 0, Data: data})
	}
	if len(frames) != 30 {
		t.Fatalf("encoded %d frames", len(frames))
	}
	return frames
}

func decodeGOP(t *testing.T, layer mediaLayer, frames []wire.VideoFrame) {
	t.Helper()
	var ivf bytes.Buffer
	ivf.WriteString("DKIF\x00\x00\x20\x00VP90")
	binary.Write(&ivf, binary.LittleEndian, uint16(layer.width))
	binary.Write(&ivf, binary.LittleEndian, uint16(layer.height))
	for _, value := range []uint32{mediaFPS, 1, uint32(len(frames)), 0} {
		binary.Write(&ivf, binary.LittleEndian, value)
	}
	for i, frame := range frames {
		binary.Write(&ivf, binary.LittleEndian, uint32(len(frame.Data)))
		binary.Write(&ivf, binary.LittleEndian, uint64(i))
		ivf.Write(frame.Data)
	}
	out := ffmpeg(t, ivf.Bytes(), "-threads", "1", "-f", "ivf", "-i", "pipe:0", "-an", "-f", "framemd5", "pipe:1")
	var decoded int
	for _, line := range bytes.Split(out, []byte{'\n'}) {
		if len(line) > 0 && line[0] != '#' {
			decoded++
		}
	}
	dim := fmt.Sprintf("#dimensions 0: %dx%d", layer.width, layer.height)
	if decoded != len(frames) || !bytes.Contains(out, []byte(dim)) {
		t.Fatalf("decoded %d/%d frames at expected %s:\n%s", decoded, len(frames), dim, out)
	}
}

var mediaOptions = neoclient.Options{Camera: true, ScreenShare: true, StreamReceiveWindow: 32 << 10}

func startMedia(t *testing.T, c *neoclient.Client, camera bool, layers []mediaLayer, temporal uint32) uint32 {
	t.Helper()
	const codec = "vp09.00.40.08"
	var specs []*pb.ScreenShareLayer
	for _, layer := range layers {
		specs = append(specs, layer.spec())
	}
	width, height := layers[0].width, layers[0].height
	var id uint32
	var err error
	if camera {
		id, err = c.CameraStart(t.Context(), &pb.CameraStart{Codec: codec, CodedWidth: width, CodedHeight: height, Framerate: mediaFPS, Layers: specs, TemporalLayers: temporal})
	} else {
		id, err = c.ShareStart(t.Context(), &pb.ScreenShareStart{Codec: codec, CodedWidth: width, CodedHeight: height, Framerate: mediaFPS, Layers: specs, TemporalLayers: temporal})
	}
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func openMedia(c *neoclient.Client, camera bool, id uint32, layer uint8, gop uint32) (*neoclient.VideoUp, error) {
	if camera {
		return c.OpenCameraUp(id, layer, gop)
	}
	return c.OpenVideoUpLayer(id, layer, gop)
}

func sendMedia(t *testing.T, c *neoclient.Client, camera bool, id uint32, samples [][]wire.VideoFrame) func() {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(time.Second / mediaFPS)
		defer tick.Stop()
		streams := make([]*neoclient.VideoUp, len(samples))
		defer func() {
			for _, stream := range streams {
				if stream != nil {
					stream.Close()
				}
			}
		}()
		var seq uint32
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
			for i := range streams {
				// Independent encoders need not start their keyframes in the
				// same tick. Leave the small GOP open through the high key.
				phase := uint32(0)
				if i == 0 && len(streams) > 1 {
					phase = 8
				}
				if seq < phase {
					continue
				}
				index := int(seq-phase) % len(samples[i])
				gop := (seq-phase)/uint32(len(samples[i])) + 1
				if index == 0 {
					stream, err := openMedia(c, camera, id, uint8(i), gop)
					if err != nil {
						t.Errorf("open video GOP: %v", err)
						return
					}
					if streams[i] != nil {
						streams[i].Close()
					}
					streams[i] = stream
				}
				frame := samples[i][index]
				frame.TS = seq * (1_000_000 / mediaFPS)
				if err := streams[i].WriteFrame(frame); err != nil {
					t.Errorf("upload layer %d GOP %d frame %d: %v", i, gop, index, err)
					return
				}
			}
			seq++
		}
	}()
	stop := func() {
		cancel()
		select {
		case <-done:
		case <-time.After(12 * time.Second):
			t.Error("media producer failed to stop")
		}
	}
	t.Cleanup(stop)
	return stop
}

func awaitMedia(t *testing.T, v *neoclient.Client, after time.Time, sender uint32, layer uint8, temporal int, within time.Duration) neoclient.VideoGOP {
	t.Helper()
	v.AwaitVideo(t, within, fmt.Sprintf("sender %d layer %d temporal %d", sender, layer, temporal), func(gops []*neoclient.VideoGOP) bool {
		for _, g := range gops {
			if matchesMedia(*g, after, sender, layer, temporal) {
				return true
			}
		}
		return false
	})
	for _, g := range v.VideoGOPs(sender) {
		if matchesMedia(g, after, sender, layer, temporal) {
			t.Logf("sender %d layer %d temporal %d: %d frames, %d payload bytes", sender, layer, temporal, len(g.Frames), g.Bytes())
			return g
		}
	}
	t.Fatal("matching GOP disappeared")
	return neoclient.VideoGOP{}
}

func matchesMedia(g neoclient.VideoGOP, after time.Time, sender uint32, layer uint8, temporal int) bool {
	if g.Header.Sender != sender || g.Header.Layer != layer || g.At.Before(after) ||
		g.Err != nil || len(g.Frames) < 3 || !g.Frames[0].Keyframe || !g.Done {
		return false
	}
	maxTemporal := 0
	for _, f := range g.Frames {
		maxTemporal = max(maxTemporal, int(f.Temporal))
	}
	return temporal < 0 || temporal == maxTemporal
}

func TestMediaBinary(t *testing.T) {
	if os.Getenv(neotest.ServerBinEnv) == "" {
		t.Skip("set NEO_SERVER_BIN to the Go or Rust server binary")
	}
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Fatal(err)
	}
	layers := []mediaLayer{{640, 360, 1100}, {480, 270, 260}}
	samples := [][]wire.VideoFrame{encodeLayer(t, layers[0]), encodeLayer(t, layers[1])}
	for _, camera := range []bool{false, true} {
		name := "share"
		if camera {
			name = "camera"
		}
		t.Run(name, func(t *testing.T) {
			testImpairedMedia(t, camera, layers, samples)
		})
	}
	t.Run("grid", testCameraGridBinary)
	t.Run("temporal cap", testTemporalCap)
	t.Run("transcoder cleanup", testTranscoderCleanup)
}

func testImpairedMedia(t *testing.T, camera bool, layers []mediaLayer, samples [][]wire.VideoFrame) {
	s := neotest.Start(t, neotest.Options{LogLevel: slog.LevelError, Configure: func(c *config.Config) {
		c.VideoTranscode = "off"
	}})
	src := s.Client(t, "sender", mediaOptions)
	id := startMedia(t, src, camera, layers, 1)
	proxy := netimpair.Start(t, s.Addr, netimpair.Config{
		Latency: 12 * time.Millisecond, QueueDelay: 250 * time.Millisecond, DownRate: 6_000_000,
	})
	v := s.ClientVia(t, proxy.Addr, "viewer", mediaOptions)
	if camera {
		if err := v.WatchCamera(t.Context(), src.Session(), true, nil); err != nil {
			t.Fatal(err)
		}
	} else if err := v.Watch(t.Context(), src.Session(), true); err != nil {
		t.Fatal(err)
	}
	stop := sendMedia(t, src, camera, id, samples)
	decodeGOP(t, layers[0], awaitMedia(t, v, time.Time{}, src.Session(), 0, 0, 14*time.Second).Frames)
	proxy.Update(func(c *netimpair.Config) { c.DownRate = 420_000 })
	decodeGOP(t, layers[1], awaitMedia(t, v, time.Now().Add(2*time.Second), src.Session(), 1, -1, 18*time.Second).Frames)
	proxy.Update(func(c *netimpair.Config) { c.DownRate = 6_000_000 })
	decodeGOP(t, layers[0], awaitMedia(t, v, time.Now(), src.Session(), 0, 0, 32*time.Second).Frames)
	if st := proxy.Stats(); st.Down.MaxQueueDelay == 0 {
		t.Fatalf("downlink never queued a packet: %+v", st)
	}
	if camera {
		if err := v.WatchCamera(t.Context(), src.Session(), true, &pb.CameraViewCap{MaxShortSide: layers[1].height, MaxFps: 15}); err != nil {
			t.Fatal(err)
		}
		decodeGOP(t, layers[1], awaitMedia(t, v, time.Now(), src.Session(), 1, 0, 6*time.Second).Frames)
		if err := v.WatchCamera(t.Context(), src.Session(), true, nil); err != nil {
			t.Fatal(err)
		}
		decodeGOP(t, layers[0], awaitMedia(t, v, time.Now(), src.Session(), 0, 0, 16*time.Second).Frames)
	}
	stop()
	testMediaResets(t, src, v, camera, id, samples[0][0])
}

func testMediaResets(t *testing.T, src, v *neoclient.Client, camera bool, id uint32, key wire.VideoFrame) {
	t.Helper()
	const last = 1 << 30
	bad, err := openMedia(src, camera, id, 0, last)
	if err != nil {
		t.Fatal(err)
	}
	defer bad.Abort()
	if err := bad.WriteFrame(wire.VideoFrame{Keyframe: true, Data: []byte{0}}); err != nil {
		t.Fatal(err)
	}
	if code, err := bad.WaitReset(3 * time.Second); err != nil || code != wire.VideoResetInvalid {
		t.Fatalf("invalid VP9 reset = %#x, %v", code, err)
	}
	after := time.Now()
	open, err := openMedia(src, camera, id, 0, last+1)
	if err != nil {
		t.Fatal(err)
	}
	defer open.Abort()
	if err := open.WriteFrame(key); err != nil {
		t.Fatal(err)
	}
	var gop uint32
	sender := src.Session()
	v.AwaitVideo(t, 3*time.Second, "open GOP before disconnect", func(gops []*neoclient.VideoGOP) bool {
		for _, g := range gops {
			if g.Header.Sender == sender && g.Header.Layer == 0 && g.At.After(after) && len(g.Frames) > 0 {
				gop = g.Header.GOP
				return true
			}
		}
		return false
	})
	src.Close()
	v.AwaitState(t, 5*time.Second, "sharer removed", func(state *neoclient.State) bool {
		return state.Users[sender] == nil
	})
	v.AwaitVideo(t, 5*time.Second, "GOP reset on disconnect", func(gops []*neoclient.VideoGOP) bool {
		for _, g := range gops {
			if g.Header.Sender == sender && g.Header.GOP == gop &&
				(g.Reset == wire.VideoResetEnded || g.Reset == wire.VideoResetSuperseded) {
				t.Logf("viewer GOP %d reset with %#x after disconnect", gop, g.Reset)
				return true
			}
		}
		return false
	})
}

func testCameraGridBinary(t *testing.T) {
	s := neotest.Start(t, neotest.Options{LogLevel: slog.LevelError, Configure: func(c *config.Config) { c.VideoTranscode = "off" }})
	proxy := netimpair.Start(t, s.Addr, netimpair.Config{Latency: 8 * time.Millisecond, DownRate: 5_000_000})
	v := s.ClientVia(t, proxy.Addr, "grid viewer", mediaOptions)
	layer := mediaLayer{160, 90, 110}
	frames := encodeLayer(t, layer)[:8]
	var clients []*neoclient.Client
	var ids []uint32
	var subs []*pb.CameraSubscription
	pace := time.NewTicker(250 * time.Millisecond)
	defer pace.Stop()
	for i := range 12 {
		select {
		case <-t.Context().Done():
			t.Fatal(t.Context().Err())
		case <-pace.C:
		}
		client := s.Client(t, fmt.Sprintf("camera %d", i+1), mediaOptions)
		clients = append(clients, client)
		ids = append(ids, startMedia(t, client, true, []mediaLayer{layer}, 1))
		subs = append(subs, &pb.CameraSubscription{Session: client.Session(), Watch: true})
	}
	if err := v.CameraWatch(t.Context(), subs...); err != nil {
		t.Fatal(err)
	}
	for i, c := range clients {
		if _, err := c.SendCameraGOP(ids[i], 0, 1, frames...); err != nil {
			t.Fatal(err)
		}
	}
	for _, client := range clients {
		g := awaitMedia(t, v, time.Time{}, client.Session(), 0, 0, 5*time.Second)
		if !g.Camera || len(g.Frames) != len(frames) {
			t.Fatalf("camera grid GOP: camera=%t, %d/%d frames", g.Camera, len(g.Frames), len(frames))
		}
		decodeGOP(t, layer, g.Frames)
	}
}

func testTranscoderCleanup(t *testing.T) {
	s := neotest.Start(t, neotest.Options{LogLevel: slog.LevelError, Configure: func(c *config.Config) {
		c.VideoTranscode = "on"
		c.CameraTranscode = true
	}})
	src := s.Client(t, "transcode sender", mediaOptions)
	v := s.Client(t, "transcode viewer", mediaOptions)
	layer := mediaLayer{640, 360, 350}
	id := startMedia(t, src, true, []mediaLayer{layer}, 1)
	if err := v.WatchCamera(t.Context(), src.Session(), true, &pb.CameraViewCap{MaxShortSide: 180}); err != nil {
		t.Fatal(err)
	}
	stop := sendMedia(t, src, true, id, [][]wire.VideoFrame{encodeLayer(t, layer)})
	decodeGOP(t, mediaLayer{320, 180, 0}, awaitMedia(t, v, time.Time{}, src.Session(), 1, 0, 12*time.Second).Frames)

	pid := s.BinaryPID()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	children, err := exec.CommandContext(ctx, "pgrep", "-x", "-P", strconv.Itoa(pid), "ffmpeg").Output()
	if err != nil {
		t.Fatalf("find ffmpeg children of server PID %d: %s, %v", pid, children, err)
	}
	stop()
	s.Kill()
	for _, field := range strings.Fields(string(children)) {
		child, err := strconv.Atoi(field)
		if err != nil || child <= 0 {
			t.Fatalf("invalid child PID %q", field)
		}
		if err := syscall.Kill(child, 0); err != syscall.ESRCH {
			t.Errorf("ffmpeg PID %d still present after server shutdown: %v", child, err)
		}
	}
	if err := syscall.Kill(-pid, 0); err != syscall.ESRCH {
		t.Errorf("server process group %d still present after shutdown: %v", pid, err)
	}
	t.Logf("server process group %d and ffmpeg PIDs %s are gone", pid, strings.TrimSpace(string(children)))
}

func testTemporalCap(t *testing.T) {
	layer := mediaLayer{320, 180, 300}
	var frames []wire.VideoFrame
	// The checked-in L1T3 sequence has independently decodable temporal rungs.
	for i, temporal := range []uint8{0, 2, 1, 2, 0, 2} {
		name := filepath.Join("..", "..", "internal", "vp9", "testdata", "real", fmt.Sprintf("svc-%02d.bin", i))
		data, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		frames = append(frames, wire.VideoFrame{Keyframe: i == 0, Temporal: temporal, Data: data})
	}
	s := neotest.Start(t, neotest.Options{LogLevel: slog.LevelError, Configure: func(c *config.Config) {
		c.VideoTranscode = "off"
	}})
	src := s.Client(t, "temporal sender", mediaOptions)
	id := startMedia(t, src, true, []mediaLayer{layer}, 3)
	proxy := netimpair.Start(t, s.Addr, netimpair.Config{Latency: 10 * time.Millisecond, DownRate: 2_000_000})
	v := s.ClientVia(t, proxy.Addr, "temporal viewer", mediaOptions)
	cap := func(fps uint32) {
		t.Helper()
		if err := v.WatchCamera(t.Context(), src.Session(), true, &pb.CameraViewCap{MaxFps: fps}); err != nil {
			t.Fatal(err)
		}
	}
	cap(30)
	sendMedia(t, src, true, id, [][]wire.VideoFrame{frames})
	full := awaitMedia(t, v, time.Time{}, src.Session(), 0, 2, 5*time.Second)
	decodeGOP(t, layer, full.Frames)
	cap(15)
	half := awaitMedia(t, v, time.Now(), src.Session(), 0, 1, 5*time.Second)
	decodeGOP(t, layer, half.Frames)
	if len(full.Frames) != 6 || len(half.Frames) != 3 {
		t.Fatalf("full and capped GOPs have %d and %d frames", len(full.Frames), len(half.Frames))
	}
	cap(30)
	decodeGOP(t, layer, awaitMedia(t, v, time.Now(), src.Session(), 0, 2, 9*time.Second).Frames)
}
