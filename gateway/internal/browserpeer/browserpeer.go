// Package browserpeer is a WebRTC client that behaves like the web client.
//
// The integration suite needs to drive the gateway the way a browser does:
// greet over the websocket, negotiate a real SDP offer with a microphone track
// and one recvonly transceiver per voice slot, then talk on the "control" data
// channel. Pion can do all of that in-process, which buys three things a
// headless Chromium cannot:
//
//   - Byte-exact assertions. The gateway forwards Opus payloads untouched, so a
//     recognisable pattern injected here must arrive at the other peer unchanged.
//     That is a claim about the path, and it is impossible to make from a
//     browser, where the encoder is the only thing that can produce the payload.
//   - Speaker attribution. Each peer carries a distinct id, so "B heard A" is a
//     fact rather than an inference from timing.
//   - Speed and determinism. No browser launch, no fake audio device, no
//     autoplay policy, and the whole thing runs under the race detector.
//
// What it deliberately does not cover is the browser's own media stack: the real
// Opus encoder, echo cancellation, the jitter buffer and packet loss
// concealment. That layer lives in web/e2e, where a real browser is the only
// honest way to test it.
//
// The wire structs below are written against web/src/net/protocol.ts rather than
// against the gateway's internal types, which are unexported. That is on
// purpose: this client is held to the same contract the browser is, so the day
// the two diverge, a test fails instead of the browser.
package browserpeer

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// Message type names, exported because a test asserting the absence or presence
// of one has to name it.
const (
	MsgWelcome = msgWelcome
	MsgRoster  = msgRoster
	MsgChat    = msgChatIn
	MsgTalking = msgTalking
	MsgDenied  = msgDenied
	MsgAnswer  = msgAnswer
	MsgStats   = msgStatsIn
	MsgPong    = msgPong
	MsgError   = msgError
)

// Slots is the number of voice slots the client offers by default. It matches
// AUDIO_SLOTS in web/src/net/protocol.ts and the gateway's -slots default.
const Slots = 4

// Client message types, mirroring web/src/net/protocol.ts.
const (
	msgHello = "hello"
	msgOffer = "offer"
	msgChat  = "chat"
	msgJoin  = "join"
	msgMute  = "mute"
	msgDeaf  = "deaf"
	msgStats = "stats"
	msgPing  = "ping"
)

// Server message types.
const (
	msgWelcome = "welcome"
	msgRoster  = "roster"
	msgChatIn  = "chat"
	msgTalking = "talking"
	msgDenied  = "denied"
	msgAnswer  = "answer"
	msgStatsIn = "stats"
	msgPong    = "pong"
	msgError   = "error"
)

// clientMessage is what the browser sends. Field names are the wire names.
type clientMessage struct {
	Type string `json:"type"`

	// hello
	Name           string `json:"name,omitempty"`
	Transport      string `json:"transport,omitempty"`
	ServerID       string `json:"serverId,omitempty"`
	ServerAddress  string `json:"serverAddress,omitempty"`
	ServerPassword string `json:"serverPassword,omitempty"`

	// offer
	SDP string `json:"sdp,omitempty"`

	// chat
	ChannelID *uint32 `json:"channelId,omitempty"`
	Message   string  `json:"message,omitempty"`

	// join
	To *uint32 `json:"to,omitempty"`

	// mute, deaf
	Enabled *bool `json:"enabled,omitempty"`

	// ping
	ClientTime int64 `json:"clientTime,omitempty"`
}

// serverMessage is what the gateway sends.
type serverMessage struct {
	Type    string `json:"type"`
	Message string `json:"message,omitempty"`

	Self     *WireUser     `json:"self,omitempty"`
	Channels []WireChannel `json:"channels,omitempty"`
	Users    []WireUser    `json:"users,omitempty"`

	SDP       string     `json:"sdp,omitempty"`
	Transport string     `json:"transport,omitempty"`
	Roster    *RosterUpd `json:"roster,omitempty"`
	Stats     *WireStats `json:"stats,omitempty"`

	// chat, talking and pong all carry their fields inline rather than nested in
	// an object. Matching the wire exactly matters here: a client written against
	// a friendlier shape silently finds nothing and reports a gateway fault that
	// is really a test bug. Getting this wrong twice is why the shapes are
	// asserted against hub/messages.go rather than guessed.
	From        string  `json:"from,omitempty"`
	FromSession uint32  `json:"fromSession,omitempty"`
	ChannelID   *uint32 `json:"channelId,omitempty"`
	TreeID      *uint32 `json:"treeId,omitempty"`
	ToSession   *uint32 `json:"toSession,omitempty"`
	Text        string  `json:"text,omitempty"`

	// speaking
	Speaking []uint32 `json:"speaking,omitempty"`

	// pong
	ClientTime int64 `json:"clientTime,omitempty"`
	ServerTime int64 `json:"serverTime,omitempty"`
}

// WireUser is a roster entry.
//
// The JSON names here come from web/src/net/protocol.ts, which mirrors
// internal/hub/messages.go. Note `channel`, not `channelId`: the two files are the
// whole contract, and a field renamed on one side only is invisible until a test
// reads a zero and reports it as a gateway fault.
type WireUser struct {
	Session   uint32 `json:"session"`
	Name      string `json:"name"`
	Channel   uint32 `json:"channel"`
	UserID    uint32 `json:"userId,omitempty"`
	Comment   string `json:"comment,omitempty"`
	Mute      bool   `json:"mute"`
	Deaf      bool   `json:"deaf"`
	SelfMute  bool   `json:"selfMute"`
	SelfDeaf  bool   `json:"selfDeaf"`
	Suppress  bool   `json:"suppress,omitempty"`
	Recording bool   `json:"recording,omitempty"`
	Talking   bool   `json:"talking"`
	Local     bool   `json:"local,omitempty"`
}

// WireChannel is a channel entry.
type WireChannel struct {
	ID          uint32   `json:"id"`
	Parent      uint32   `json:"parent"`
	Name        string   `json:"name"`
	Description string   `json:"description,omitempty"`
	Position    int32    `json:"position"`
	Temporary   bool     `json:"temporary"`
	MaxUsers    uint32   `json:"maxUsers,omitempty"`
	Links       []uint32 `json:"links,omitempty"`
	// Users counts the occupants, which is what the UI badges.
	Users int `json:"users"`
	// CanEnter reflects the ACL, so a channel the user cannot reach is shown
	// disabled rather than failing on click.
	CanEnter bool `json:"canEnter"`
}

// RosterUpd is a roster snapshot. It always replaces rather than deltas.
type RosterUpd struct {
	Channels []WireChannel `json:"channels"`
	Users    []WireUser    `json:"users"`
	Self     *WireUser     `json:"self,omitempty"`
}

// ChatIn is an inbound chat message, projected from the flat wire form so
// callers do not have to know the wire shape.
type ChatIn struct {
	From        string
	FromSession uint32
	Text        string
	ChannelID   *uint32
	TreeID      *uint32
	ToSession   *uint32
}

// Scope reports where a chat message was addressed, which is what decides who was
// meant to see it: a channel message, a tree message, or a whisper.
func (c ChatIn) Scope() string {
	switch {
	case c.ChannelID != nil:
		return "channel"
	case c.TreeID != nil:
		return "tree"
	case c.ToSession != nil:
		return "whisper"
	default:
		return "server"
	}
}

// WireStats is the gateway's own counters.
type WireStats struct {
	Transport     string  `json:"transport"`
	Connected     bool    `json:"connected"`
	PacketsSent   uint64  `json:"packetsSent"`
	PacketsRecv   uint64  `json:"packetsRecv"`
	CandidatePair string  `json:"candidatePair,omitempty"`
	MumbleRecv    uint64  `json:"mumbleRecv"`
	MumbleSent    uint64  `json:"mumbleSent"`
	MumbleRttMs   float64 `json:"mumbleRttMs,omitempty"`
}

// Options configures a peer.
type Options struct {
	// Name is the display name sent in the greeting.
	Name string
	// ServerID names a configured server entry.
	ServerID string
	// ServerAddress is an arbitrary address, for the free-form path.
	ServerAddress string
	// Password is the Mumble server password, if one is required.
	Password string
	// Slots is how many recvonly audio transceivers to offer.
	Slots int
	// Origin is sent as the websocket Origin header. Empty omits it, which is
	// what a non-browser client does.
	Origin string
	// Timeout bounds every wait. Defaults to 15s.
	Timeout time.Duration
	// KeepSendingAudio starts a 20ms frame clock the moment the media path is
	// up, which is what a browser with an open microphone does.
	KeepSendingAudio bool
	// Payload produces the RTP payload for frame seq, replacing the byte-pattern
	// codec. It exists for the interop tests: a native Mumble client hands what it
	// receives to libopus, so asserting that a byte pattern survived proves the
	// path moved bytes, not that anybody could play them. A test that wants to
	// claim "a desktop client would hear this" has to send real Opus, and it has
	// to be able to say which frame a payload came from for the attribution to
	// mean anything.
	Payload func(seq uint32) []byte
}

// Peer is one browser-shaped client.
type Peer struct {
	// Name is what this peer calls itself.
	Name string
	// ID is the byte identifying this peer's audio frames, so a receiver can
	// tell who is talking without consulting a roster.
	ID byte

	t   *testing.T
	opt Options

	ws   *websocket.Conn
	wsMu sync.Mutex

	pc  *webrtc.PeerConnection
	mic *webrtc.TrackLocalStaticRTP
	dc  *webrtc.DataChannel

	// inbound collects Opus payloads per slot. A generous buffer: at 50 frames a
	// second per slot, 512 is several seconds, so a slow assertion cannot make
	// the reader drop what it is about to look for.
	mu      sync.Mutex
	inbound map[int]chan []byte
	order   []slotFrame

	// sent counts frames handed to the gateway.
	sent atomic64

	// messages is every server message, so a test can await a specific one
	// without racing the reader that dispatches it.
	msgMu     sync.Mutex
	messages  []*serverMessage
	waiters   []chan struct{}
	closed    chan struct{}
	closeOnce sync.Once

	// session is this peer's Mumble session id, which is how an audio frame's
	// sender field is matched back to a name.
	session uint32

	seq       atomic64
	transport string

	// payload overrides the probe codec when a test supplies one. Read-only after
	// construction, so no lock: it is written once in newPeer.
	payload func(seq uint32) []byte
}

// slotFrame pairs a payload with the slot it arrived on. Order matters: a test
// asserting that two speakers stay on separate streams is asserting about which
// stream carried what, not merely how much arrived.
type slotFrame struct {
	Slot    int
	Payload []byte
}

// Join performs the whole browser-side handshake: websocket, greeting, SDP
// offer, answer, and the control data channel.
//
// The returned peer is connected but not yet talking. Call StartAudio to begin
// transmitting, and Close when done.
func Join(t *testing.T, wsURL string, id byte, opts Options) *Peer {
	t.Helper()
	p := newPeer(t, wsURL, id, opts)
	p.send(clientMessage{
		Type:           msgHello,
		Name:           opts.Name,
		Transport:      "webrtc",
		ServerID:       opts.ServerID,
		ServerAddress:  opts.ServerAddress,
		ServerPassword: opts.Password,
	})

	welcome := p.Await(msgWelcome)
	if welcome.Self == nil {
		t.Fatalf("browserpeer %s: welcome carried no self", p.Name)
	}
	p.transport = welcome.Transport
	p.session = welcome.Self.Session

	if err := p.negotiate(); err != nil {
		t.Fatalf("browserpeer %s: %v", p.Name, err)
	}

	// The answer has to be applied before ICE can start. A browser does this in
	// Voice.acceptAnswer, and skipping it looks like a gateway problem: ICE
	// simply never leaves the "new" state.
	answer := p.Await(msgAnswer)
	if err := p.acceptAnswer(answer.SDP); err != nil {
		t.Fatalf("browserpeer %s: %v", p.Name, err)
	}
	if err := p.waitConnected(); err != nil {
		t.Fatalf("browserpeer %s: %v", p.Name, err)
	}

	if opts.KeepSendingAudio {
		p.StartAudio()
	}
	return p
}

// JoinRejected connects and greets but does not require the greeting to succeed.
//
// The rejection paths are the interesting ones: a wrong password, a refused
// server, a rejected name. Failing on a missing welcome would make them
// untestable, so this returns as soon as the socket is up and the greeting is
// sent; the caller awaits whichever of welcome or error arrives.
func JoinRejected(t *testing.T, wsURL string, id byte, opts Options) *Peer {
	t.Helper()
	p := newPeer(t, wsURL, id, opts)
	p.send(clientMessage{
		Type:           msgHello,
		Name:           opts.Name,
		Transport:      "webrtc",
		ServerID:       opts.ServerID,
		ServerAddress:  opts.ServerAddress,
		ServerPassword: opts.Password,
	})
	return p
}

func newPeer(t *testing.T, wsURL string, id byte, opts Options) *Peer {
	t.Helper()
	if opts.Slots <= 0 {
		opts.Slots = Slots
	}
	if opts.Timeout == 0 {
		opts.Timeout = 15 * time.Second
	}
	if opts.Name == "" {
		opts.Name = fmt.Sprintf("peer-%c", id)
	}

	p := &Peer{
		Name:    opts.Name,
		ID:      id,
		t:       t,
		opt:     opts,
		inbound: make(map[int]chan []byte, opts.Slots),
		closed:  make(chan struct{}),
		payload: opts.Payload,
	}
	for i := 0; i < opts.Slots; i++ {
		p.inbound[i] = make(chan []byte, 512)
	}
	t.Cleanup(p.Close)

	p.dialWebsocket(wsURL)
	return p
}

func (p *Peer) dialWebsocket(wsURL string) {
	header := map[string][]string{}
	if p.opt.Origin != "" {
		header["Origin"] = []string{p.opt.Origin}
	}
	dialer := websocket.Dialer{HandshakeTimeout: p.opt.Timeout}
	conn, res, err := dialer.Dial(wsURL, header)
	if err != nil {
		status := ""
		if res != nil {
			status = " (HTTP " + res.Status + ")"
		}
		p.t.Fatalf("browserpeer %s: websocket dial %s: %v%s", p.Name, wsURL, err, status)
	}
	p.ws = conn

	go p.readWebsocket()
}

// readWebsocket dispatches every server message and closes p.closed when the
// socket goes away. The gateway sends control over both the websocket and the
// data channel, so this is one of two readers.
func (p *Peer) readWebsocket() {
	defer p.markClosed()
	for {
		_, data, err := p.ws.ReadMessage()
		if err != nil {
			return
		}
		p.dispatch(data)
	}
}

func (p *Peer) dispatch(data []byte) {
	var msg serverMessage
	if err := json.Unmarshal(data, &msg); err != nil {
		// A malformed frame is not worth tearing the session down for, which is
		// the same call the browser's Control class makes.
		p.t.Logf("browserpeer %s: undecodable server message %q", p.Name, truncate(data))
		return
	}

	p.msgMu.Lock()
	p.messages = append(p.messages, &msg)
	for _, w := range p.waiters {
		close(w)
	}
	p.waiters = nil
	p.msgMu.Unlock()
}

func (p *Peer) markClosed() {
	p.closeOnce.Do(func() { close(p.closed) })
}

// negotiate builds the offer the browser builds.
//
// The order of the transceivers is load-bearing and matches Voice.createOffer in
// web/src/net/connection.ts: the microphone first, then one recvonly audio
// transceiver per slot. The gateway's tracks are matched to these m-lines in
// order, so a different order would attach slot 0 to the microphone and every
// other speaker would land on the wrong stream.
func (p *Peer) negotiate() error {
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return fmt.Errorf("create peer connection: %w", err)
	}
	p.pc = pc

	mic, err := webrtc.NewTrackLocalStaticRTP(
		webrtc.RTPCodecCapability{
			MimeType:  webrtc.MimeTypeOpus,
			ClockRate: 48000,
			Channels:  2,
		},
		"mumble-neo-mic",
		"mumble-neo",
	)
	if err != nil {
		return fmt.Errorf("create microphone track: %w", err)
	}
	p.mic = mic
	if _, err := pc.AddTrack(mic); err != nil {
		return fmt.Errorf("add microphone track: %w", err)
	}

	for i := 0; i < p.opt.Slots; i++ {
		if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio,
			webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			return fmt.Errorf("add slot transceiver %d: %w", i, err)
		}
	}

	// The gateway creates the control channel, so it arrives from the far side
	// rather than being created here. The browser uses it for everything after
	// the handshake.
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() != "control" {
			return
		}
		p.dc = dc
		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			p.dispatch(msg.Data)
		})
	})

	// One handler per inbound track. The gateway sends one track per slot, so the
	// track's position in the m-line order is its slot index; the peer connection
	// delivers them in that order.
	var mu sync.Mutex
	var slot int
	pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		mu.Lock()
		s := slot
		slot++
		mu.Unlock()
		go p.readSlot(s, remote)
	})

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		return fmt.Errorf("create offer: %w", err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		return fmt.Errorf("set local description: %w", err)
	}
	// The browser caps gathering at 2.5s rather than blocking forever; host
	// candidates are enough on a LAN and a wedge is worse than a late start.
	gathering := make(chan struct{})
	go func() { <-gathered; close(gathering) }()
	select {
	case <-gathering:
	case <-time.After(2500 * time.Millisecond):
	}

	local := pc.LocalDescription()
	if local == nil {
		return errors.New("no local description after set")
	}
	p.send(clientMessage{Type: msgOffer, SDP: local.SDP})
	return nil
}

// acceptAnswer applies the gateway's SDP answer, mirroring Voice.acceptAnswer in
// web/src/net/connection.ts.
func (p *Peer) acceptAnswer(sdp string) error {
	if p.pc == nil {
		return errors.New("voice: no peer connection")
	}
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeAnswer,
		SDP:  sdp,
	}); err != nil {
		return fmt.Errorf("set remote description: %w", err)
	}
	return nil
}

// readSlot pulls RTP off one inbound slot and queues the untouched payload.
func (p *Peer) readSlot(slot int, remote *webrtc.TrackRemote) {
	for {
		pkt, _, err := remote.ReadRTP()
		if err != nil {
			return
		}
		if len(pkt.Payload) == 0 {
			continue
		}
		// Copy: ReadRTP reuses its buffer, and the payload has to survive until
		// an assertion looks at it.
		payload := make([]byte, len(pkt.Payload))
		copy(payload, pkt.Payload)

		p.mu.Lock()
		ch, ok := p.inbound[slot]
		if ok {
			select {
			case ch <- payload:
			default:
				// A full slot buffer means nobody is reading. Dropping is the
				// right answer here: a browser's jitter buffer does the same
				// thing, and blocking would stall the whole peer connection.
			}
			p.order = append(p.order, slotFrame{Slot: slot, Payload: payload})
		}
		p.mu.Unlock()
	}
}

// waitConnected blocks until ICE reports a usable pair.
//
// This is a real part of the browser path: the gateway's counters only mean
// something once media can flow, and asserting audio arrived before that would
// be asserting on a race.
func (p *Peer) waitConnected() error {
	deadline := time.Now().Add(p.opt.Timeout)
	for time.Now().Before(deadline) {
		select {
		case <-p.closed:
			return errors.New("the gateway closed the signalling websocket before ICE connected")
		default:
		}
		if p.pc.ConnectionState() == webrtc.PeerConnectionStateConnected {
			return nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	return fmt.Errorf("ICE did not connect within %s (state %s)", p.opt.Timeout, p.pc.ConnectionState())
}

// StartAudio begins sending one frame every 20ms, the frame size both WebRTC
// and WebCodecs produce, and runs until the peer closes.
func (p *Peer) StartAudio() {
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-p.closed:
				return
			case <-ticker.C:
				p.SendAudio()
			}
		}
	}()
}

// SendAudio transmits the next frame from this peer's probe stream.
func (p *Peer) SendAudio() error {
	if p.mic == nil {
		return errors.New("no microphone track")
	}
	seq := uint32(p.sent.add(1))
	payload := p.frame(seq)
	header := rtp.Header{
		Version:        2,
		PayloadType:    111,
		SequenceNumber: uint16(seq),
		Timestamp:      uint32(seq) * 960, // 20ms at 48kHz
		SSRC:           0x5eed0001,
	}
	if err := p.mic.WriteRTP(&rtp.Packet{Header: header, Payload: payload}); err != nil {
		return fmt.Errorf("write rtp: %w", err)
	}
	return nil
}

func (p *Peer) frame(seq uint32) []byte {
	if p.payload != nil {
		return p.payload(seq)
	}
	return probeFrame(p.ID, seq)
}

// probeFrame is set by the test package through SetFrameFunc, so this package
// stays independent of voiceprobe and a test may substitute its own codec.
var probeFrame func(id byte, seq uint32) []byte

// SetFrameFunc installs the codec used by StartAudio and SendAudio. It exists so
// browserpeer does not have to import voiceprobe; the integration tests wire the
// two together in TestMain.
func SetFrameFunc(fn func(id byte, seq uint32) []byte) { probeFrame = fn }

// Sent reports how many frames this peer handed to the gateway.
func (p *Peer) Sent() uint64 { return p.sent.load() }

// Send delivers a client message over the control data channel when it is open,
// falling back to the websocket, which is what the browser does.
func (p *Peer) Send(msg clientMessage) {
	if p.dc != nil && p.dc.ReadyState() == webrtc.DataChannelStateOpen {
		data, err := json.Marshal(msg)
		if err != nil {
			return
		}
		_ = p.dc.SendText(string(data))
		return
	}
	p.send(msg)
}

func (p *Peer) send(msg clientMessage) {
	data, err := json.Marshal(msg)
	if err != nil {
		p.t.Fatalf("browserpeer %s: encode %s: %v", p.Name, msg.Type, err)
		return
	}
	p.wsMu.Lock()
	defer p.wsMu.Unlock()
	if err := p.ws.WriteMessage(websocket.TextMessage, data); err != nil {
		p.t.Logf("browserpeer %s: send %s: %v", p.Name, msg.Type, err)
	}
}

// Hello re-greets, for tests that need a second greeting on the same socket.
func (p *Peer) Hello() { p.send(clientMessage{Type: msgHello, Name: p.Name, Transport: "webrtc"}) }

// Chat sends a message to a channel, or to the peer's own channel when id is nil.
func (p *Peer) Chat(text string, channelID *uint32) {
	p.Send(clientMessage{Type: msgChat, Message: text, ChannelID: channelID})
}

// JoinChannel moves to a channel. A nil id leaves for the root channel, which is
// what the browser's leave button sends.
func (p *Peer) JoinChannel(id *uint32) { p.Send(clientMessage{Type: msgJoin, To: id}) }

// Mute sets the self-mute flag.
func (p *Peer) Mute(on bool) { p.Send(clientMessage{Type: msgMute, Enabled: &on}) }

// Deaf sets the self-deaf flag.
func (p *Peer) Deaf(on bool) { p.Send(clientMessage{Type: msgDeaf, Enabled: &on}) }

// AskStats requests the gateway's counters, as the diagnostics panel does.
func (p *Peer) AskStats() { p.Send(clientMessage{Type: msgStats}) }

// Ping sends an application-level ping.
func (p *Peer) Ping() { p.Send(clientMessage{Type: msgPing, ClientTime: time.Now().UnixMilli()}) }

// Await blocks until a server message of the given type arrives, and returns the
// most recent one.
//
// Messages already received count, so a test may await something that arrived
// during setup. That is deliberate: the alternative is for every test to
// re-implement its own buffer, and get the race wrong.
func (p *Peer) Await(typ string, within ...time.Duration) *serverMessage {
	p.t.Helper()
	limit := p.opt.Timeout
	if len(within) > 0 {
		limit = within[0]
	}

	deadline := time.Now().Add(limit)
	for {
		if msg := p.find(typ); msg != nil {
			return msg
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			p.t.Fatalf("browserpeer %s: no %q message within %s; saw %s",
				p.Name, typ, limit, p.seen())
		}
		p.msgMu.Lock()
		wait := make(chan struct{})
		p.waiters = append(p.waiters, wait)
		p.msgMu.Unlock()

		select {
		case <-wait:
		case <-time.After(remaining):
			p.t.Fatalf("browserpeer %s: no %q message within %s; saw %s",
				p.Name, typ, limit, p.seen())
		case <-p.closed:
			// The socket can close because the message we are waiting for was
			// the reason it closed. Check once more before failing.
			if msg := p.find(typ); msg != nil {
				return msg
			}
			p.t.Fatalf("browserpeer %s: the gateway closed the connection while waiting for %q; saw %s",
				p.Name, typ, p.seen())
		}
	}
}

// ExpectNone asserts a message type does not arrive within a window.
//
// Used for the negative cases that matter: audio from a speaker in another
// channel, a session that should have been evicted, a rejected chat.
func (p *Peer) ExpectNone(typ string, within time.Duration) {
	p.t.Helper()
	// Anything already buffered counts, so a test cannot pass by having simply
	// not looked yet.
	if msg := p.find(typ); msg != nil {
		p.t.Fatalf("browserpeer %s: received a %q it should not have: %s", p.Name, typ, describe(msg))
	}
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
		if msg := p.find(typ); msg != nil {
			p.t.Fatalf("browserpeer %s: received a %q it should not have: %s", p.Name, typ, describe(msg))
		}
	}
}

func (p *Peer) find(typ string) *serverMessage {
	p.msgMu.Lock()
	defer p.msgMu.Unlock()
	for i := len(p.messages) - 1; i >= 0; i-- {
		if p.messages[i].Type == typ {
			return p.messages[i]
		}
	}
	return nil
}

// Latest returns the most recent message of a type, or nil.
func (p *Peer) Latest(typ string) *serverMessage { return p.find(typ) }

func (p *Peer) seen() string {
	p.msgMu.Lock()
	defer p.msgMu.Unlock()
	if len(p.messages) == 0 {
		return "(nothing)"
	}
	var out string
	for i, m := range p.messages {
		if i > 0 {
			out += ", "
		}
		out += m.Type
	}
	return out
}

// Count reports how many messages of a type arrived, for "exactly once"
// assertions.
func (p *Peer) Count(typ string) int {
	p.msgMu.Lock()
	defer p.msgMu.Unlock()
	var n int
	for _, m := range p.messages {
		if m.Type == typ {
			n++
		}
	}
	return n
}

// Errors returns every error and denial message, which a passing test asserts is
// empty.
func (p *Peer) Errors() []string {
	p.msgMu.Lock()
	defer p.msgMu.Unlock()
	var out []string
	for _, m := range p.messages {
		if m.Type == msgError || m.Type == msgDenied {
			out = append(out, m.Type+": "+m.Message)
		}
	}
	return out
}

// AwaitError blocks until an error or denial arrives after the given message
// index, and returns its text.
//
// The index matters: a session that has already reported one problem and then
// hits another should not be able to pass by having the first one checked
// instead. Callers pass Len() from before the action that should have failed.
func (p *Peer) AwaitError(since int, within time.Duration) string {
	p.t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if errs := p.ErrorsSince(since); len(errs) > 0 {
			return errs[0]
		}
		time.Sleep(25 * time.Millisecond)
	}
	p.t.Fatalf("browserpeer %s: no error message within %s of message %d", p.Name, within, since)
	return ""
}

// AwaitServerError is AwaitError for a peer whose greeting was expected to fail,
// so every message received so far counts.
func (p *Peer) AwaitServerError(within time.Duration) string {
	p.t.Helper()
	return p.AwaitError(0, within)
}

// AwaitWelcome blocks until the greeting is answered, for a peer joined with
// JoinRejected.
func (p *Peer) AwaitWelcome() *serverMessage { return p.Await(msgWelcome) }

// Welcomed reports whether a greeting was ever answered. A peer joined with
// JoinRejected must not see one when its credentials were refused.
func (p *Peer) Welcomed() bool { return p.find(msgWelcome) != nil }

// ErrorsSince returns errors sent after the given index into All.
func (p *Peer) ErrorsSince(n int) []string {
	p.msgMu.Lock()
	defer p.msgMu.Unlock()
	var out []string
	for _, m := range p.messages[n:] {
		if m.Type == msgError || m.Type == msgDenied {
			out = append(out, m.Type+": "+m.Message)
		}
	}
	return out
}

// Len reports how many messages have been received, for use with ErrorsSince.
func (p *Peer) Len() int {
	p.msgMu.Lock()
	defer p.msgMu.Unlock()
	return len(p.messages)
}

// SendUnknown sends a message type the gateway does not implement.
//
// Used to pin the forward-compatibility contract: a client speaking a dialect the
// gateway has never heard of must be told, not silently ignored.
func (p *Peer) SendUnknown(typ string, fields map[string]any) {
	msg := map[string]any{"type": typ}
	for k, v := range fields {
		msg[k] = v
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return
	}
	p.wsMu.Lock()
	defer p.wsMu.Unlock()
	_ = p.ws.WriteMessage(websocket.TextMessage, data)
}

// SendOffer sends an SDP offer. Used for the ordering case, where an offer that
// arrives before the greeting has nothing to attach to.
func (p *Peer) SendOffer(sdp string) {
	p.Send(clientMessage{Type: msgOffer, SDP: sdp})
}

// ExpectChatAbsent asserts no chat message containing substr arrives in a window.
func (p *Peer) ExpectChatAbsent(substr string, within time.Duration) {
	p.t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if _, ok := p.ChatContaining(substr); ok {
			p.t.Fatalf("browserpeer %s: received chat it should not have: %q", p.Name, substr)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// Closed reports whether the signalling websocket has gone away.
func (p *Peer) Closed() bool {
	select {
	case <-p.closed:
		return true
	default:
		return false
	}
}

// Transport reports the transport name the gateway echoed back.
func (p *Peer) Transport() string { return p.transport }

// Session reports this peer's Mumble session id.
//
// It is the sender field on every inbound audio frame, so it is how a test
// connects "the bytes that arrived" to "the person in the roster".
func (p *Peer) Session() uint32 { return p.session }

// Stats returns the most recent counters the gateway sent, or nil.
func (p *Peer) Stats() *WireStats {
	msg := p.find(msgStatsIn)
	if msg == nil {
		return nil
	}
	return msg.Stats
}

// AwaitStats asks for counters and returns them, which is what a test needs
// rather than polling the UI's own two-second refresh.
func (p *Peer) AwaitStats(within time.Duration) *WireStats {
	p.t.Helper()
	p.AskStats()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if s := p.Stats(); s != nil {
			return s
		}
		time.Sleep(25 * time.Millisecond)
	}
	p.t.Fatalf("browserpeer %s: no stats within %s", p.Name, within)
	return nil
}

// Roster returns the most recent snapshot.
func (p *Peer) Roster() *RosterUpd {
	if msg := p.find(msgRoster); msg != nil && msg.Roster != nil {
		return msg.Roster
	}
	if msg := p.find(msgWelcome); msg != nil {
		return &RosterUpd{Channels: msg.Channels, Users: msg.Users, Self: msg.Self}
	}
	return nil
}

// Self returns this peer's own roster entry.
func (p *Peer) Self() *WireUser {
	if r := p.Roster(); r != nil && r.Self != nil {
		return r.Self
	}
	return nil
}

// Users returns the roster, excluding this peer.
func (p *Peer) Users() []WireUser {
	r := p.Roster()
	if r == nil {
		return nil
	}
	var out []WireUser
	for _, u := range r.Users {
		if u.Local {
			continue
		}
		out = append(out, u)
	}
	return out
}

// UserNamed finds a roster entry, which is how a test refers to a peer by the
// name the browser would display.
func (p *Peer) UserNamed(name string) (WireUser, bool) {
	for _, u := range p.Users() {
		if u.Name == name {
			return u, true
		}
	}
	return WireUser{}, false
}

// HasUser reports whether a name is on the roster.
func (p *Peer) HasUser(name string) bool {
	_, ok := p.UserNamed(name)
	return ok
}

// Talking returns the sessions the gateway currently reports as transmitting.
//
// The gateway sends a periodic snapshot rather than an edge, so this is "who is
// lit right now", not "who started talking". An empty list and an absent field
// mean the same thing: nobody.
func (p *Peer) Talking() []uint32 {
	msg := p.find(msgTalking)
	if msg == nil {
		return nil
	}
	return msg.Speaking
}

// IsTalking reports whether a named peer is transmitting, which is the roster
// signal a user actually sees rather than a counter.
func (p *Peer) IsTalking(name string) bool {
	u, ok := p.UserNamed(name)
	if !ok {
		return false
	}
	for _, s := range p.Talking() {
		if s == u.Session {
			return true
		}
	}
	return false
}

// Chats returns every inbound chat message, in order.
func (p *Peer) Chats() []ChatIn {
	p.msgMu.Lock()
	defer p.msgMu.Unlock()
	var out []ChatIn
	for _, m := range p.messages {
		if m.Type == msgChatIn {
			out = append(out, m.chat())
		}
	}
	return out
}

// chat projects a message onto the chat shape, so callers do not have to know
// that the wire form is flat.
func (m *serverMessage) chat() ChatIn {
	return ChatIn{
		From:        m.From,
		FromSession: m.FromSession,
		Text:        m.Text,
		ChannelID:   m.ChannelID,
		TreeID:      m.TreeID,
		ToSession:   m.ToSession,
	}
}

// AwaitChatContaining blocks until a chat message containing substr arrives.
func (p *Peer) AwaitChatContaining(substr string, within time.Duration) (ChatIn, bool) {
	p.t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if c, ok := p.ChatContaining(substr); ok {
			return c, true
		}
		time.Sleep(25 * time.Millisecond)
	}
	return ChatIn{}, false
}

// ChatContaining returns the first chat message whose text contains substr.
func (p *Peer) ChatContaining(substr string) (ChatIn, bool) {
	for _, c := range p.Chats() {
		if contains(c.Text, substr) {
			return c, true
		}
	}
	return ChatIn{}, false
}

func contains(haystack, needle string) bool {
	return len(needle) == 0 || (len(haystack) >= len(needle) && indexOf(haystack, needle) >= 0)
}

func indexOf(haystack, needle string) int {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return i
		}
	}
	return -1
}

// WaitUser blocks until a name appears on the roster.
func (p *Peer) WaitUser(name string, within time.Duration) WireUser {
	p.t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if u, ok := p.UserNamed(name); ok {
			return u
		}
		time.Sleep(25 * time.Millisecond)
	}
	p.t.Fatalf("browserpeer %s: %q never appeared on the roster within %s", p.Name, name, within)
	return WireUser{}
}

// WaitGone blocks until a name leaves the roster.
func (p *Peer) WaitGone(name string, within time.Duration) {
	p.t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if !p.HasUser(name) {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	p.t.Fatalf("browserpeer %s: %q was still on the roster after %s", p.Name, name, within)
}

// Inbound returns the payloads received on a slot so far, oldest first.
func (p *Peer) Inbound(slot int) [][]byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out [][]byte
	for _, f := range p.order {
		if f.Slot == slot {
			out = append(out, f.Payload)
		}
	}
	return out
}

// SlotsSeen reports which slots have received anything at all.
func (p *Peer) SlotsSeen() []int {
	p.mu.Lock()
	defer p.mu.Unlock()
	seen := map[int]bool{}
	for _, f := range p.order {
		seen[f.Slot] = true
	}
	var out []int
	for s := range seen {
		out = append(out, s)
	}
	sort.Ints(out)
	return out
}

// SlotOf reports which slot a speaker's audio is arriving on now, or -1 if that
// speaker has not been heard yet.
//
// Newest frame wins, not oldest. A speaker can be moved: when more people talk than
// there are slots, the gateway reassigns one, and the slot a speaker used
// twenty seconds ago says nothing about where its audio is going now. Scanning
// forward through the log returns that stale answer, and every count taken against
// it then measures history rather than the present.
//
// This is the same rule AwaitAudio uses, deliberately: a test that gets a
// different answer from the two would disagree with itself about where a speaker
// is.
func (p *Peer) SlotOf(from byte) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	for i := len(p.order) - 1; i >= 0; i-- {
		if id, ok := frameID(p.order[i].Payload); ok && id == from {
			return p.order[i].Slot
		}
	}
	return -1
}

// WaitInbound collects at least want payloads from a slot, then returns.
//
// It returns as soon as it has enough, rather than waiting for silence: a
// continuous stream never goes quiet, so a "wait for a lull" implementation would
// sit out the whole deadline on the one case that matters most. It also returns
// early on a genuine lull, so a caller can ask for 200 frames as a best effort
// without hanging when a speaker stops talking.
func (p *Peer) WaitInbound(slot int, want int, within time.Duration) [][]byte {
	p.t.Helper()
	p.mu.Lock()
	ch, ok := p.inbound[slot]
	p.mu.Unlock()
	if !ok {
		p.t.Fatalf("browserpeer %s: no slot %d; the client offered %d", p.Name, slot, p.opt.Slots)
	}

	deadline := time.After(within)
	var out [][]byte
	for {
		select {
		case payload := <-ch:
			out = append(out, payload)
			if len(out) >= want {
				return out
			}
		case <-time.After(200 * time.Millisecond):
			// A quiet gap: what has arrived is what there is. Audio is bursty and
			// a peer may legitimately have stopped talking.
			if len(out) > 0 {
				return out
			}
		case <-deadline:
			return out
		}
	}
}

// AwaitAudio blocks until a payload from the expected speaker arrives on any
// slot, and returns the slot it arrived on.
//
// This is the assertion the whole suite is built around: *that speaker's* bytes
// arriving from the server, on a stream of its own.
func (p *Peer) AwaitAudio(from byte, within time.Duration) (slot int, payload []byte) {
	p.t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		p.mu.Lock()
		// Drain the ordered log: it is the only place a payload's slot is
		// recorded, and reading it newest-first keeps the assertion current.
		var newest slotFrame
		var found bool
		for i := len(p.order) - 1; i >= 0; i-- {
			if id, ok := frameID(p.order[i].Payload); ok && id == from {
				newest = p.order[i]
				found = true
				break
			}
		}
		p.mu.Unlock()
		if found {
			return newest.Slot, newest.Payload
		}
		select {
		case <-p.closed:
		case <-time.After(25 * time.Millisecond):
		}
	}
	p.t.Fatalf("browserpeer %s: no audio from peer %s within %s; slots seen %v",
		p.Name, string(rune('A'+from%26)), within, p.SlotsSeen())
	return 0, nil
}

// CountAudioFrom counts payloads on a slot that came from the given speaker,
// which is how a test proves two speakers are not sharing one stream.
func (p *Peer) CountAudioFrom(slot int, from byte) int {
	var n int
	for _, payload := range p.Inbound(slot) {
		if id, ok := frameID(payload); ok && id == from {
			n++
		}
	}
	return n
}

// Close tears the peer down the way a browser tab closing would.
func (p *Peer) Close() {
	p.closeOnce.Do(func() {
		if p.ws != nil {
			_ = p.ws.Close()
		}
		if p.pc != nil {
			_ = p.pc.Close()
		}
		close(p.closed)
	})
}

// frameID is set alongside SetFrameFunc so AwaitAudio can recognise payloads.
var frameID func(payload []byte) (byte, bool)

// SetFrameIDFunc installs the recogniser AwaitAudio uses.
func SetFrameIDFunc(fn func(payload []byte) (byte, bool)) { frameID = fn }

func describe(msg *serverMessage) string {
	data, _ := json.Marshal(msg)
	return truncate(data)
}

func truncate(data []byte) string {
	const max = 200
	if len(data) <= max {
		return string(data)
	}
	return string(data[:max]) + "..."
}

// atomic64 is a tiny counter. Peer has real contention on the send path from the
// audio clock, so this cannot be a plain int.
type atomic64 struct {
	mu sync.Mutex
	n  uint64
}

func (a *atomic64) add(d uint64) uint64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.n += d
	return a.n
}

func (a *atomic64) load() uint64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.n
}

// Sessions reports the session ids on the peer's current roster, for a failure
// message where the mismatch is about which user is who.
func (p *Peer) Sessions() []uint32 {
	var out []uint32
	for _, u := range p.Users() {
		out = append(out, u.Session)
	}
	return out
}

// Seen lists the message types this peer has received, in order, for a failure
// message about a missing one.
func (p *Peer) Seen() string { return p.seen() }

// AllChannels returns the channel tree as the browser received it.
func (p *Peer) AllChannels() []WireChannel {
	if msg := p.Latest(MsgWelcome); msg != nil && len(msg.Channels) > 0 {
		return msg.Channels
	}
	if msg := p.Latest(MsgRoster); msg != nil && msg.Roster != nil {
		return msg.Roster.Channels
	}
	return nil
}

// ExpectNoNewAudioFrom asserts no *further* audio arrives from a speaker within a
// window, given a baseline count.
//
// The baseline is the whole point. Audio is continuous, so a cumulative count
// includes everything heard before the isolation began; asserting on it would fail
// on the speaker the listener was legitimately hearing a moment earlier, and
// asserting on the latest snapshot alone would pass on the very first poll before
// anything could have arrived.
func (p *Peer) ExpectNoNewAudioFrom(from byte, baseline int, within time.Duration) {
	p.t.Helper()
	time.Sleep(within)
	if got := p.AudioCount(from); got > baseline {
		p.t.Errorf("received %d new frames from speaker %s, which should have been inaudible",
			got-baseline, string(rune('A'+from%26)))
	}
}

// SettledFrom returns the audio count for a speaker once it has stopped changing,
// or the count after the deadline.
//
// Scoping changes are not instantaneous. Murmur has to notice the user moved, stop
// relaying the old channel and drain what is already in flight, so a count taken
// straight after the move still includes packets sent on the strength of the old
// subscription. Waiting for quiescence separates "still arriving" from "draining",
// which is the difference between a leak and a two-second tail.
func (p *Peer) SettledFrom(from byte, within time.Duration) int {
	p.t.Helper()
	const stable = 500 * time.Millisecond
	deadline := time.Now().Add(within)

	last := p.AudioCount(from)
	since := time.Now()
	for time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		got := p.AudioCount(from)
		if got != last {
			last = got
			since = time.Now()
			continue
		}
		if time.Since(since) >= stable {
			return got
		}
	}
	return p.AudioCount(from)
}

// AudioCount reports how many frames from a speaker have been received on the slot
// that speaker arrived on.
//
// Callers comparing over time want the total, not the delta: ExpectNoAudioFrom
// cannot tell "no new frames" from "no frames ever" without a baseline, and a
// baseline read after the fact is the easiest thing to get wrong.
func (p *Peer) AudioCount(from byte) int {
	slot := p.SlotOf(from)
	if slot < 0 {
		return 0
	}
	return p.CountAudioFrom(slot, from)
}
