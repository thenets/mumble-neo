package video

import (
	"time"
)

// Per-viewer adaptation (docs/protocol.md section 9, "Per-viewer
// adaptation"). Each forwarder keeps:
//
//   - a bandwidth estimate: bytes written to the viewer's stream divided by
//     the time those writes took, counted only for writes made while more
//     frames were waiting (backlogged) or large enough to measure the path
//     on their own (a keyframe), in samples of at least Tuning.SampleBytes,
//     smoothed (half old, half new). A write to a QUIC stream returns once
//     the data is handed to the connection, which is paced by flow and
//     congestion control, so this is the rate the viewer takes bytes.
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
// queue delay above Tuning.UpQueueDelay, when the estimate (if there is one)
// is at least Tuning.UpHeadroom times the next rung's need; the first down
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
	// SampleBytes: the least bytes in one bandwidth sample; a single write
	// this large is a sample even when nothing else waits.
	SampleBytes int
	// TranscodeLinger: a transcoder without viewers stops after this (30 s).
	TranscodeLinger time.Duration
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
		TranscodeLinger:       30 * time.Second,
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
	// transcoder may use.
	transcodeShare = 0.8
)

// minSampleTime bounds a sample's duration from below: a write that took
// no measurable time measures a very fast path, not an infinite one.
const minSampleTime = 100 * time.Microsecond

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
type estimator struct {
	est      float64
	accBytes int
	accTime  time.Duration
	samples  int
}

// add records one write of n bytes that took d; backlogged means more
// frames were waiting when it started.
func (e *estimator) add(n int, d time.Duration, backlogged bool, sampleBytes int) {
	if !backlogged && n < sampleBytes {
		// Idle and small: the write measured scheduling, not the path.
		e.accBytes, e.accTime = 0, 0
		return
	}
	e.accBytes += n
	e.accTime += d
	if e.accBytes < sampleBytes {
		return
	}
	rate := float64(e.accBytes) * 8 / max(e.accTime, minSampleTime).Seconds()
	rate = min(rate, maxEstimate)
	if e.samples == 0 {
		e.est = rate
	} else {
		e.est = (e.est + rate) / 2
	}
	e.samples++
	e.accBytes, e.accTime = 0, 0
}
