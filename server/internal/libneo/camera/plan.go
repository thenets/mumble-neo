// Package camera is libneo's camera video policy (docs/protocol.md section
// 12, "Client behaviour"): everything of the web client's camera that is not
// capture, codec or drawing, ported to Go so the native clients (macOS,
// Windows, Linux over libneo) run the same numbers and behaviour as the web
// client without writing it three times.
//
// It is pure: no network, no clock of its own (every method takes now in
// milliseconds), no cgo. server/internal/libneo glues it to the session.
//
// Each file names the web file it ports; keep them in step:
//
//	plan.go     web/src/video/cameraPlan.ts   presets, ladder, viewer caps
//	rate.go     web/src/video/cameraRate.ts   the adaptation controller
//	bucket.go   web/src/video/encoder.ts      ShareBucket (the server's bucket, mirrored)
//	sender.go   web/src/video/encoder.ts      ShareEncoder without the codec
//	watch.go    web/src/video/cameraWatch.ts  batched CameraWatch planning
//	playout.go  web/src/video/playout.ts      adaptive playout delay
//	viewer.go   web/src/video/viewers.ts      GOP ordering of received streams (decoder-free)
package camera

import "math"

// Quality is a camera quality preset, as lnpb.CameraQuality (the values are
// the same): the sender's cap ("Camera quality") and the viewer's
// ("Incoming video quality").
type Quality int32

const (
	QualityAuto    Quality = 0
	QualityHigh    Quality = 1
	QualityMid     Quality = 2
	QualityLow     Quality = 3
	QualityVeryLow Quality = 4
)

// Valid reports whether q is one of the presets.
func (q Quality) Valid() bool { return q >= QualityAuto && q <= QualityVeryLow }

// SendCap is the most a sender sends: the largest short side, frame rate
// and bitrate (the whole camera).
type SendCap struct{ MaxShort, MaxFps, MaxBitrate int }

// SendPresets (cameraPlan.ts SEND_PRESETS). Auto and High differ only on the
// viewer side.
var SendPresets = map[Quality]SendCap{
	QualityAuto:    {720, 30, 2_000_000},
	QualityHigh:    {720, 30, 2_000_000},
	QualityMid:     {540, 30, 1_000_000},
	QualityLow:     {360, 30, 500_000},
	QualityVeryLow: {180, 15, 150_000},
}

// ViewCap is a CameraViewCap (0: no limit, per field).
type ViewCap struct{ MaxShortSide, MaxFps, MaxBitrate uint32 }

// ViewPresets (cameraPlan.ts VIEW_PRESETS); Auto's MaxShortSide comes from
// the tile (AutoShortSide).
var ViewPresets = map[Quality]ViewCap{
	QualityAuto:    {0, 0, 0},
	QualityHigh:    {0, 0, 0},
	QualityMid:     {540, 30, 1_200_000},
	QualityLow:     {360, 15, 500_000},
	QualityVeryLow: {180, 8, 150_000},
}

// Point is one operating point of the send ladder.
type Point struct{ Short, Fps, Bitrate int }

// Points is the full ladder, best first (cameraPlan.ts CAMERA_POINTS):
//
//	720p30 2.0M -> 720p24 1.6M -> 540p30 1.2M -> 540p24 1.0M -> 360p30 700k
//	  -> 360p24 560k -> 360p20 450k -> 360p15 350k -> 180p15 150k (one layer)
var Points = []Point{
	{720, 30, 2_000_000},
	{720, 24, 1_600_000},
	{540, 30, 1_200_000},
	{540, 24, 1_000_000},
	{360, 30, 700_000},
	{360, 24, 560_000},
	{360, 20, 450_000},
	{360, 15, 350_000},
	{180, 15, 150_000},
}

const (
	// TopShare is the top layer's part of a two-layer point's budget.
	TopShare = 0.75
	// minSimulcastShort: a layer whose short side is below this is not split
	// again (the 180p point is one layer).
	minSimulcastShort = 360
	// MinDim is the smallest coded size the server accepts.
	MinDim = 16
)

// Config is what the policy needs of ServerConfig.camera; 0 means "not
// announced" (the defaults below apply).
type Config struct {
	MaxWidth, MaxHeight, MaxFps, MaxBitrate, MaxFrameBytes int
}

// DefaultConfig is used for fields the server does not announce.
var DefaultConfig = Config{MaxWidth: 1280, MaxHeight: 720, MaxFps: 30, MaxBitrate: 2_000_000}

func orDefault(v, d int) int {
	if v > 0 {
		return v
	}
	return d
}

// LayerPlan is one layer a camera encodes: its coded size and bitrate
// ceiling (as declared in CameraStart.layers).
type LayerPlan struct{ Width, Height, Bitrate int }

// Step is one step of a ladder made for a capture: what a CameraStart
// declares. Layers are largest first; Layers[0] is Width x Height.
type Step struct {
	Width, Height, Fps int
	Layers             []LayerPlan
}

func even(v float64) int {
	return max(MinDim, int(math.Floor(v/2))*2)
}

// Dims is the coded size for a capture of srcW x srcH at a short side of
// short: the capture's shape, never upscaled, its long side within maxLong
// and its short side within maxShort (the server's max_width x max_height
// in either orientation), even (cameraPlan.ts cameraDims).
func Dims(srcW, srcH, short, maxLong, maxShort int) (int, int) {
	w0, h0 := float64(orDefault(srcW, 1280)), float64(orDefault(srcH, 720))
	s0, l0 := math.Min(w0, h0), math.Max(w0, h0)
	k := math.Min(1, float64(short)/s0)
	if maxShort > 0 {
		k = math.Min(k, float64(maxShort)/s0)
	}
	if maxLong > 0 {
		k = math.Min(k, float64(maxLong)/l0)
	}
	return even(w0 * k), even(h0 * k)
}

// smallLayer is a step's second layer: half the size, when the top is large
// enough and that is strictly smaller.
func smallLayer(w, h int) (int, int, bool) {
	if min(w, h) < minSimulcastShort {
		return 0, 0, false
	}
	sw, sh := even(float64(w)/2), even(float64(h)/2)
	return sw, sh, sw < w && sh < h
}

// Ladder is the send ladder for a capture of srcW x srcH under a preset and
// the server's limits, best first (cameraPlan.ts cameraLadder). Never
// empty.
func Ladder(srcW, srcH int, q Quality, cfg Config) []Step {
	capq, ok := SendPresets[q]
	if !ok {
		capq = SendPresets[QualityAuto]
	}
	maxLong := orDefault(cfg.MaxWidth, DefaultConfig.MaxWidth)
	maxShort := orDefault(cfg.MaxHeight, DefaultConfig.MaxHeight)
	serverFps := orDefault(cfg.MaxFps, DefaultConfig.MaxFps)
	serverRate := orDefault(cfg.MaxBitrate, DefaultConfig.MaxBitrate)
	var within []Point
	for _, p := range Points {
		if p.Short <= capq.MaxShort && p.Fps <= capq.MaxFps {
			within = append(within, p)
		}
	}
	if len(within) == 0 {
		within = Points[len(Points)-1:]
	}
	var out []Step
	for _, p := range within {
		w, h := Dims(srcW, srcH, p.Short, maxLong, maxShort)
		fps := max(1, min(p.Fps, serverFps))
		budget := max(50_000, min(p.Bitrate, capq.MaxBitrate, serverRate))
		dup := false
		for _, o := range out {
			if o.Width == w && o.Height == h && o.Fps == fps {
				dup = true
				break
			}
		}
		if dup {
			continue
		}
		st := Step{Width: w, Height: h, Fps: fps}
		if sw, sh, ok := smallLayer(w, h); ok {
			top := int(math.Round(float64(budget) * TopShare))
			st.Layers = []LayerPlan{{w, h, top}, {sw, sh, budget - top}}
		} else {
			st.Layers = []LayerPlan{{w, h, budget}}
		}
		out = append(out, st)
	}
	return out
}

// Capture is what to ask the camera device for.
type Capture struct{ Width, Height, Fps int }

// CaptureConstraints is what to open the camera at under a preset: the
// preset's box (16:9, landscape) within the server's, never below 360p
// (cameraPlan.ts captureConstraints).
func CaptureConstraints(q Quality, cfg Config) Capture {
	capq, ok := SendPresets[q]
	if !ok {
		capq = SendPresets[QualityAuto]
	}
	maxShort := min(capq.MaxShort, orDefault(cfg.MaxHeight, DefaultConfig.MaxHeight))
	short := max(360, maxShort)
	long := min(int(math.Round(float64(short)*16/9)), orDefault(cfg.MaxWidth, DefaultConfig.MaxWidth))
	fps := min(capq.MaxFps, orDefault(cfg.MaxFps, DefaultConfig.MaxFps))
	return Capture{Width: long, Height: short, Fps: fps}
}

// --- watching ----------------------------------------------------------------

// ShortSideSteps are the short sides Auto asks for (cameraPlan.ts
// SHORT_SIDE_STEPS).
var ShortSideSteps = []int{180, 360, 540, 720}

const (
	// SmallTileShort: Auto asks for 180p only for a picture this small
	// (device pixels) or smaller.
	SmallTileShort = 120
	// UnmeasuredShortSide is what a tile that has not reported its size asks
	// for (web/src/state/camera.ts UNMEASURED_SHORT_SIDE).
	UnmeasuredShortSide = 360
)

// AutoShortSide is Auto's max_short_side for a camera of camW x camH drawn
// to fit (contain) a tile of tileW x tileH pixels at scale dpr: the
// picture's short side in device pixels, 180 up to SmallTileShort, else
// rounded up to the next of 360, 540, 720 (10% over a step still counts as
// that step), 0 (no limit) above; 0 for an unknown or empty tile
// (cameraPlan.ts autoShortSide).
func AutoShortSide(tileW, tileH, dpr float64, camW, camH int) int {
	if !(tileW > 0 && tileH > 0) {
		return 0
	}
	aspect := 16.0 / 9
	if camW > 0 && camH > 0 {
		aspect = float64(camW) / float64(camH)
	}
	k := math.Min(tileW/aspect, tileH)
	if !(dpr > 0) {
		dpr = 1
	}
	shown := math.Min(k*aspect, k) * dpr
	if shown <= SmallTileShort {
		return 180
	}
	for _, s := range ShortSideSteps {
		if s > 180 && shown <= float64(s)*1.1 {
			return s
		}
	}
	return 0
}

// TileCap is the cap for one tile under a viewer preset (cameraPlan.ts
// viewCap, with wantedCameras' rule for an unmeasured tile): tileW x tileH
// in device pixels, 0 x 0 when not measured yet.
func TileCap(q Quality, tileW, tileH int, camW, camH int) ViewCap {
	short := UnmeasuredShortSide
	if tileW > 0 && tileH > 0 {
		short = AutoShortSide(float64(tileW), float64(tileH), 1, camW, camH)
	}
	return ViewCapFor(q, short)
}

// ViewCapFor is the cap of one subscription: the preset's, with Auto's
// short side from the tile (autoShort; 0 = no limit).
func ViewCapFor(q Quality, autoShort int) ViewCap {
	p, ok := ViewPresets[q]
	if !ok {
		q, p = QualityAuto, ViewPresets[QualityAuto]
	}
	if q == QualityAuto {
		p.MaxShortSide = uint32(max(0, autoShort))
	}
	return p
}
