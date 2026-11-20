package camera

import "math"

// The camera's uplink controller: a port of web/src/video/cameraRate.ts
// (CameraRateController), same numbers, same order of steps:
//
//   down: the top layer's bitrate (x0.7 a congested second; x0.5 severe) to
//     its floor; a second more at the floor, then the next step of the
//     ladder (30 -> 24 fps in place: same size; a smaller size: Scale, a new
//     CameraStart). At the last step: pause the top layer (simulcast), then
//     the small layer's bitrate. Severe congestion (a second of video stuck
//     in the streams, two samples running) pauses the top layer at once.
//   up: three clean samples, then the small layer's bitrate, a paused top
//     layer after its probe wait (8 s, doubling up to 60 s when it has to
//     pause again within 10 s), the top layer's bitrate back to its
//     ceiling, and, once at the ceiling and clean for the up wait, the step
//     above. An up step that comes down within 10 s doubles the up wait (8,
//     16, 32, 60 s); one that holds 10 s brings it back to 8 s.

const (
	// EncodeHeadroom: the encoders aim at this part of the declared layer
	// bitrates (encoder.ts ENCODE_HEADROOM).
	EncodeHeadroom = 0.85
	// PauseProbeMs / PauseProbeMaxMs: a paused top layer is tried again
	// after this long on a clean link (doubling).
	PauseProbeMs    = 8000
	PauseProbeMaxMs = 60_000
	// SevereFillS: seconds of video stuck in the streams, two samples
	// running, that pause the top layer at once.
	SevereFillS = 1
	// UpWaitMs / UpWaitMaxMs / UpHoldMs: cameraRate.ts CAMERA_UP_*.
	UpWaitMs    = 8000
	UpWaitMaxMs = 60_000
	UpHoldMs    = 10_000

	floorPart     = 0.55
	lastFloorPart = 0.3
)

// LinkSample is what the controller looks at once a second (encoder.ts
// LinkSample). RttMs and Loss are 0 when unknown.
type LinkSample struct {
	// BudgetDrops: frames dropped because the stream budget was used up.
	BudgetDrops int
	// Fill: seconds of video queued in the streams at the target bitrate.
	Fill float64
	// Growth: how much Fill grew since the last sample.
	Growth float64
	// RttMs: QUIC RTT from the last Pong; Loss: datagram loss 0..1.
	RttMs, Loss float64
}

// RateState is the controller's state, carried from one sender to the next
// over a new CameraStart (encoder.ts RateState, camera fields).
type RateState struct {
	// Bitrate: the top layer's target. Small: the small layer's (0: one
	// layer). Paused: the top layer is paused.
	Bitrate, Small int
	Paused         bool
	// Fps: the frame rate to encode at. Scale: the ladder step.
	Fps, Scale int
	// UpWaitMs: how long the next step up waits (0: not set yet).
	UpWaitMs float64
	// UpAt: when the last up step was taken (HasUpAt); StepAt: the last
	// step (HasStepAt).
	UpAt, StepAt       float64
	HasUpAt, HasStepAt bool
}

// Change is what a sample asks of the sender.
type Change int

const (
	// NoChange: nothing to do.
	NoChange Change = iota
	// ChangeRate: bitrates, the frame rate or the pause changed: reconfigure.
	ChangeRate
	// ChangeScale: another size: a new CameraStart at State().Scale.
	ChangeScale
)

// RateController is cameraRate.ts CameraRateController.
type RateController struct {
	State     RateState
	ladder    []Step
	cur       int
	topMax    int
	smallMax  int
	congested int
	atFloor   int
	severeRun int
	clean     int
	baseRtt   float64
	pausedAt  float64
	resumedAt float64
	probeMs   float64
}

// NewRateController runs step index of ladder, starting from initial (the
// state the previous sender left; nil for none).
func NewRateController(ladder []Step, index int, initial *RateState) *RateController {
	if len(ladder) == 0 {
		ladder = []Step{{Width: 640, Height: 360, Fps: 30, Layers: []LayerPlan{{640, 360, 500_000}}}}
	}
	rc := &RateController{
		ladder:    ladder,
		cur:       max(0, min(len(ladder)-1, index)),
		baseRtt:   math.Inf(1),
		pausedAt:  math.Inf(-1),
		resumedAt: math.Inf(-1),
		probeMs:   PauseProbeMs,
	}
	rc.ceilings()
	var st RateState
	if initial != nil {
		st = *initial
	} else {
		st = RateState{Bitrate: rc.topMax}
	}
	st.Scale = rc.cur
	st.Fps = rc.step().Fps
	if st.Bitrate > 0 {
		st.Bitrate = min(rc.topMax, st.Bitrate)
	} else {
		st.Bitrate = rc.topMax
	}
	if rc.smallMax > 0 {
		if st.Small > 0 {
			st.Small = min(rc.smallMax, st.Small)
		} else {
			st.Small = rc.smallMax
		}
		st.Paused = false
	} else {
		st.Small, st.Paused = 0, false
	}
	if st.UpWaitMs == 0 {
		st.UpWaitMs = UpWaitMs
	}
	rc.State = st
	return rc
}

func (rc *RateController) step() Step { return rc.ladder[rc.cur] }

// Simulcast: the step has two layers.
func (rc *RateController) Simulcast() bool { return rc.smallMax > 0 }

// Index is the step the controller runs now (it may have moved in place).
func (rc *RateController) Index() int { return rc.cur }

func (rc *RateController) ceilings() {
	l := rc.step().Layers
	top := 500_000
	if len(l) > 0 {
		top = l[0].Bitrate
	}
	rc.topMax = round(float64(top) * EncodeHeadroom)
	rc.smallMax = 0
	if len(l) > 1 {
		rc.smallMax = round(float64(l[1].Bitrate) * EncodeHeadroom)
	}
}

func (rc *RateController) last() bool { return rc.cur >= len(rc.ladder)-1 }

func (rc *RateController) floorOf(maxv int, least float64) int {
	part := floorPart
	if rc.last() {
		part = lastFloorPart
	}
	return int(math.Min(float64(maxv), math.Max(least, float64(maxv)*part)))
}

func (rc *RateController) topFloor() int   { return rc.floorOf(rc.topMax, 80_000) }
func (rc *RateController) smallFloor() int { return rc.floorOf(rc.smallMax, 60_000) }

// Sample takes one LinkSample at now (ms).
func (rc *RateController) Sample(s LinkSample, now float64) Change {
	if s.RttMs > 0 {
		rc.baseRtt = math.Min(rc.baseRtt, s.RttMs)
	}
	rttHigh := s.RttMs > 0 && !math.IsInf(rc.baseRtt, 0) && s.RttMs > 150 && s.RttMs > rc.baseRtt*2+50
	congested := s.BudgetDrops > 0 || s.Fill > 0.2 || s.Growth > 0.05 || s.Loss > 0.05 || rttHigh
	if s.Fill >= SevereFillS {
		rc.severeRun++
	} else {
		rc.severeRun = 0
	}
	if congested {
		return rc.down(now, rc.severeRun >= 2)
	}
	return rc.up(s, now)
}

func (rc *RateController) down(now float64, severe bool) Change {
	st := &rc.State
	rc.clean = 0
	rc.congested++
	if severe && rc.Simulcast() && !st.Paused {
		rc.atFloor = 0
		st.Bitrate = rc.topFloor()
		rc.PauseTop(now)
		return ChangeRate
	}
	factor := 0.7
	if severe {
		factor = 0.5
	}
	if !st.Paused && st.Bitrate > rc.topFloor() {
		st.Bitrate = max(rc.topFloor(), round(float64(st.Bitrate)*factor))
		return ChangeRate
	}
	rc.atFloor++
	if rc.atFloor < 2 {
		return NoChange
	}
	rc.atFloor = 0
	if !rc.last() {
		return rc.toStep(rc.cur+1, now)
	}
	if rc.Simulcast() && !st.Paused {
		rc.PauseTop(now)
		return ChangeRate
	}
	if rc.Simulcast() && st.Small > rc.smallFloor() {
		st.Small = max(rc.smallFloor(), round(float64(st.Small)*factor))
		return ChangeRate
	}
	return NoChange
}

func (rc *RateController) up(s LinkSample, now float64) Change {
	st := &rc.State
	rc.congested = 0
	rc.atFloor = 0
	if s.Fill > 0.05 {
		rc.clean = 0
		return NoChange
	}
	rc.clean++
	if st.HasUpAt && now-st.UpAt >= UpHoldMs {
		st.UpWaitMs = UpWaitMs
	}
	if rc.clean < 3 {
		return NoChange
	}
	if rc.Simulcast() {
		if st.Small < rc.smallMax {
			st.Small = min(rc.smallMax, round(float64(st.Small)*1.15))
			return ChangeRate
		}
		if st.Paused {
			if now-rc.pausedAt < rc.probeMs {
				return NoChange
			}
			st.Paused = false
			st.Bitrate = rc.topFloor()
			rc.resumedAt = now
			rc.clean = 0
			return ChangeRate
		}
	}
	if st.Bitrate < rc.topMax {
		st.Bitrate = min(rc.topMax, round(float64(st.Bitrate)*1.15))
		return ChangeRate
	}
	wait := st.UpWaitMs
	stepAt := math.Inf(-1)
	if st.HasStepAt {
		stepAt = st.StepAt
	}
	if rc.cur > 0 && float64(rc.clean-3)*1000 >= wait && now-stepAt >= wait {
		return rc.toStep(rc.cur-1, now)
	}
	return NoChange
}

func sameSize(a, b Step) bool { return a.Width == b.Width && a.Height == b.Height }

func (rc *RateController) toStep(i int, now float64) Change {
	st := &rc.State
	up := i < rc.cur
	next := rc.ladder[i]
	wait := st.UpWaitMs
	if up {
		st.UpAt, st.HasUpAt = now, true
	} else if st.HasUpAt && now-st.UpAt < UpHoldMs {
		st.UpWaitMs = math.Min(UpWaitMaxMs, wait*2)
		st.HasUpAt = false
	}
	st.StepAt, st.HasStepAt = now, true
	st.Scale = i
	rc.clean = 0
	if sameSize(next, rc.step()) {
		rc.cur = i
		rc.ceilings()
		st.Fps = next.Fps
		st.Bitrate = min(st.Bitrate, rc.topMax)
		if st.Small > 0 {
			st.Small = min(st.Small, rc.smallMax)
		}
		return ChangeRate
	}
	top := 0
	if len(next.Layers) > 0 {
		top = round(float64(next.Layers[0].Bitrate) * EncodeHeadroom)
	}
	small := 0
	if len(next.Layers) > 1 {
		small = round(float64(next.Layers[1].Bitrate) * EncodeHeadroom)
	}
	st.Fps = next.Fps
	if up {
		st.Bitrate = round(float64(top) * 0.7)
	} else {
		st.Bitrate = min(top, max(st.Bitrate, round(float64(top)*0.8)))
	}
	if small > 0 {
		if up {
			st.Small = round(float64(small) * 0.85)
		} else if st.Small > 0 {
			st.Small = min(small, st.Small)
		} else {
			st.Small = small
		}
	} else {
		st.Small = 0
	}
	st.Paused = false
	return ChangeScale
}

// PauseTop pauses the top layer (simulcast only); false when it was not
// paused now.
func (rc *RateController) PauseTop(now float64) bool {
	st := &rc.State
	if !rc.Simulcast() || st.Paused {
		return false
	}
	st.Paused = true
	if now-rc.resumedAt < 10_000 {
		rc.probeMs = math.Min(PauseProbeMaxMs, rc.probeMs*2)
	} else {
		rc.probeMs = PauseProbeMs
	}
	rc.pausedAt = now
	return true
}

// Cut is a 0x14 reset of our own stream: both layers down at once.
func (rc *RateController) Cut() {
	st := &rc.State
	st.Bitrate = max(rc.topFloor(), round(float64(st.Bitrate)*0.6))
	if st.Small > 0 {
		st.Small = max(rc.smallFloor(), round(float64(st.Small)*0.8))
	}
	rc.clean = 0
}

// round is JavaScript's Math.round for the non-negative values used here.
func round(v float64) int { return int(math.Floor(v + 0.5)) }
