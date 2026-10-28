// Package video is the screen sharing hot path (docs/protocol.md section 9).
// The state actor describes every live share (sharer, layers, share audio
// on/off, subscribers) in an Input after each inbox drain and publishes it
// (Relay.Publish); the session layer hands every 0x04 stream to
// Relay.ServeUp and every share audio body to Relay.RouteShareAudio, which
// load the resulting Snapshot atomically and never take a lock shared with
// the actor.
//
// A share has up to two client layers (simulcast), each with up to three
// VP9 temporal layers, and optionally a transcoded layer the relay encodes
// itself through a Transcoder (an ffmpeg child process in production).
// Video is relayed one GOP of one layer per stream. ServeUp validates each
// frame (vp9.GOP.Check against the layer's size and the share's temporal
// layer count, size, bandwidth) and pushes it, without blocking, to a
// forwarder per viewer: a byte-bounded queue drained by its own goroutine
// onto the viewer's 0x14 streams.
//
// Each forwarder adapts to its viewer (forward.go, adapt.go): it estimates
// the viewer's bandwidth from how fast its stream takes bytes while frames
// wait, stops forwarding the highest temporal layer when the queue delay
// grows, switches to a smaller layer (at that layer's next keyframe, which
// it asks the sharer for) when it is at the lowest, and steps back up after
// a stable period with headroom. A slow viewer never slows the sharer or
// another viewer, and a queue overflow steps the viewer down instead of
// asking for the same keyframe that just overflowed.
package video

import (
	"errors"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/voice"
	"github.com/mumble-neo/server/internal/vp9"
)

// Sink delivers screen sharing traffic to one viewer. The session layer
// implements it. Share audio goes through the voice.Sink methods (datagram,
// or the 0x13 fallback stream); OpenVideoStream opens a 0x14 stream with
// its kind byte written and may block (the forwarder goroutine calls it).
type Sink interface {
	voice.Sink
	OpenVideoStream() (transport.SendStream, error)
}

// Input is the actor's description of every live share.
type Input struct {
	Version uint64
	// MaxBitrate is -max-video-bandwidth (bits/s of video per share, all
	// client layers together); MaxAudioBitrate -max-share-audio-bandwidth;
	// MaxFrameBytes -max-video-frame-bytes.
	MaxBitrate, MaxAudioBitrate, MaxFrameBytes uint32
	Shares                                     []Share
}

// Share is one live share. The actor never reuses an ID, so Sender and
// Layers are fixed for the life of an ID.
type Share struct {
	ID       uint32
	Sender   model.SessionID
	HasAudio bool
	// Layers are ScreenShareInfo.layers, indexed by the layer byte: the
	// client's layers, largest first (at least one), then the transcoded
	// one when the server has one. Each client layer's Config carries the
	// share's temporal layer count; the transcoded layer has 1.
	Layers []Layer
	// Viewers are the subscribers (all with the screen-share-v2
	// capability, never the sharer).
	Viewers []Viewer
}

// Layer is one encoding of a share.
type Layer struct {
	Config vp9.Config
	// Bitrate is the layer's target, bits/s (all temporal layers).
	Bitrate int
	// Transcoded: the relay encodes this layer itself (always the last).
	Transcoded bool
}

// Viewer is one subscriber.
type Viewer struct {
	Session model.SessionID
	Sink    Sink
}

// Hooks are how the relay reaches the actor. Both must not block (the
// session layer uses Actor.TrySubmit).
type Hooks struct {
	// Keyframe asks for a KeyframeRequest for a client layer of the share
	// (the actor coalesces them to 1/s per share and layer).
	Keyframe func(share uint32, layer int)
	// StruckOut reports that a share had StrikeLimit invalid GOPs within
	// StrikeWindow; the actor ends it.
	StruckOut func(share uint32)
}

// Strike rule: StrikeLimit invalid GOPs within StrikeWindow end a share.
const (
	StrikeLimit  = 3
	StrikeWindow = 10 * time.Second
)

// DefaultQueueWindow sizes each viewer's queue: this much video at
// MaxBitrate (and never less than one MaxFrameBytes frame).
const DefaultQueueWindow = 2 * time.Second

// BucketWindow is the video bandwidth bucket's burst: one second (longer
// when one -max-video-frame-bytes frame is more than a second's worth).
const BucketWindow = time.Second

// Timeouts on the streams.
const (
	// headerTimeout bounds the wait for a 0x04 header after the kind byte.
	headerTimeout = 10 * time.Second
	// writeTimeout bounds one write to a viewer's 0x14 stream; a viewer
	// that cannot take a frame in this long is treated as congested.
	writeTimeout = 10 * time.Second
	// askInterval is how often the relay forwards keyframe wishes of one
	// share and layer to the actor (which coalesces further, to 1/s).
	askInterval = 200 * time.Millisecond
)

// Errors returned by RouteShareAudio. None is fatal.
var (
	// ErrNoShare: the sender has no live share.
	ErrNoShare = errors.New("video: sender has no live share")
	// ErrAudioOff: the share's audio is off (ScreenShareUpdate).
	ErrAudioOff = errors.New("video: share audio is off")
	// ErrBadBody: not the size of an end-to-end encrypted frame
	// (voice.BodyOK); the audio inside is not readable to the server.
	ErrBadBody = errors.New("video: share audio body is not an encrypted frame")
	// ErrBandwidth: over -max-share-audio-bandwidth.
	ErrBandwidth = errors.New("video: share audio bandwidth exceeded")
)

// Options configures a Relay.
type Options struct {
	// QueueWindow overrides DefaultQueueWindow.
	QueueWindow time.Duration
	// QueueBytes, when set, is every viewer's queue bound in bytes (tests).
	QueueBytes int
	// Tuning overrides DefaultTuning (tests).
	Tuning *Tuning
	// Transcode starts the transcoder of a share's transcoded layer. nil:
	// the server has no transcoded layer (the actor then lists none, see
	// Relay.Transcoding).
	Transcode TranscoderFactory
	// MaxTranscoders caps the transcoders running at once in the whole
	// relay (-video-transcode-max); 0 means DefaultMaxTranscoders.
	MaxTranscoders int
	Logger         *slog.Logger
}

// DefaultMaxTranscoders is the -video-transcode-max default.
const DefaultMaxTranscoders = 4

// Snapshot is the immutable table the relay publishes.
type Snapshot struct {
	Version  uint64
	byID     map[uint32]*entry
	bySender map[model.SessionID]*entry
	maxFrame int
}

type entry struct {
	Share
	live *share
	fwd  []*forwarder
}

// Shares is the number of live shares in the snapshot.
func (s *Snapshot) Shares() int { return len(s.byID) }

// Relay relays screen shares. ServeUp and RouteShareAudio are safe for
// concurrent use; Publish is called by one goroutine (the actor) at a time.
type Relay struct {
	opts  Options
	tun   Tuning
	snap  atomic.Pointer[Snapshot]
	hooks atomic.Pointer[Hooks]
	log   *slog.Logger

	// transcoders counts the running transcoders (Options.MaxTranscoders).
	transcoders atomic.Int32

	// Owned by the Publish caller.
	live map[uint32]*share
	fwd  map[fwdKey]*forwarder

	stats counters
}

type fwdKey struct {
	share  uint32
	viewer model.SessionID
}

type counters struct {
	frames, forwarded, invalid, overBandwidth, superseded, congested, wrongShare atomic.Uint64
	stepsDown, stepsUp, switches                                                 atomic.Uint64
	transcodeStarts, transcodeInvalid, transcodeFrames                           atomic.Uint64
	audio, audioForwarded, audioDropped, audioSendErrors                         atomic.Uint64
}

// Stats are cumulative relay counters.
type Stats struct {
	// Frames counts frames accepted from sharers; Forwarded frames queued
	// to viewers.
	Frames, Forwarded uint64
	// Invalid counts reset GOPs (bad header, frame or GOP rule);
	// OverBandwidth GOPs reset for max_bitrate; WrongShare streams for a
	// share that is not the sender's live one.
	Invalid, OverBandwidth, WrongShare uint64
	// Superseded and Congested count viewer streams reset with 0x11 / 0x12.
	Superseded, Congested uint64
	// StepsDown and StepsUp count per-viewer adaptation steps (a temporal
	// layer or a layer); Switches the viewer streams that changed layer.
	StepsDown, StepsUp, Switches uint64
	// TranscodeStarts counts transcoder (re)starts, TranscodeFrames the
	// frames they produced that passed validation, TranscodeInvalid those
	// that did not.
	TranscodeStarts, TranscodeFrames, TranscodeInvalid uint64
	// Transcoders is the number running now.
	Transcoders int
	// Audio counts share audio bodies received, AudioForwarded deliveries,
	// AudioDropped bodies refused, AudioSendErrors deliveries a sink refused.
	Audio, AudioForwarded, AudioDropped, AudioSendErrors uint64
}

// NewRelay returns a relay with no shares.
func NewRelay(opts Options) *Relay {
	if opts.QueueWindow <= 0 {
		opts.QueueWindow = DefaultQueueWindow
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.MaxTranscoders <= 0 {
		opts.MaxTranscoders = DefaultMaxTranscoders
	}
	r := &Relay{opts: opts, tun: DefaultTuning(), log: opts.Logger, live: map[uint32]*share{}, fwd: map[fwdKey]*forwarder{}}
	if opts.Tuning != nil {
		r.tun = *opts.Tuning
	}
	r.snap.Store(&Snapshot{byID: map[uint32]*entry{}, bySender: map[model.SessionID]*entry{}})
	r.hooks.Store(&Hooks{})
	return r
}

// Transcoding reports whether the relay has a transcoder factory, i.e.
// whether shares get a transcoded layer.
func (r *Relay) Transcoding() bool { return r.opts.Transcode != nil }

// SetHooks installs the actor callbacks (nil fields are ignored).
func (r *Relay) SetHooks(h Hooks) { r.hooks.Store(&h) }

// Snapshot returns the current table.
func (r *Relay) Snapshot() *Snapshot { return r.snap.Load() }

// Stats returns the cumulative counters.
func (r *Relay) Stats() Stats {
	c := &r.stats
	return Stats{
		Frames: c.frames.Load(), Forwarded: c.forwarded.Load(),
		Invalid: c.invalid.Load(), OverBandwidth: c.overBandwidth.Load(), WrongShare: c.wrongShare.Load(),
		Superseded: c.superseded.Load(), Congested: c.congested.Load(),
		StepsDown: c.stepsDown.Load(), StepsUp: c.stepsUp.Load(), Switches: c.switches.Load(),
		TranscodeStarts: c.transcodeStarts.Load(), TranscodeFrames: c.transcodeFrames.Load(),
		TranscodeInvalid: c.transcodeInvalid.Load(), Transcoders: int(r.transcoders.Load()),
		Audio: c.audio.Load(), AudioForwarded: c.audioForwarded.Load(),
		AudioDropped: c.audioDropped.Load(), AudioSendErrors: c.audioSendErrors.Load(),
	}
}

// Publish replaces the table: shares that are gone end (their sharer's
// 0x04 streams and their viewers' 0x14 streams are reset with 0x13, their
// transcoder stops), viewers that are gone have their forwarder stopped,
// new viewers get one. It never blocks.
func (r *Relay) Publish(in *Input) {
	snap := &Snapshot{
		Version:  in.Version,
		byID:     make(map[uint32]*entry, len(in.Shares)),
		bySender: make(map[model.SessionID]*entry, len(in.Shares)),
		maxFrame: int(in.MaxFrameBytes),
	}
	limit := r.opts.QueueBytes
	if limit <= 0 {
		limit = int(int64(in.MaxBitrate) / 8 * int64(r.opts.QueueWindow) / int64(time.Second))
		limit = max(limit, int(in.MaxFrameBytes))
	}
	keepFwd := map[fwdKey]bool{}
	for _, s := range in.Shares {
		if len(s.Layers) == 0 {
			continue // the actor always lists one
		}
		l := r.live[s.ID]
		if l == nil {
			l = newShare(r, s.ID, s.Sender, s.Layers, in.MaxBitrate, in.MaxAudioBitrate, in.MaxFrameBytes)
			r.live[s.ID] = l
		}
		e := &entry{Share: s, live: l}
		e.Layers = l.layers
		e.Viewers = append([]Viewer(nil), s.Viewers...)
		for _, v := range e.Viewers {
			k := fwdKey{s.ID, v.Session}
			f := r.fwd[k]
			if f == nil {
				f = newForwarder(l, v.Session, v.Sink, limit)
				r.fwd[k] = f
				go f.run()
			}
			keepFwd[k] = true
			e.fwd = append(e.fwd, f)
		}
		snap.byID[s.ID] = e
		snap.bySender[s.Sender] = e
	}
	r.snap.Store(snap)
	for k, f := range r.fwd {
		if !keepFwd[k] {
			delete(r.fwd, k)
			f.stop()
		}
	}
	for id, l := range r.live {
		if snap.byID[id] == nil {
			delete(r.live, id)
			l.close()
		}
	}
}

func (r *Relay) askKeyframe(share uint32, layer int) {
	if h := r.hooks.Load(); h.Keyframe != nil {
		h.Keyframe(share, layer)
	}
}

func (r *Relay) struckOut(share uint32) {
	if h := r.hooks.Load(); h.StruckOut != nil {
		h.StruckOut(share)
	}
}

// Viewers lists the subscribers of a share in the snapshot (ok false when
// the share is not live). For tests and diagnostics.
func (s *Snapshot) Viewers(share uint32) (sender model.SessionID, viewers []model.SessionID, ok bool) {
	e := s.byID[share]
	if e == nil {
		return 0, nil, false
	}
	for _, v := range e.Viewers {
		viewers = append(viewers, v.Session)
	}
	return e.Sender, viewers, true
}

// ViewerState is what a forwarder sends one viewer (Relay.ViewerState).
type ViewerState struct {
	// Layer is the layer of the stream the viewer is fed (-1 before its
	// first keyframe); Target the layer it is switching to (Layer when not
	// switching); MaxTemporal the highest temporal layer forwarded.
	Layer, Target, MaxTemporal int
	// Estimate is the viewer's bandwidth estimate in bits/s (0: none yet).
	Estimate float64
}

// ViewerState reports the adaptation state of viewer on share (false when
// it is not a viewer). For tests and diagnostics.
func (r *Relay) ViewerState(share uint32, viewer model.SessionID) (ViewerState, bool) {
	e := r.snap.Load().byID[share]
	if e == nil {
		return ViewerState{}, false
	}
	for _, f := range e.fwd {
		if f.viewer == viewer {
			return f.state(), true
		}
	}
	return ViewerState{}, false
}
