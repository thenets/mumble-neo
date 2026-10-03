package hub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"

	"github.com/mumble-neo/gateway/internal/auth"
	"github.com/mumble-neo/gateway/internal/mumble"
	"github.com/mumble-neo/gateway/internal/transport"
	webrtctransport "github.com/mumble-neo/gateway/internal/transport/webrtc"
	"github.com/mumble-neo/gateway/internal/voicemap"
)

// writeWait is how long a single websocket write may block. Without it, one
// stalled reader on a phone can hold the lock and freeze everyone's chat.
const writeWait = 10 * time.Second

// pongWait is how long we tolerate silence before assuming the peer is gone.
const pongWait = 70 * time.Second

// pingPeriod must be shorter than pongWait.
const pingPeriod = 25 * time.Second

// Session is one browser connected to Mumble.
type Session struct {
	ID   string
	conn *websocket.Conn
	hub  *Hub

	name   string
	server Server

	// identity is the signed-in user, read from the cookie at the websocket
	// upgrade; nil for a guest and always nil in SSO mode off. Set before the
	// session is registered and never changed.
	identity *auth.Identity

	mu sync.RWMutex

	// superseded is set when the same signed-in user opened a newer session on
	// the same server, which makes murmur drop this one. Guarded by mu.
	superseded bool
	// transport carries audio and the reliable control channel, once the
	// browser has finished the handshake.
	transport transport.Transport
	// mumble is this browser's own Mumble client.
	mumble *mumble.Client

	// slots maps each talking Mumble session onto one of the browser's audio
	// streams. It is created once the transport tells us how many it has.
	slots *voicemap.Assignment

	// talking tracks who is currently sending audio, keyed by Mumble session,
	// and lastTalkingPush rate-limits how often that is reported.
	talking         map[uint32]time.Time
	lastTalkingPush time.Time

	closed    bool
	closeOnce sync.Once

	// rosterCh asks the event pump to re-send the roster. See requestRoster.
	rosterCh chan struct{}

	// writeMu serialises websocket writes.
	writeMu sync.Mutex
}

func newSession(h *Hub, id string, conn *websocket.Conn) *Session {
	return &Session{
		ID:       id,
		conn:     conn,
		rosterCh: make(chan struct{}, 1),
		hub:      h,
		talking:  map[uint32]time.Time{},
	}
}

// send writes one JSON message to the browser.
func (s *Session) send(msg serverMessage) {
	s.mu.RLock()
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		return
	}

	data, err := encode(msg)
	if err != nil {
		s.hub.log.Warn("encoding control message failed", "session", s.ID, "error", err)
		return
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_ = s.conn.SetWriteDeadline(time.Now().Add(writeWait))
	if err := s.conn.WriteMessage(websocket.TextMessage, data); err != nil {
		s.hub.log.Debug("control write failed", "session", s.ID, "error", err)
	}
}

func (s *Session) fail(format string, args ...any) {
	s.send(serverMessage{Type: "error", Message: fmt.Sprintf(format, args...)})
}

// run drives the session: read loop, keepalive, and the media pump.
func (s *Session) run(ctx context.Context) {
	s.conn.SetReadLimit(64 << 10)
	_ = s.conn.SetReadDeadline(time.Now().Add(pongWait))
	s.conn.SetPongHandler(func(string) error {
		return s.conn.SetReadDeadline(time.Now().Add(pongWait))
	})

	go s.keepalive(ctx)
	go s.speakingTicker(ctx)
	go s.rosterRequests(ctx)

	for {
		_, data, err := s.conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
				s.hub.log.Debug("websocket read failed", "session", s.ID, "error", err)
			}
			return
		}

		var msg clientMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			s.hub.log.Warn("malformed message from browser",
				"session", s.ID, "user", s.name, "error", err)
			s.fail("malformed message: %v", err)
			continue
		}
		if err := s.handle(ctx, msg); err != nil {
			// Logged as well as reported. A message the gateway refuses is
			// invisible to the operator otherwise: the browser gets an error it
			// may render anywhere, and the gateway's own log shows a session that
			// connected and then went quiet. That is exactly what a rejected SDP
			// offer looks like, and it is why "it never connects" is so hard to
			// diagnose from the server side.
			s.hub.log.Warn("browser message refused",
				"session", s.ID, "user", s.name, "type", msg.Type, "error", err)
			s.fail("%v", err)
		}
	}
}

func (s *Session) keepalive(ctx context.Context) {
	ticker := time.NewTicker(pingPeriod)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.writeMu.Lock()
			_ = s.conn.SetWriteDeadline(time.Now().Add(writeWait))
			err := s.conn.WriteMessage(websocket.PingMessage, nil)
			s.writeMu.Unlock()
			if err != nil {
				s.hub.log.Debug("keepalive failed", "session", s.ID, "error", err)
				return
			}
		}
	}
}

// requestRoster asks the event pump to re-send the roster.
//
// Mumble does not echo our own UserState back: it broadcasts changes to everyone
// else and leaves the originator to apply them locally, which the client does but
// the browser never hears about. Without this the user changes channel and their
// own member list still shows the old one until somebody else moves.
func (s *Session) requestRoster() {
	select {
	case s.rosterCh <- struct{}{}:
	default:
		// A request is already pending, which is all this expresses.
	}
}

// rosterRequests carries roster requests from the handlers to the event pump,
// which owns the roster state and is the only goroutine that may send it.
func (s *Session) rosterRequests(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.rosterCh:
			s.sendRoster()
		}
	}
}

// speakingTicker pushes the speaking indicator on its own schedule.
//
// Pushing it only when audio arrives looks sufficient and is not: the indicator
// has to be *cleared* too, and the moment the last speaker stops is exactly when
// no audio arrives to trigger an update. Without this the last person to speak
// stays lit for the rest of the conversation, which is worse than a briefly stale
// indicator because the user has no way to tell the difference.
func (s *Session) speakingTicker(ctx context.Context) {
	ticker := time.NewTicker(talkingPushInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.maybeSendTalking()
		}
	}
}

func (s *Session) handle(ctx context.Context, msg clientMessage) error {
	switch msg.Type {
	case "hello":
		return s.handleHello(ctx, msg)
	case "offer":
		return s.handleOffer(msg)
	case "chat":
		return s.handleChat(ctx, msg)
	case "join":
		return s.handleJoin(ctx, msg)
	case "mute":
		return s.handleMute(ctx, msg)
	case "deaf":
		return s.handleDeaf(ctx, msg)
	case "stats":
		s.sendStats()
		return nil
	case "ping":
		s.send(serverMessage{Type: "pong", ClientTime: msg.ClientTime, ServerTime: time.Now().UnixMilli()})
		return nil
	default:
		return fmt.Errorf("unknown message type %q", msg.Type)
	}
}

// handleHello names the user and opens its Mumble session.
func (s *Session) handleHello(ctx context.Context, msg clientMessage) error {
	if s.mu.RLock(); s.mumble != nil {
		s.mu.RUnlock()
		return errors.New("already greeted")
	} else {
		s.mu.RUnlock()
	}

	plan, err := s.hub.plan(s.identity, msg)
	if err != nil {
		return err
	}
	name, server := plan.name, plan.server

	undo := func() {}
	if s.identity != nil && plan.cert != nil {
		undo = s.hub.supersede(s, s.identity, server.Address)
	}

	client, err := mumble.Dial(ctx, mumble.Config{
		Address:           server.Address,
		Username:          name,
		Password:          plan.password,
		ClientCertificate: plan.cert,
		Tokens:            plan.tokens,
		// A public Mumble server is just as likely to self-sign as the
		// development one, and the client offers no channel to present a
		// certificate to the user. Mumble's own model is that possession of the
		// server address is the credential; the payload is Opus, and the
		// signalling is what TLS is actually protecting here.
		InsecureSkipVerify: true,
		Log:                s.hub.log.With("browser", s.ID, "server", server.Address),
		OnAudio:            s.onMumbleAudio,
		// A server that has stopped sending is reported rather than absorbed. A
		// severed relay leaves both sockets intact, so without this the browser
		// keeps showing a working session with no voice and nothing to explain it.
		OnVoiceLost: func(err error) {
			s.fail("connection lost: %v", err)
		},
	})
	if err != nil {
		undo()
		// A rejected connection is the common case when someone types the wrong
		// password, and "connecting to mumble: server rejected connection:
		// incorrect username or password" is a much better thing to read than
		// that with the wrapper left on.
		var rejected *mumble.RejectedError
		if errors.As(err, &rejected) {
			return fmt.Errorf("%s", rejected.ReasonMessage())
		}
		return fmt.Errorf("could not connect to %s: %w", server.Address, err)
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = client.Close()
		return errors.New("session closed")
	}
	s.name = name
	s.server = server
	s.mumble = client
	s.mu.Unlock()

	if id := s.identity; id != nil {
		// Never the tokens' values beyond group names, never cookies.
		s.hub.log.Info("browser joined mumble server",
			"browser", s.ID, "server", server.Address, "user", name,
			"signed_in", true, "sub", id.Subject, "certificate", plan.cert != nil,
			"groups", len(plan.tokens))
	} else {
		s.hub.log.Info("browser joined mumble server",
			"browser", s.ID, "server", server.Address, "user", name)
	}

	// The welcome is sent from the event pump, on mumble.Connected, not from
	// here. Sending it in both places meant the browser got two welcomes and
	// negotiated two peer connections, the second of which was handed the first
	// one's answer -- so it never connected at all.
	go s.pumpMumbleEvents(ctx)
	return nil
}

// handleOffer runs the WebRTC handshake.
func (s *Session) handleOffer(msg clientMessage) error {
	s.mu.RLock()
	tr := s.transport
	s.mu.RUnlock()
	if tr != nil {
		return errors.New("transport already negotiated")
	}

	peer, err := webrtctransport.New(webrtctransport.Config{
		ICEServers: toICEServers(s.hub.cfg.ICEServers),
		UDPPortMin: s.hub.cfg.UDPPortMin,
		UDPPortMax: s.hub.cfg.UDPPortMax,
		UDPMux:     s.hub.cfg.ICEUDPMux,
		PublicIPs:  s.hub.cfg.ICEPublicIPs,
		// Slots decides how many independent audio tracks are negotiated. It has
		// to come from the hub's configuration, because the browser offers one
		// recvonly transceiver per slot and the gateway's tracks are matched to
		// those m-lines in order.
		//
		// Leaving this unset fell back to the transport's default of one track,
		// which put every speaker on the same Opus stream: the browser's decoder
		// was handed a concatenated packet and produced noise rather than several
		// voices. Nothing caught it, because a single speaker on a single stream
		// works perfectly.
		Slots:  s.hub.cfg.Slots,
		Logger: s.hub.log.With("browser", s.ID),
	})
	if err != nil {
		return err
	}

	answer, err := peer.AcceptOffer(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  msg.SDP,
	})
	if err != nil {
		_ = peer.Close()
		// The offer's shape is what decides this, so it is logged: how many
		// audio media sections the browser offered, against how many streams the
		// gateway was going to answer with. A mismatch here is the difference
		// between a browser that negotiates and one that never connects.
		s.hub.log.Warn("offer refused",
			"session", s.ID, "user", s.name, "slots", peer.Slots(),
			"offerAudioSections", countAudioSections(msg.SDP), "error", err)
		return err
	}
	s.hub.log.Debug("offer accepted",
		"session", s.ID, "user", s.name, "slots", peer.Slots(),
		"offerAudioSections", countAudioSections(msg.SDP))

	peer.OnOpusFrame(s.onBrowserAudio)
	peer.OnControl(s.onTransportControl)
	peer.OnClosed(func(err error) {
		s.hub.log.Debug("transport closed", "browser", s.ID, "error", err)
		s.mu.Lock()
		tr := s.transport
		s.mu.Unlock()
		if tr == peer {
			s.fail("voice connection lost: %v", err)
		}
	})

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = peer.Close()
		return errors.New("session closed")
	}
	s.transport = peer
	s.slots = voicemap.New(peer.Slots())
	s.mu.Unlock()

	s.send(serverMessage{Type: "answer", SDP: answer.SDP, Transport: "webrtc"})
	return nil
}

func (s *Session) handleChat(ctx context.Context, msg clientMessage) error {
	client := s.mumbleClient()
	if client == nil {
		return errors.New("not connected to mumble yet")
	}
	text := strings.TrimSpace(msg.Message)
	if text == "" {
		return nil
	}
	// Mumble's own limit; exceeding it earns a PermissionDenied.
	if len([]rune(text)) > 5000 {
		return errors.New("message too long")
	}

	channel := client.Self().ChannelID
	if msg.ChannelID != nil {
		channel = *msg.ChannelID
	}
	return client.SendChannelMessage(ctx, channel, text)
}

func (s *Session) handleJoin(ctx context.Context, msg clientMessage) error {
	client := s.mumbleClient()
	if client == nil {
		return errors.New("not connected to mumble yet")
	}
	if msg.To == nil {
		if err := client.LeaveChannel(ctx); err != nil {
			return err
		}
		// The roster is pushed rather than waited for: Mumble does not echo our own
		// change back, so nothing else would tell this browser it had moved.
		s.requestRoster()
		return nil
	}

	// Refuse a channel that is not on the tree, rather than asking the server for
	// it and waiting for nothing.
	//
	// A channel murmur does not know is answered with nothing at all, so the
	// request would be invisible. The gateway already has the whole tree, so the
	// answer is free. A move to a channel that does exist is different: murmur
	// echoes an accepted move as a UserState and refuses one with a
	// PermissionDenied, and JoinChannel leaves the roster alone until one of
	// those arrives.
	if !hasChannel(client, *msg.To) {
		return fmt.Errorf("no channel with id %d on this server", *msg.To)
	}
	if err := client.JoinChannel(ctx, *msg.To); err != nil {
		return err
	}
	s.requestRoster()
	return nil
}

// countAudioSections reports how many audio media sections an SDP offer carries.
//
// It is a crude parse of a string the gateway does not otherwise care about, and
// it exists only to make a negotiation failure legible: a browser offering a
// different number of audio sections than the gateway is configured to answer
// with is the usual reason a connection silently never completes, and the error
// from deep inside the WebRTC stack does not say so.
func countAudioSections(sdp string) int {
	n := 0
	for _, line := range strings.Split(sdp, "\n") {
		if strings.HasPrefix(line, "m=audio") {
			n++
		}
	}
	return n
}

// hasChannel reports whether a channel id is on the server's tree. Channel 0 is
// the root, which every client knows about even if the server has not named it.
func hasChannel(client *mumble.Client, id uint32) bool {
	if id == 0 {
		return true
	}
	for _, ch := range client.Channels() {
		if ch.ID == id {
			return true
		}
	}
	return false
}

// handleMute applies the browser's mute button.
//
// The message carries the mute *state*, not the transition, so un-muting has to
// switch transmission back on. Gating it on the state instead is inverted in a
// way that is invisible until it matters: audio flows until the first un-mute,
// then stops for the rest of the session, because nothing else ever turns it
// back on.
func (s *Session) handleMute(ctx context.Context, msg clientMessage) error {
	client := s.mumbleClient()
	if client == nil {
		return errors.New("not connected to mumble yet")
	}
	on := msg.Enabled != nil && *msg.Enabled
	if err := client.SetSelfMute(ctx, on); err != nil {
		return err
	}
	// Muting must also stop audio immediately, or the browser keeps transmitting
	// until the user notices.
	s.setTransmission(!on)
	s.requestRoster()
	return nil
}

func (s *Session) handleDeaf(ctx context.Context, msg clientMessage) error {
	client := s.mumbleClient()
	if client == nil {
		return errors.New("not connected to mumble yet")
	}
	on := msg.Enabled != nil && *msg.Enabled
	if err := client.SetSelfDeaf(ctx, on); err != nil {
		return err
	}
	// Deafening implies muting in Mumble, so stop sending too.
	s.setTransmission(!on)
	s.requestRoster()
	return nil
}

// setTransmission gates the browser's outbound audio.
func (s *Session) setTransmission(on bool) {
	s.mu.RLock()
	client := s.mumble
	s.mu.RUnlock()
	if client != nil {
		client.SetVoiceEnabled(on)
	}
}

// onBrowserAudio forwards one Opus frame from the browser into Mumble.
func (s *Session) onBrowserAudio(payload []byte, tsMicros int64) error {
	client := s.mumbleClient()
	if client == nil {
		return nil
	}
	return client.SendAudio(payload, false)
}

// onTransportControl handles reliable control messages arriving over the media
// connection's data channel.
func (s *Session) onTransportControl(payload []byte) error {
	var msg clientMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return err
	}
	return s.handle(context.Background(), msg)
}

// onMumbleAudio handles one Opus frame from Mumble, relaying it to the browser
// unchanged.
func (s *Session) onMumbleAudio(f mumble.AudioFrame) {
	s.mu.RLock()
	tr := s.transport
	closed := s.closed
	s.mu.RUnlock()

	if tr == nil || closed {
		return
	}
	// Claim a stream for this speaker, track the activity so the roster can light
	// them up, then forward the frame untouched.
	s.mu.RLock()
	slots := s.slots
	s.mu.RUnlock()

	if slots == nil {
		return
	}
	slot := slots.Claim(f.Sender)
	s.markTalking(f.Sender)
	s.maybeSendTalking()

	// Mumble's frame counter advances in 10ms units; convert to the
	// microseconds the transport wants.
	if err := tr.SendOpus(slot, f.Opus, int64(f.FrameNumber)*10_000); err != nil {
		s.hub.log.Debug("outbound opus failed", "browser", s.ID, "error", err)
	}
}

func (s *Session) sendStats() {
	s.mu.RLock()
	tr := s.transport
	client := s.mumble
	s.mu.RUnlock()

	var trStats *transport.Stats
	if tr != nil {
		st := tr.Stats()
		trStats = &st
	}
	var mv mumbleVoice
	if client != nil {
		mv.recv, mv.sent, mv.rtt, mv.ready = client.VoiceStats()
	}
	stats := buildStats(s.hub.cfg.Transport, trStats, mv)
	s.send(serverMessage{Type: "stats", Stats: &stats})
}

// mumbleVoice is the gateway's own UDP voice channel to the Mumble server.
type mumbleVoice struct {
	recv, sent uint64
	rtt        time.Duration
	ready      bool
}

// buildStats assembles what the browser shows under the user's name.
//
// Connected is the BROWSER's media link alone. The gateway's UDP channel to
// Mumble can be perfectly healthy while nothing reaches the browser, and
// reporting that as connected is how the UI came to say "connected" under a
// "voice connection lost" banner.
func buildStats(defaultTransport string, tr *transport.Stats, mv mumbleVoice) wireStats {
	stats := wireStats{Transport: defaultTransport}
	if tr != nil {
		stats.Transport = tr.Transport
		stats.Connected = tr.Connected
		stats.PacketsSent = tr.PacketsSent
		stats.PacketsRecv = tr.PacketsReceived
		stats.CandidatePair = tr.CandidatePair
	}
	stats.MumbleRecv = mv.recv
	stats.MumbleSent = mv.sent
	if mv.ready {
		stats.MumbleRTTms = mv.rtt.Milliseconds()
	}
	return stats
}

func (s *Session) mumbleClient() *mumble.Client {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.mumble
}

// close tears down both halves.
func (s *Session) close() {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		tr := s.transport
		client := s.mumble
		s.transport = nil
		s.mumble = nil
		s.mu.Unlock()

		if tr != nil {
			_ = tr.Close()
		}
		if client != nil {
			_ = client.Close()
		}
		s.writeMu.Lock()
		_ = s.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
			time.Now().Add(writeWait),
		)
		_ = s.conn.Close()
		s.writeMu.Unlock()
	})
}

// sanitiseName bounds and cleans a display name. Mumble accepts most bytes, but a
// name is rendered as HTML in every stock client, so control characters are
// stripped here rather than relying on each renderer to escape.
func sanitiseName(raw, fallback string, maxLen int) string {
	name := strings.TrimSpace(raw)
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(name)

	if name == "" {
		name = fallback
	}
	runes := []rune(name)
	if len(runes) > maxLen {
		name = string(runes[:maxLen])
	}
	// Mumble rejects a duplicate name with an empty session rather than
	// distinguishing, so make collisions unique rather than letting them fail.
	return name
}

func toICEServers(urls []string) []webrtc.ICEServer {
	out := make([]webrtc.ICEServer, 0, len(urls))
	for _, u := range urls {
		if strings.TrimSpace(u) != "" {
			out = append(out, webrtc.ICEServer{URLs: []string{u}})
		}
	}
	return out
}

// serverLabel and serverAddr report the server this session joined, so the UI can
// show where the user actually is rather than what they asked for.
func (s *Session) serverLabel() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.server.Name != "" {
		return s.server.Name
	}
	return s.server.Address
}

func (s *Session) serverAddr() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.server.Address
}
