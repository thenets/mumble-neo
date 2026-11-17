package video

import "time"

// Viewer caps and the camera ladder (docs/protocol.md section 12,
// "Per-viewer adaptation" and "Viewer caps").
//
// The adaptation walks a ladder of rungs (layer, highest temporal layer).
// A viewer's Cap removes the top of it: layers larger than the cap allows
// (capLayer is the largest one that passes) and, on each layer, temporal
// layers above ceilT. A cap that no layer passes leaves the smallest one;
// one that no temporal layer of a layer passes leaves its lowest. The
// adaptation never steps above the cap, and a cap lowered while watching
// takes the viewer down at once (temporal layers) or at the allowed layer's
// next keyframe.
//
// Cameras also order the ladder by frame rate: on a layer with a smaller
// one below it, the adaptation drops temporal layers only while the frame
// rate stays at least CameraMinFPS, then switches to the smaller layer at
// its full rate; below CameraMinFPS it goes only on the smallest layer it
// can reach. (A talking head at 7.5 fps looks worse than one at half the
// size and 30 fps: the "maintain frame rate" choice WebRTC makes for camera
// content, where screen content keeps its resolution.) Screen shares keep
// the plain ladder: every temporal layer of a layer, then the next layer.

// CameraMinFPS is the lowest frame rate the camera ladder accepts on a
// layer before it switches to a smaller one.
const CameraMinFPS = 15

// fps is the frame rate of layer l forwarding temporal layers 0..t (0 when
// the share did not declare its frame rate).
func (s *share) fps(l, t int) float64 {
	if l == s.tcIndex {
		return TranscodeFPS
	}
	if s.fpsDecl <= 0 {
		return 0
	}
	top := topTemporal(&s.layers[l])
	t = min(max(t, 0), top)
	return float64(s.fpsDecl) / float64(int(1)<<uint(top-t))
}

// applyCap computes capLayer and ceilT from c. Callers hold f.mu (or own
// the forwarder).
func (f *forwarder) applyCap(c Cap) {
	f.cap = c
	layers := f.sh.layers
	f.capLayer = len(layers) - 1
	for i := range layers {
		l := &layers[i]
		if c.MaxShortSide > 0 && min(l.Config.Width, l.Config.Height) > c.MaxShortSide {
			continue
		}
		if c.MaxBitrate > 0 && need(l, 0) > float64(c.MaxBitrate) {
			continue
		}
		f.capLayer = i
		break
	}
	f.ceilT = make([]int, len(layers))
	for i := range layers {
		t := topTemporal(&layers[i])
		for t > 0 && c.MaxFPS > 0 && f.sh.fps(i, t) > float64(c.MaxFPS) {
			t--
		}
		for t > 0 && c.MaxBitrate > 0 && need(&layers[i], t) > float64(c.MaxBitrate) {
			t--
		}
		f.ceilT[i] = t
	}
}

// topT is the highest temporal layer of layer l the viewer may get: the
// layer's own top, under its cap.
func (f *forwarder) topT(l int) int {
	return min(topTemporal(&f.sh.layers[l]), f.ceilT[l])
}

// clampT bounds t to the temporal layers of layer l the viewer may get.
func (f *forwarder) clampT(l, t int) int {
	return min(max(t, 0), f.topT(l))
}

// below reports whether the ladder has a layer under l the forwarder may
// switch to now (the transcoded one only when it was not refused lately).
func (f *forwarder) below(l int, now time.Time) bool {
	return l+1 < len(f.sh.layers) && (l+1 != f.sh.tcIndex || !now.Before(f.tcRetry))
}

// floorT is the lowest temporal layer of layer l the ladder goes to before
// switching to a smaller layer: 0 for screen shares and on the smallest
// layer reachable, else (cameras) the lowest one still at CameraMinFPS.
func (f *forwarder) floorT(l int, now time.Time) int {
	if f.sh.kind != KindCamera || !f.below(l, now) {
		return 0
	}
	top := f.topT(l)
	for t := 0; t < top; t++ {
		if f.sh.fps(l, t) >= CameraMinFPS {
			return t
		}
	}
	return top
}

// setCap applies a new cap to a subscribed viewer (Publish): a target above
// it comes down (to the layer it is on, when that one is allowed; else to
// the largest allowed layer, at its next keyframe), temporal layers above
// it stop at once.
func (f *forwarder) setCap(c Cap) {
	f.mu.Lock()
	if f.stopped || c == f.cap {
		f.mu.Unlock()
		return
	}
	f.applyCap(c)
	var a act
	if f.target < f.capLayer {
		if f.layer >= f.capLayer {
			f.target, f.targetT = f.layer, f.maxT
		} else {
			f.target = f.capLayer
			f.targetT = f.clampT(f.target, fitTemporal(&f.sh.layers[f.target], f.est.est, 1, false))
			a.keyframes = f.keyBit(f.target)
		}
	}
	if f.layer >= 0 && f.maxT > f.topT(f.layer) {
		f.maxT = f.topT(f.layer)
		f.purgeAbove()
	}
	f.targetT = f.clampT(f.target, f.targetT)
	if f.target == f.layer {
		f.targetT = min(f.targetT, f.maxT)
	}
	f.syncPend()
	f.holdTC(&a)
	f.unlock()
	f.sh.apply(f, a)
}
