package video

import (
	"time"
)

// Per-viewer adaptation (docs/protocol.md section 9, "Per-viewer
// adaptation"). Each forwarder keeps:
//
//   - a bandwidth estimate: bytes written to the viewer's stream divided by
//     the time those writes took, counted only for writes inside a run of
//     back-to-back writes once it has gone Tuning.SampleSkip (two least
//     round trips when longer), in samples of at least Tuning.SampleBytes,
//     smoothed (half old, half new). Only then is QUIC's congestion window
//     full and a write paced by the viewer's acknowledgements, so this is
//     the rate the viewer takes bytes (see estimator). It is measured only
//     when the link is full; one not measured for Tuning.EstimateMaxAge no
//     longer holds an up step back.
//   - the queue delay: how long the oldest frame not yet written (or being
//     written) has waited.
//
// Steps go down a ladder of (layer, highest temporal layer) rungs: first
// the temporal layers of the current layer, top to 0, then the next smaller
// layer (at its next keyframe), down to the transcoded layer when there is
// one. Down steps happen when the queue delay passes Tuning.DownDelay (at
// most every Tuning.DownHold, and not while a switch to a smaller layer
// waits for its keyframe) and on every queue overflow or failed write.
// Up steps happen after Tuning.UpStable without a down step, a switch or a
// queue delay above Tuning.UpQueueDelay, when the estimate (if there is a
// fresh one) is at least Tuning.UpHeadroom times the next rung's need; the first down
// step within Tuning.UpRetryWindow of an up step doubles that wait (at most
// Tuning.UpMaxWait), and an up step that held for Tuning.UpRetryWindow, or
// Tuning.UpMaxWait without a down step, resets it.

// Tuning are the adaptation thresholds. DefaultTuning holds the values the
// spec describes; tests shorten them through Options.Tuning.
type Tuning struct {
	// DownDelay: a queue delay above this steps down (~400 ms).
	DownDelay time.Duration
	// DownHold: the least time between two delay-triggered down steps,
	// so the backlog of the step before can drain.
	DownHold time.Duration
	// UpStable: the calm period before an up step (~5 s).
	UpStable time.Duration
	// UpQueueDelay: a queue delay above this is not "a short queue" and
	// restarts the calm period.
	UpQueueDelay time.Duration
	// UpHeadroom: the estimate must be this many times the next rung's
	// need (1.3).
	UpHeadroom float64
	// UpRetryWindow: the first down step this soon after an up step doubles the
	// wait before the next up step (10 s), up to UpMaxWait (60 s).
	UpRetryWindow, UpMaxWait time.Duration
	// PausedAfter: a client layer without frames for this long while
	// another sends is paused (3 s).
	PausedAfter time.Duration
	// SampleBytes: the least bytes in one bandwidth sample.
	SampleBytes int
	// SampleSkip: how long a run of back-to-back writes goes before its
	// writes count in the estimate (at least two round trips); see
	// estimator.
	SampleSkip time.Duration
	// EstimateMaxAge: an estimate older than this no longer holds an up
	// step back (10 s): a link that got faster is found by probing.
	EstimateMaxAge time.Duration
	// TranscodeLinger: a transcoder without viewers stops after this (30 s).
	TranscodeLinger time.Duration
	// UpLinkGap: the least time between two up steps of the forwarders of
	// one viewer (its link, link.go): 1 s.
	UpLinkGap time.Duration
	// TranscodeRestartEvery: the least time between two transcoder starts
	// for a new bitrate (10 s); also how long a viewer refused a
	// transcoder (the global cap) waits before asking again.
	TranscodeRestartEvery time.Duration
}

// DefaultTuning returns the production thresholds.
func DefaultTuning() Tuning {
	return Tuning{
		DownDelay:             400 * time.Millisecond,
		DownHold:              time.Second,
		UpStable:              5 * time.Second,
		UpQueueDelay:          150 * time.Millisecond,
		UpHeadroom:            1.3,
		UpRetryWindow:         10 * time.Second,
		UpMaxWait:             60 * time.Second,
		PausedAfter:           3 * time.Second,
		SampleBytes:           16 << 10,
		SampleSkip:            100 * time.Millisecond,
		EstimateMaxAge:        10 * time.Second,
		TranscodeLinger:       30 * time.Second,
		UpLinkGap:             time.Second,
		TranscodeRestartEvery: 10 * time.Second,
	}
}

// Transcoded layer parameters (docs/protocol.md section 9, "Transcoded
// layer").
const (
	// TranscodeFPS is the transcoded layer's frame rate.
	TranscodeFPS = 10
	// TranscodeMinBitrate and TranscodeMaxBitrate clamp its bitrate.
	TranscodeMinBitrate = 100_000
	TranscodeMaxBitrate = 400_000
	// transcodeShare is the part of the slowest viewer's estimate the
	// transcoder may use: the rest is room for its keyframes (every 2 s,
	// on a half-second rate buffer), QUIC's own bytes, which the estimate
	// does not count, and the estimate's error (a 400 kbit/s link read
	// 360-490 kbit/s in e2e-screenshare-net). At 0.8 a 400 kbit/s viewer's
	// transcoder ran at 390 kbit/s: tail drops and freezes of 1.1-1.4 s
	//.
	transcodeShare = 0.7
	// transcodeOver: a running transcoder whose bitrate is more than this
	// many times what its slowest viewer's estimate allows (so above 7/8 of
	// that estimate) is restarted lower; a change of more than half either
	// way restarts it too. Not less: a restart costs a keyframe, and the
	// estimate moves by 20% between samples.
	transcodeOver = 1.25
)

// minSampleTime bounds a sample's duration from below: a write that took
// no measurable time measures a very fast path, not an infinite one.
const minSampleTime = 100 * time.Microsecond

// instantBytes: a write of at least this much (two packets) that takes
// under minSampleTime found the congestion window with room. (QUIC returns
// at once from a write of up to about a packet even when the window is
// full: it keeps that much aside for the next packet.)
const instantBytes = 2400

// risingSample: a sample more than this many times the estimate is rising,
// and does not make the estimate fresh (estimator). The samples of a link
// measured at its limit vary by about 20%.
const risingSample = 1.3

// maxEstimate caps the estimate (bits/s).
const maxEstimate = 1e10

// temporalShare is the part of a layer's bitrate its temporal layers 0..t
// carry, by temporal layer count (a typical VP9 L1T2 / L1T3 allocation).
var temporalShare = [4][]float64{
	1: {1},
	2: {0.6, 1},
	3: {0.5, 0.7, 1},
}

// topTemporal is the highest temporal layer id of a layer.
func topTemporal(l *Layer) int {
	return min(max(l.Config.TemporalLayers, 1), 3) - 1
}

// need is the bitrate of layer l forwarding temporal layers 0..t.
func need(l *Layer, t int) float64 {
	n := topTemporal(l) + 1
	t = min(max(t, 0), n-1)
	return float64(l.Bitrate) * temporalShare[n][t]
}

// fitTemporal is the highest temporal layer of l whose need, times
// headroom, fits est; -1 when not even layer 0 fits. An unknown estimate
// (0) fits only temporal layer 0 when cautious, everything otherwise.
func fitTemporal(l *Layer, est, headroom float64, cautious bool) int {
	if est <= 0 {
		if cautious {
			return 0
		}
		return topTemporal(l)
	}
	for t := topTemporal(l); t >= 0; t-- {
		if need(l, t)*headroom <= est {
			return t
		}
	}
	return -1
}

// estimator turns timed writes into a bandwidth estimate (bits/s).
//
// A write to a QUIC stream returns once its data is in packets, and the
// connection sends packets at once while its congestion window has room:
// a write that fits the window takes no time whatever the link's rate, and
// so does the start of a backlog (the bottleneck's queue absorbs it). Only
// once the window is full do writes go at the pace the viewer's
// acknowledgements come back, which is the link's rate. So the estimator
// counts a write only inside a run of back-to-back writes (each frame
// waiting when the write before it ended), and only once that run has been
// going for skip (Tuning.SampleSkip, or two of the path's least round
// trips when longer): the time to fill the window and for the first
// acknowledgements to return.
// (Counting every write of a backlog, or any write of SampleBytes, the
// estimate of a 2 Mbit/s viewer read 7-31 Mbit/s,.) A viewer whose
// link has room never fills its window, so its estimate is not refreshed;
// at gets old, and up() then probes instead of trusting it. Nor does a
// sample well above the estimate refresh it: the link carries more than was
// known, and is not measured at its limit yet (QUIC's window still growing
// after a slow spell: a viewer back on a 20 Mbit/s link read 2, then 4.4
// Mbit/s, which held its next up step back 10 s).
type estimator struct {
	est      float64
	at       time.Time // of the last sample that was not rising (zero: none)
	accBytes int
	accTime  time.Duration
	samples  int
	// The run of back-to-back writes under way: since when (zero: none),
	// and whether its writes count yet.
	runStart time.Time
	counting bool
}

// breakRun ends the run of back-to-back writes: the link may have drained
// meanwhile (the queue went empty), or other writes shared it (an up
// switch's keyframe), or a write failed.
func (e *estimator) breakRun() {
	e.runStart, e.counting = time.Time{}, false
}

// write records a write of n bytes from start to end, the next of the run
// under way (a new one when there is none); skip is how long a run goes
// before its writes count.
func (e *estimator) write(n int, start, end time.Time, skip time.Duration, sampleBytes int) {
	if e.runStart.IsZero() {
		e.runStart, e.counting = start, false
	}
	if !e.counting {
		// From the end of the first write that ends skip into the run on,
		// the window is full: what is written is what the link carried.
		e.counting = end.Sub(e.runStart) >= skip
		return
	}
	if n >= instantBytes && end.Sub(start) < minSampleTime {
		// Several packets taken at once: the window has room after all
		// (a fast link drained it; the run's start was slow for another
		// reason). Counted, such writes read a 20 Mbit/s link at 356
		// Mbit/s. The run starts over.
		e.runStart, e.counting = end, false
		return
	}
	e.accBytes += n
	e.accTime += end.Sub(start)
	if e.accBytes < sampleBytes {
		return
	}
	rate := float64(e.accBytes) * 8 / max(e.accTime, minSampleTime).Seconds()
	rate = min(rate, maxEstimate)
	rising := e.samples > 0 && rate > risingSample*e.est
	if e.samples == 0 {
		e.est = rate
	} else {
		e.est = (e.est + rate) / 2
	}
	e.samples++
	if !rising {
		e.at = end
	}
	e.accBytes, e.accTime = 0, 0
}

// fresh reports whether the estimate was measured (by a sample that was not
// rising) within maxAge of now.
func (e *estimator) fresh(now time.Time, maxAge time.Duration) bool {
	return e.samples > 0 && now.Sub(e.at) < maxAge
}
