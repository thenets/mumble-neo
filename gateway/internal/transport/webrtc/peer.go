// Package webrtc bridges a browser's WebRTC session to the gateway.
//
// Audio crosses as RTP with the Opus payload untouched: the gateway reads RTP
// packets from the browser, strips the RTP header, and forwards what is inside
// to Mumble, and does the reverse in the other direction. Nothing is decoded, so
// there is no libopus dependency and no transcoding latency.
//
// The payload is exactly what Chrome's Opus encoder produced and what murmur
// expects to relay, which means the browser's built-in audio pipeline -- echo
// cancellation, noise suppression, jitter buffer, packet loss concealment -- is
// what we get, for free and already correct.
package webrtc

import (
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/mumble-neo/gateway/internal/transport"
)

const (
	// controlChannelLabel carries JSON. It is ordered and reliable because
	// losing or reordering a roster update is worse than the small head-of-line
	// cost.
	controlChannelLabel = "control"

	// opusClockRate is always 48 kHz for Opus regardless of the audio rate the
	// browser captured at.
	opusClockRate = 48000

	// defaultPacketLifeTime bounds how long we buffer packets awaiting their
	// next tick.
	defaultPacketLifeTime = 250 * time.Millisecond
)

var errClosed = errors.New("webrtc: transport closed")

// Config configures one peer connection.
type Config struct {
	// ICEServers are STUN/TURN servers. Empty means host candidates only, which
	// is correct when the gateway runs on the same machine as the browser.
	ICEServers []webrtc.ICEServer

	// UDPPortMin and UDPPortMax restrict the ephemeral port range used for ICE.
	// A narrow range is friendlier to firewalls than "any port". Each peer binds
	// its own port(s) from it, so the range bounds concurrent browsers.
	UDPPortMin uint16
	UDPPortMax uint16

	// UDPMux, when set, carries every peer's host candidates on one shared UDP
	// port (see ListenUDPMux). It is shared by all peers and owned by the
	// caller, which closes it. It takes precedence over the port range for host
	// candidates; the range still bounds anything else gathered (STUN).
	UDPMux UDPMux

	// PublicIPs, when set, replace the local address of every host candidate of
	// the same IP family. That is what a gateway behind 1:1 NAT -- a container
	// on a Docker bridge with its ports published, or a cloud VM with an
	// elastic IP -- needs: its own address is private and unreachable, and the
	// address that reaches it is the host's. Replacing rather than adding means
	// the private address is not advertised at all, so there is no need for a
	// separate interface filter. A family with no public IP listed (say IPv6
	// when only an IPv4 is given) keeps its local candidates. Validate with
	// ParsePublicIPs.
	PublicIPs []string

	// Slots is how many independent audio streams to negotiate. Each carries one
	// speaker's Opus frames untouched. Zero means one.
	Slots int

	// Logger receives diagnostics.
	Logger Logger
}

// Logger is the minimal logging surface needed here, kept as an interface so the
// package does not force slog on its callers.
type Logger interface {
	Debug(msg string, args ...any)
	Info(msg string, args ...any)
	Warn(msg string, args ...any)
}

// Peer is one browser's WebRTC connection.
type Peer struct {
	pc      *webrtc.PeerConnection
	control *webrtc.DataChannel
	log     Logger

	// tracks is one local audio track per slot. They are all added before the
	// answer is created, because adding a track afterwards needs a
	// renegotiation round trip, and renegotiation cannot work once the caller has
	// committed to a fixed slot count.
	tracks []*slotTrack

	// opusPayloadType is the negotiated PT for Opus. The browser picks it during
	// SDP negotiation, so it must be read back rather than assumed.
	opusPayloadType atomic.Uint32

	sent     atomic.Uint64
	received atomic.Uint64

	mu         sync.RWMutex
	onOpus     func([]byte, int64) error
	onControl  func([]byte) error
	onClosed   func(error)
	pair       string
	closed     bool
	closeOnce  sync.Once
	controlMu  sync.Mutex
	mediaReady atomic.Bool
}

// slotTrack is one negotiated audio track, with its own SSRC and sequence
// counter so that streams never bleed into each other.
type slotTrack struct {
	track *webrtc.TrackLocalStaticRTP
	ssrc  uint32
	seq   atomic.Uint32
}

// New creates a peer with one Opus send track per slot and one control data
// channel.
func New(cfg Config) (*Peer, error) {
	se := webrtc.SettingEngine{}
	if cfg.UDPPortMin != 0 || cfg.UDPPortMax != 0 {
		if err := se.SetEphemeralUDPPortRange(cfg.UDPPortMin, cfg.UDPPortMax); err != nil {
			return nil, fmt.Errorf("webrtc: ice port range: %w", err)
		}
	}
	if cfg.UDPMux != nil {
		se.SetICEUDPMux(cfg.UDPMux)
	}
	if len(cfg.PublicIPs) > 0 {
		if err := se.SetICEAddressRewriteRules(webrtc.ICEAddressRewriteRule{
			External:        cfg.PublicIPs,
			AsCandidateType: webrtc.ICECandidateTypeHost,
			Mode:            webrtc.ICEAddressRewriteReplace,
		}); err != nil {
			return nil, fmt.Errorf("webrtc: ice public ip: %w", err)
		}
	}

	// The SettingEngine only takes effect through an API built from it. The
	// package-level webrtc.NewPeerConnection uses a default one, which is how
	// the port range above went ignored for as long as it existed.
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	pc, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: cfg.ICEServers})
	if err != nil {
		return nil, fmt.Errorf("webrtc: create peer connection: %w", err)
	}
	log := cfg.Logger
	if log == nil {
		log = nopLogger{}
	}

	slots := cfg.Slots
	if slots <= 0 {
		slots = 1
	}

	p := &Peer{pc: pc, log: log, tracks: make([]*slotTrack, 0, slots)}

	for i := 0; i < slots; i++ {
		track, err := webrtc.NewTrackLocalStaticRTP(
			webrtc.RTPCodecCapability{
				MimeType:  webrtc.MimeTypeOpus,
				ClockRate: opusClockRate,
				Channels:  2,
			},
			fmt.Sprintf("mumble-audio-%d", i),
			"mumble",
		)
		if err != nil {
			_ = pc.Close()
			return nil, fmt.Errorf("webrtc: create audio track %d: %w", i, err)
		}
		if _, err := pc.AddTrack(track); err != nil {
			_ = pc.Close()
			return nil, fmt.Errorf("webrtc: add audio track %d: %w", i, err)
		}

		// A random SSRC per slot is enough: it only has to be unique within
		// this RTP session.
		var ssrcBytes [4]byte
		if _, err := rand.Read(ssrcBytes[:]); err != nil {
			_ = pc.Close()
			return nil, fmt.Errorf("webrtc: ssrc: %w", err)
		}
		p.tracks = append(p.tracks, &slotTrack{
			track: track,
			ssrc:  binary.BigEndian.Uint32(ssrcBytes[:]),
		})
	}

	ordered := true
	dc, err := pc.CreateDataChannel(controlChannelLabel, &webrtc.DataChannelInit{
		Ordered: &ordered,
	})
	if err != nil {
		_ = pc.Close()
		return nil, fmt.Errorf("webrtc: create control channel: %w", err)
	}
	p.control = dc
	dc.OnMessage(p.handleControl)
	dc.OnError(func(err error) { p.log.Warn("control channel error", "error", err) })

	pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		go p.readRemoteTrack(remote)
	})

	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		switch s {
		case webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateCompleted:
			p.mediaReady.Store(true)
			if pair := p.selectedPair(); pair != "" {
				p.mu.Lock()
				p.pair = pair
				p.mu.Unlock()
			}
			p.log.Info("webrtc connected", "pair", p.selectedPair())
		case webrtc.ICEConnectionStateFailed, webrtc.ICEConnectionStateClosed,
			webrtc.ICEConnectionStateDisconnected:
			p.fail(fmt.Errorf("webrtc: ice state %s", s))
		}
	})

	// Default to PT 111, the standard dynamic type for Opus, until SDP tells us
	// otherwise.
	p.opusPayloadType.Store(111)

	return p, nil
}

// AcceptOffer completes the handshake from the browser's offer and returns the
// answer to send back.
func (p *Peer) AcceptOffer(offer webrtc.SessionDescription) (webrtc.SessionDescription, error) {
	if err := p.pc.SetRemoteDescription(offer); err != nil {
		return webrtc.SessionDescription{}, fmt.Errorf("webrtc: set remote description: %w", err)
	}

	answer, err := p.pc.CreateAnswer(nil)
	if err != nil {
		return webrtc.SessionDescription{}, fmt.Errorf("webrtc: create answer: %w", err)
	}

	// The payload type and SSRC for Opus are only known after negotiation, so
	// read them back from the local description rather than guessing.
	p.negotiateCodec()

	gathered := webrtc.GatheringCompletePromise(p.pc)
	if err := p.pc.SetLocalDescription(answer); err != nil {
		return webrtc.SessionDescription{}, fmt.Errorf("webrtc: set local description: %w", err)
	}
	select {
	case <-gathered:
	case <-time.After(3 * time.Second):
		// Non-fatal: host candidates alone are enough on a LAN, and the
		// connection state handler reports the real outcome.
		p.log.Warn("ice gathering timed out; proceeding with what we have")
	}

	local := p.pc.LocalDescription()
	if local == nil {
		return webrtc.SessionDescription{}, errors.New("webrtc: no local description after set")
	}
	return *local, nil
}

// negotiateCodec picks up the Opus payload type the browser chose. It is not
// always 111: the payload type is negotiated in SDP, so writing RTP with a
// guessed value produces silence on some browsers and sound on others.
func (p *Peer) negotiateCodec() {
	for _, transceiver := range p.pc.GetTransceivers() {
		if transceiver.Kind() != webrtc.RTPCodecTypeAudio {
			continue
		}
		sender := transceiver.Sender()
		if sender == nil {
			continue
		}
		for _, codec := range sender.GetParameters().Codecs {
			if strings.EqualFold(codec.MimeType, webrtc.MimeTypeOpus) {
				p.opusPayloadType.Store(uint32(codec.PayloadType))
				return
			}
		}
	}
}

// selectedPair reports the chosen ICE candidate pair. It is the first thing
// worth asking for when a user reports "it only works on my phone", because it
// distinguishes host from server-reflexive from relayed.
func (p *Peer) selectedPair() string {
	for _, stat := range p.pc.GetStats() {
		pair, ok := stat.(webrtc.ICECandidatePairStats)
		if !ok || pair.State != webrtc.StatsICECandidatePairStateSucceeded {
			continue
		}
		local, remote := pair.LocalCandidateID, pair.RemoteCandidateID
		return fmt.Sprintf("%s <-> %s", local, remote)
	}
	return ""
}

// localCandidates reports the addresses this peer offers for media, which is what
// a user needs in order to open a firewall.
func (p *Peer) localCandidates() []string {
	var out []string
	for _, stat := range p.pc.GetStats() {
		cand, ok := stat.(webrtc.ICECandidateStats)
		if !ok {
			continue
		}
		if cand.IP == "" {
			continue
		}
		out = append(out, fmt.Sprintf("%s:%d (%s)", cand.IP, cand.Port, cand.CandidateType))
	}
	return out
}

// readRemoteTrack pulls RTP from the browser's microphone track forever,
// stripping headers and handing the Opus payload up.
func (p *Peer) readRemoteTrack(remote *webrtc.TrackRemote) {
	for {
		pkt, _, err := remote.ReadRTP()
		if err != nil {
			p.log.Debug("remote track ended", "error", err)
			return
		}
		if len(pkt.Payload) == 0 {
			continue
		}

		p.mu.RLock()
		handler := p.onOpus
		p.mu.RUnlock()
		if handler == nil {
			continue
		}
		p.received.Add(1)
		if err := handler(pkt.Payload, int64(pkt.Timestamp)*1000/opusClockRate); err != nil {
			p.log.Debug("inbound opus frame rejected", "error", err)
		}
	}
}

// Slots reports the number of independent audio streams.
func (p *Peer) Slots() int { return len(p.tracks) }

// SendOpus writes one Opus frame as a single RTP packet on the given slot.
//
// The payload is forwarded byte for byte. Nothing here decodes it, which is why
// there is no codec dependency and no added latency: the bytes the browser's
// encoder produced are the bytes murmur relays onward.
func (p *Peer) SendOpus(slot int, payload []byte, tsMicros int64) error {
	if slot < 0 || slot >= len(p.tracks) {
		return fmt.Errorf("webrtc: slot %d out of range (have %d)", slot, len(p.tracks))
	}
	if p.isClosed() {
		return errClosed
	}
	// Until the browser has played anything there is no point sending; writing
	// before the track is negotiated just drops packets.
	if !p.mediaReady.Load() {
		return nil
	}

	ts := uint32(tsMicros * opusClockRate / 1_000_000)
	st := p.tracks[slot]

	pkt := &rtp.Packet{
		Header: rtp.Header{
			Version:        2,
			PayloadType:    uint8(p.opusPayloadType.Load()),
			SequenceNumber: uint16(st.seq.Add(1)),
			Timestamp:      ts,
			SSRC:           st.ssrc,
		},
		Payload: payload,
	}
	if err := st.track.WriteRTP(pkt); err != nil {
		return fmt.Errorf("webrtc: write rtp: %w", err)
	}
	p.sent.Add(1)
	return nil
}

// SendControl writes a control message over the data channel.
func (p *Peer) SendControl(payload []byte) error {
	if p.isClosed() {
		return errClosed
	}
	p.controlMu.Lock()
	defer p.controlMu.Unlock()
	if err := p.control.SendText(string(payload)); err != nil {
		return fmt.Errorf("webrtc: send control: %w", err)
	}
	return nil
}

func (p *Peer) handleControl(msg webrtc.DataChannelMessage) {
	p.mu.RLock()
	handler := p.onControl
	p.mu.RUnlock()
	if handler == nil {
		return
	}
	if err := handler(msg.Data); err != nil {
		p.log.Debug("control message rejected", "error", err)
	}
}

// OnOpusFrame implements transport.Transport.
func (p *Peer) OnOpusFrame(fn func([]byte, int64) error) {
	p.mu.Lock()
	p.onOpus = fn
	p.mu.Unlock()
}

// OnControl implements transport.Transport.
func (p *Peer) OnControl(fn func([]byte) error) {
	p.mu.Lock()
	p.onControl = fn
	p.mu.Unlock()
}

// OnClosed implements transport.Transport.
func (p *Peer) OnClosed(fn func(error)) {
	p.mu.Lock()
	p.onClosed = fn
	p.mu.Unlock()
}

// Stats implements transport.Transport.
func (p *Peer) Stats() transport.Stats {
	p.mu.RLock()
	pair := p.pair
	p.mu.RUnlock()

	return transport.Stats{
		Transport:       "webrtc",
		Connected:       p.pc.ConnectionState() == webrtc.PeerConnectionStateConnected,
		PacketsSent:     p.sent.Load(),
		PacketsReceived: p.received.Load(),
		CandidatePair:   pair,
	}
}

// LocalCandidates reports the addresses this peer offers for media.
func (p *Peer) LocalCandidates() []string { return p.localCandidates() }

func (p *Peer) isClosed() bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.closed
}

// Close implements transport.Transport.
func (p *Peer) Close() error {
	p.closeOnce.Do(func() {
		p.mu.Lock()
		p.closed = true
		p.mu.Unlock()
		p.fail(errClosed)
	})
	return p.pc.Close()
}

// fail reports a terminal condition exactly once.
func (p *Peer) fail(err error) {
	p.mu.Lock()
	handler := p.onClosed
	p.mu.Unlock()
	if handler != nil {
		handler(err)
	}
}

type nopLogger struct{}

func (nopLogger) Debug(string, ...any) {}
func (nopLogger) Info(string, ...any)  {}
func (nopLogger) Warn(string, ...any)  {}
