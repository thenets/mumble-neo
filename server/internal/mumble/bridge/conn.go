package bridge

import (
	"context"
	"crypto/ecdsa"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/mumble/cryptstate"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport"
)

// Timing of a classic connection.
const (
	// tlsTimeout bounds the TLS handshake; authTimeout the Version and
	// Authenticate that follow it; joinTimeout the neo join.
	tlsTimeout  = 10 * time.Second
	authTimeout = 15 * time.Second
	joinTimeout = 15 * time.Second
	// ClassicTimeout drops a classic client that sent nothing over TCP for
	// this long. Mumble clients send a TCP Ping every 5 s whatever the UDP
	// state; 30 s is murmur's default timeout.
	ClassicTimeout = 30 * time.Second
	// writeTimeout bounds one TCP write to a classic client: one that
	// stops reading is dropped rather than stalling its neo session.
	writeTimeout = 10 * time.Second
	// neoPingEvery keeps the neo session alive: the session layer removes
	// a session that sends no control message for 60 s.
	neoPingEvery = 15 * time.Second
	// tickEvery runs the e2ee client's timers.
	tickEvery = 50 * time.Millisecond
	// resyncAfter: ask a client for its encrypt IV once its UDP packets
	// failed to decrypt for this long, at most this often (murmur's 5 s).
	resyncAfter = 5 * time.Second
	// maxClassicFrame is the largest control frame accepted from a classic
	// client (a text message with an inline image is the big one).
	maxClassicFrame = 1 << 20
	// pendingTTL forgets requests whose Result never came.
	pendingTTL = time.Minute
)

// codecAlphaCELT is CodecVersion.alpha as murmur sends it (CELT 0.7.0's
// bitstream version, 0x8000000b); modern clients only look at opus.
const codecAlphaCELT = -2147483637

// conn is one classic Mumble connection and the neo session that serves it.
type conn struct {
	g      *Gateway
	nc     *tls.Conn
	r      *mumblewire.Reader
	w      *mumblewire.Writer
	remote netip.AddrPort
	log    *slog.Logger

	ctx    context.Context
	cancel context.CancelFunc
	once   sync.Once
	wg     sync.WaitGroup

	// Set by the handshake, read-only after.
	version  mumblewire.Version
	format   mumblewire.Format
	hasCert  bool
	username string
	neo      *neoConn
	e2       *e2eeclient.Client
	session  uint32
	// reencBps is the normaliser's bitrate ceiling, from the server's
	// max_bandwidth (which an admin can change at run time).
	reencBps atomic.Int64

	cryptMu     sync.Mutex
	crypt       *cryptstate.CryptState
	lastRequest time.Time // last resync request sent

	udpMu   sync.Mutex
	udpAddr netip.AddrPort // the client's learnt UDP address (zero: none)
	tunnel  bool           // send voice over the TCP tunnel

	mu      sync.Mutex
	links   map[uint32][]uint32 // channel links, for Mumble's full links lists
	pending map[uint32]pendingReq

	rxMu sync.Mutex
	rx   map[uint32]*rxSender // voice to the classic client, by sender

	voiceIn chan voiceIn

	tcpIn, udpIn atomic.Uint32
}

// pendingReq is one of the bridge's own neo requests awaiting its Result,
// so a refusal becomes a PermissionDenied naming what was refused.
type pendingReq struct {
	at   time.Time
	name string
}

// serveConn runs one classic connection to its end.
func (g *Gateway) serveConn(nc net.Conn, remote netip.AddrPort) {
	c := &conn{
		g:       g,
		remote:  remote,
		log:     g.log.With("remote", remote.String()),
		links:   map[uint32][]uint32{},
		pending: map[uint32]pendingReq{},
		rx:      map[uint32]*rxSender{},
		voiceIn: make(chan voiceIn, 64),
	}
	c.ctx, c.cancel = context.WithCancel(g.ctx)
	c.nc = tls.Server(nc, g.tlsCfg)
	authed := false
	defer func() {
		if !authed {
			g.unauth.Add(-1)
		}
	}()
	if !g.track(c) {
		nc.Close()
		return
	}
	defer g.untrack(c)
	defer c.close("")

	err := c.handshake()
	if err != nil {
		c.log.Debug("classic handshake failed", "err", err)
		return
	}
	authed = true
	g.unauth.Add(-1)
	c.log.Info("classic Mumble client joined", "session", c.session, "name", c.username,
		"version", c.version.String(), "udp_format", c.format.String(), "certificate", c.hasCert)
	c.run()
}

// close ends both sides (idempotent). reason is logged.
func (c *conn) close(reason string) {
	c.once.Do(func() {
		if reason != "" {
			c.log.Info("classic connection closed", "reason", reason)
		}
		c.cancel() // also ends the neo session (see handshake)
		_ = c.nc.Close()
		if c.g.udp != nil {
			c.g.udp.remove(c)
		}
	})
}

// deadlineWriter gives every write to the classic client a deadline.
type deadlineWriter struct{ c *tls.Conn }

func (d deadlineWriter) Write(p []byte) (int, error) {
	_ = d.c.SetWriteDeadline(time.Now().Add(writeTimeout))
	return d.c.Write(p)
}

// send writes one message to the classic client; a failure ends the
// connection.
func (c *conn) send(m proto.Message) {
	if err := c.w.WriteMessage(m); err != nil {
		c.close("write: " + err.Error())
	}
}

// ─── handshake ──────────────────────────────────────────────────────────

func (c *conn) handshake() error {
	_ = c.nc.SetDeadline(time.Now().Add(tlsTimeout))
	if err := c.nc.HandshakeContext(c.ctx); err != nil {
		return fmt.Errorf("tls: %w", err)
	}
	_ = c.nc.SetDeadline(time.Now().Add(authTimeout))
	c.w = mumblewire.NewWriter(deadlineWriter{c.nc})
	c.r = mumblewire.NewReader(c.nc)
	c.r.SetMaxFrameSize(maxClassicFrame)

	// Murmur speaks first.
	release := "mumble-neo"
	if c.g.opts.Version != "" {
		release += " " + c.g.opts.Version
	}
	if err := c.w.WriteMessage(mumblewire.VersionMessage(ServerVersion, release, "", "")); err != nil {
		return err
	}
	var vmsg *mumblepb.Version
	var auth *mumblepb.Authenticate
	for auth == nil {
		_, m, err := c.r.ReadMessage()
		if err != nil {
			return fmt.Errorf("before Authenticate: %w", err)
		}
		switch m := m.(type) {
		case *mumblepb.Version:
			vmsg = m
		case *mumblepb.Authenticate:
			auth = m
		}
	}
	c.version = mumblewire.VersionOf(vmsg)
	c.format = mumblewire.FormatFor(c.version)
	c.username = auth.GetUsername()

	key, err := c.identity()
	if err != nil {
		c.send(&mumblepb.Reject{Type: mumblepb.Reject_None.Enum(), Reason: proto.String("The server could not load your identity.")})
		return err
	}
	spki, err := identity.MarshalPublicKey(&key.PublicKey)
	if err != nil {
		return err
	}

	c.e2 = e2eeclient.New(e2eeclient.Options{
		Send: func(m *pb.ClientMessage) error { return c.neo.Send(m) },
		NewReq: func() uint32 {
			return c.neo.NextReq()
		},
		Logf: func(format string, args ...any) { c.log.Warn(fmt.Sprintf(format, args...)) },
	})
	srv, mux := transport.NewPipe(transport.PipeOptions{
		Remote:    c.remote,
		Authority: c.g.opts.Authority,
		Bridged:   true,
		Logger:    c.g.opts.Logger,
	})
	go c.g.opts.Handler.ServeSession(srv)
	// Closing the connection ends the neo session with it.
	context.AfterFunc(c.ctx, func() { _ = mux.CloseWithError(0, "") })

	clientName, clientVersion, osName := "Mumble", c.version.String(), ""
	if vmsg != nil {
		if r := vmsg.GetRelease(); r != "" {
			clientName = r
		}
		osName = strings.TrimSpace(vmsg.GetOs() + " " + vmsg.GetOsVersion())
	}
	ctx, cancel := context.WithTimeout(c.ctx, joinTimeout)
	defer cancel()
	neo, snap, err := dialNeo(ctx, mux, neoOptions{
		Key: key, SPKI: spki, Authority: c.g.opts.Authority,
		Name: c.username, Password: auth.GetPassword(), Tokens: auth.Tokens,
		ClientName: clientName, ClientVersion: clientVersion, OS: osName,
		E2eeKey: func(serverID []byte) (*pb.E2EeKey, error) { return c.e2.Announce(key, spki, serverID) },
	})
	if err != nil {
		var rj *RejectError
		if errors.As(err, &rj) {
			c.send(rejectToMumble(rj.Reject, c.hasCert))
			return fmt.Errorf("neo join refused: %s", rj.Reject.Reason)
		}
		c.send(&mumblepb.Reject{Type: mumblepb.Reject_None.Enum(), Reason: proto.String("The server could not complete the join.")})
		return fmt.Errorf("neo join: %w", err)
	}
	// The e2ee client sends through c.neo; it sends nothing before this.
	c.neo = neo

	c.crypt, err = cryptstate.New()
	if err != nil {
		return err
	}
	if c.g.udp != nil {
		// Before CryptSetup: the client pings over UDP right after it.
		c.g.udp.add(c)
	}
	_ = c.nc.SetDeadline(time.Time{})
	return c.sendSnapshot(snap)
}

// identity is the neo key for this connection: the stored one for the
// client's certificate, or a fresh one for a guest without a certificate.
func (c *conn) identity() (*ecdsa.PrivateKey, error) {
	certs := c.nc.ConnectionState().PeerCertificates
	if len(certs) == 0 || c.g.opts.Identities == nil {
		return identity.GenerateKey()
	}
	c.hasCert = true
	sum := sha1.Sum(certs[0].Raw)
	hash := hex.EncodeToString(sum[:])
	fresh, err := identity.GenerateKey()
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(fresh)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(c.ctx, 5*time.Second)
	defer cancel()
	stored, err := c.g.opts.Identities.ClassicIdentity(ctx, hash, der)
	if err != nil {
		return nil, fmt.Errorf("classic identity: %w", err)
	}
	k, err := x509.ParsePKCS8PrivateKey(stored)
	if err != nil {
		return nil, fmt.Errorf("classic identity: %w", err)
	}
	key, ok := k.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("classic identity: stored key is not ECDSA")
	}
	return key, nil
}

// sendSnapshot gives the e2ee client the neo snapshot and sends the
// classic client its equivalent, in murmur's order: CryptSetup,
// CodecVersion, the channels (parents first, then their links once every
// channel exists), the users, ServerSync, ServerConfig, SuggestConfig.
func (c *conn) sendSnapshot(sync []*pb.ServerMessage) error {
	var msgs []proto.Message
	// The UDP server already knows this connection: lock like it does.
	c.cryptMu.Lock()
	setup := &mumblepb.CryptSetup{Key: c.crypt.Key(), ClientNonce: c.crypt.DecryptIV(), ServerNonce: c.crypt.EncryptIV()}
	c.cryptMu.Unlock()
	msgs = append(msgs,
		setup,
		&mumblepb.CodecVersion{Alpha: proto.Int32(codecAlphaCELT), Beta: proto.Int32(0), PreferAlpha: proto.Bool(true), Opus: proto.Bool(true)},
	)
	var cfg *pb.ServerConfig
	var links []proto.Message
	var users []proto.Message
	var ss *pb.ServerSync
	for _, sm := range sync {
		for _, o := range c.e2.Apply(sm) {
			c.deliver(o)
		}
		switch v := sm.Msg.(type) {
		case *pb.ServerMessage_ServerConfig:
			cfg = v.ServerConfig
		case *pb.ServerMessage_ChannelState:
			ch := v.ChannelState
			c.links[ch.ChannelId] = append([]uint32(nil), ch.Links...)
			msgs = append(msgs, channelToMumble(ch, false))
			if len(ch.Links) > 0 {
				links = append(links, &mumblepb.ChannelState{ChannelId: proto.Uint32(ch.ChannelId), Links: ch.Links})
			}
		case *pb.ServerMessage_UserState:
			users = append(users, userToMumble(v.UserState))
		case *pb.ServerMessage_ServerSync:
			ss = v.ServerSync
		}
	}
	if ss == nil {
		return errors.New("neo sync without ServerSync")
	}
	c.session = ss.Session
	if cfg == nil {
		cfg = &pb.ServerConfig{}
	}
	c.reencBps.Store(int64(opusBitrateCap(cfg.MaxBandwidth)))
	msgs = append(msgs, links...)
	msgs = append(msgs, users...)
	sync2 := &mumblepb.ServerSync{
		Session:     proto.Uint32(ss.Session),
		WelcomeText: proto.String(markdownToHTML(ss.WelcomeText)),
		Permissions: proto.Uint64(ss.RootPermissions),
	}
	if bw := classicBandwidth(cfg.MaxBandwidth); bw != 0 {
		sync2.MaxBandwidth = proto.Uint32(bw)
	}
	msgs = append(msgs, sync2, serverConfigToMumble(cfg))
	if cfg.SuggestPositional || cfg.SuggestPushToTalk {
		msgs = append(msgs, &mumblepb.SuggestConfig{Positional: proto.Bool(cfg.SuggestPositional), PushToTalk: proto.Bool(cfg.SuggestPushToTalk)})
	}
	for _, m := range msgs {
		if err := c.w.WriteMessage(m); err != nil {
			return err
		}
	}
	return nil
}

func serverConfigToMumble(cfg *pb.ServerConfig) *mumblepb.ServerConfig {
	m := &mumblepb.ServerConfig{
		AllowHtml:     proto.Bool(true),
		MessageLength: proto.Uint32(cfg.TextMessageLength),
		// Inline images are not bridged (neo carries no HTML), so a
		// message with one is no longer than any other.
		ImageMessageLength: proto.Uint32(cfg.TextMessageLength),
		MaxUsers:           proto.Uint32(cfg.MaxUsers),
		RecordingAllowed:   proto.Bool(cfg.AllowRecording),
	}
	if bw := classicBandwidth(cfg.MaxBandwidth); bw != 0 {
		m.MaxBandwidth = proto.Uint32(bw)
	}
	return m
}

// ─── running ────────────────────────────────────────────────────────────

// run serves an admitted connection until either side ends.
func (c *conn) run() {
	c.wg.Go(c.neoLoop)
	c.wg.Go(c.datagramLoop)
	c.wg.Go(c.uniLoop)
	c.wg.Go(c.voiceLoop)
	c.wg.Go(c.timers)
	c.classicLoop()
	c.close("")
	c.wg.Wait()
	c.e2.Reset()
}

// classicLoop reads the classic client's control messages.
func (c *conn) classicLoop() {
	for {
		_ = c.nc.SetReadDeadline(time.Now().Add(ClassicTimeout))
		t, m, err := c.r.ReadMessage()
		if err != nil {
			var ne net.Error
			switch {
			case c.ctx.Err() != nil:
			case errors.As(err, &ne) && ne.Timeout():
				c.close("classic client timed out")
			default:
				c.close("classic client disconnected")
			}
			return
		}
		if m == nil {
			continue // a message type this server does not know
		}
		c.fromClassic(t, m)
		if c.ctx.Err() != nil {
			return
		}
	}
}

// neoLoop reads the neo session's control messages.
func (c *conn) neoLoop() {
	for {
		sm, err := c.neo.Read()
		if err != nil {
			c.close("neo session ended")
			return
		}
		for _, o := range c.e2.Apply(sm) {
			c.deliver(o)
		}
		c.fromNeo(sm)
	}
}

// timers runs the e2ee client's timers and keeps the neo session alive.
func (c *conn) timers() {
	tick := time.NewTicker(tickEvery)
	defer tick.Stop()
	ping := time.NewTicker(neoPingEvery)
	defer ping.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-tick.C:
			c.e2.Tick()
		case now := <-ping.C:
			_, err := c.neo.Request(&pb.ClientMessage{Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{ClientTimeUs: uint64(now.UnixMicro())}}})
			if err != nil {
				c.close("neo ping: " + err.Error())
				return
			}
			c.mu.Lock()
			for req, p := range c.pending {
				if now.Sub(p.at) > pendingTTL {
					delete(c.pending, req)
				}
			}
			c.mu.Unlock()
		}
	}
}

// request sends a neo request whose refusal the classic client should
// hear about; name is what a ChannelName or UserName denial shows.
func (c *conn) request(m *pb.ClientMessage, name string) {
	req := c.neo.NextReq()
	m.Req = req
	c.mu.Lock()
	c.pending[req] = pendingReq{at: time.Now(), name: name}
	c.mu.Unlock()
	if err := c.neo.Send(m); err != nil {
		c.close("neo send: " + err.Error())
	}
}

// ─── neo → classic ──────────────────────────────────────────────────────

func (c *conn) fromNeo(sm *pb.ServerMessage) {
	switch v := sm.Msg.(type) {
	case *pb.ServerMessage_ChannelState:
		ch := v.ChannelState
		c.mu.Lock()
		l := c.links[ch.ChannelId]
		if ch.Links != nil {
			l = append([]uint32(nil), ch.Links...)
		}
		for _, id := range ch.LinksAdd {
			l = appendUnique(l, id)
		}
		for _, id := range ch.LinksRemove {
			l = removeID(l, id)
		}
		c.links[ch.ChannelId] = l
		c.mu.Unlock()
		c.send(channelToMumble(ch, true))
	case *pb.ServerMessage_ChannelRemoved:
		c.mu.Lock()
		delete(c.links, v.ChannelRemoved.ChannelId)
		c.mu.Unlock()
		c.send(&mumblepb.ChannelRemove{ChannelId: proto.Uint32(v.ChannelRemoved.ChannelId)})
	case *pb.ServerMessage_UserState:
		c.send(userToMumble(v.UserState))
	case *pb.ServerMessage_UserRemoved:
		r := v.UserRemoved
		self := r.Session == c.session
		// Murmur tells a client it was removed only for a kick or ban
		// (the client shows who did it and why); for anything else the
		// connection just ends, and the client reconnects.
		kicked := r.Reason == pb.RemoveReason_REMOVE_REASON_KICKED || r.Reason == pb.RemoveReason_REMOVE_REASON_BANNED
		if !self || kicked {
			c.send(userRemovedToMumble(r))
		}
		c.rxMu.Lock()
		delete(c.rx, r.Session)
		c.rxMu.Unlock()
		if self {
			c.close("removed: " + r.Reason.String())
		}
	case *pb.ServerMessage_Text:
		c.send(textToMumble(v.Text))
	case *pb.ServerMessage_Permission:
		p := v.Permission
		c.send(&mumblepb.PermissionQuery{
			ChannelId:   proto.Uint32(p.ChannelId),
			Permissions: proto.Uint32(uint32(p.Permissions)),
			Flush:       proto.Bool(p.Flush),
		})
	case *pb.ServerMessage_ServerConfig:
		// Re-sent after an admin changed a setting (ServerConfigSet):
		// classic's ServerConfig carries the limits it knows and a new
		// welcome text, which the client shows. The server name has no
		// classic equivalent.
		c.reencBps.Store(int64(opusBitrateCap(v.ServerConfig.MaxBandwidth)))
		m := serverConfigToMumble(v.ServerConfig)
		if w := v.ServerConfig.WelcomeText; w != nil {
			m.WelcomeText = proto.String(markdownToHTML(*w))
		}
		c.send(m)
	case *pb.ServerMessage_Result:
		if sm.Req == 0 {
			return
		}
		c.mu.Lock()
		p, ok := c.pending[sm.Req]
		delete(c.pending, sm.Req)
		c.mu.Unlock()
		if ok && v.Result.Code != pb.Code_CODE_OK {
			c.send(resultToDenied(v.Result, p.name))
		}
	}
}

func appendUnique(l []uint32, id uint32) []uint32 {
	for _, x := range l {
		if x == id {
			return l
		}
	}
	return append(l, id)
}

func removeID(l []uint32, id uint32) []uint32 {
	out := l[:0]
	for _, x := range l {
		if x != id {
			out = append(out, x)
		}
	}
	return out
}

// ─── classic → neo ──────────────────────────────────────────────────────

// notSupported is what admin dialogs the gateway does not bridge yet get.
const notSupported = "This is not available to classic Mumble clients on this server yet; use the web client."

func (c *conn) fromClassic(t mumblewire.MessageType, m proto.Message) {
	switch m := m.(type) {
	case *mumblepb.UDPTunnel:
		c.tcpIn.Add(1)
		// Murmur: once a client tunnels anything, it gets voice through
		// the tunnel too, until it sends voice over UDP again.
		c.setTunnel(true)
		c.tunnelPacket(m.Packet)
	case *mumblepb.Ping:
		c.cryptMu.Lock()
		reply := &mumblepb.Ping{
			Timestamp: m.Timestamp,
			Good:      proto.Uint32(c.crypt.Good),
			Late:      proto.Uint32(c.crypt.Late),
			Lost:      proto.Uint32(c.crypt.Lost),
			Resync:    proto.Uint32(c.crypt.Resync),
		}
		c.cryptMu.Unlock()
		c.send(reply)
	case *mumblepb.CryptSetup:
		c.cryptMu.Lock()
		if len(m.ClientNonce) == cryptstate.BlockSize {
			// The answer to our resync request: the client's encrypt IV.
			if c.crypt.SetDecryptIV(m.ClientNonce) == nil {
				c.crypt.Resync++
			}
			c.cryptMu.Unlock()
			return
		}
		// The client lost track of our encrypt IV: tell it.
		iv := c.crypt.EncryptIV()
		c.cryptMu.Unlock()
		c.send(&mumblepb.CryptSetup{ServerNonce: iv})
	case *mumblepb.Authenticate:
		// A client re-sends Authenticate when its access tokens change.
		c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_Tokens{Tokens: &pb.TokensSet{Tokens: m.Tokens}}}, "")
	case *mumblepb.UserState:
		c.userStateFromClassic(m)
	case *mumblepb.UserRemove:
		c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_Kick{Kick: &pb.Kick{
			Session: m.GetSession(), Reason: m.GetReason(), Ban: m.GetBan(),
		}}}, "")
	case *mumblepb.ChannelState:
		c.channelStateFromClassic(m)
	case *mumblepb.ChannelRemove:
		c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_ChannelRemove{ChannelRemove: &pb.ChannelRemove{ChannelId: m.GetChannelId()}}}, "")
	case *mumblepb.TextMessage:
		text := htmlToMarkdown(m.GetMessage())
		if text == "" {
			return
		}
		c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_Text{Text: &pb.TextMessageSend{
			Sessions: m.Session, ChannelIds: m.ChannelId, TreeIds: m.TreeId, Message: text,
		}}}, "")
	case *mumblepb.VoiceTarget:
		if id := m.GetId(); id >= 1 && id <= 30 {
			c.e2.SetVoiceTarget(id, voiceTargetFromMumble(m))
		}
	case *mumblepb.PermissionQuery:
		// The reply, PermissionInfo, is translated in fromNeo.
		_, err := c.neo.Request(&pb.ClientMessage{Msg: &pb.ClientMessage_PermissionQuery{PermissionQuery: &pb.PermissionQuery{ChannelId: m.GetChannelId()}}})
		if err != nil {
			c.close("neo send: " + err.Error())
		}
	case *mumblepb.ACL:
		if m.GetQuery() {
			c.send(deniedText(notSupported))
		}
	case *mumblepb.BanList:
		if m.GetQuery() {
			c.send(deniedText(notSupported))
		}
	case *mumblepb.UserList:
		c.send(deniedText(notSupported))
	default:
		// UserStats, QueryUsers, RequestBlob, ContextAction, plugin data
		// and the rest are not bridged; Mumble clients cope with no answer.
		c.log.Debug("classic message not bridged", "type", t.String())
	}
}

func (c *conn) userStateFromClassic(m *mumblepb.UserState) {
	change, register, tokens := userStateFromMumble(m, c.session)
	if change != nil {
		c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_UserState{UserState: change}}, m.GetName())
	}
	if register {
		target := m.GetSession()
		if (target == 0 || target == c.session) && !c.hasCert {
			// A guest's key is thrown away when it leaves: registering it
			// would make an account nobody can log into again.
			c.send(&mumblepb.PermissionDenied{Type: mumblepb.PermissionDenied_MissingCertificate.Enum(), Session: proto.Uint32(c.session)})
		} else {
			if target == c.session {
				target = 0
			}
			c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_Register{Register: &pb.RegisterUser{Session: target}}}, "")
		}
	}
	if tokens != nil {
		c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_Tokens{Tokens: &pb.TokensSet{Tokens: tokens}}}, "")
	}
}

func (c *conn) channelStateFromClassic(m *mumblepb.ChannelState) {
	if m.ChannelId == nil {
		if m.Parent == nil || m.GetName() == "" {
			return
		}
		cr := &pb.ChannelCreate{
			Parent:    m.GetParent(),
			Name:      m.GetName(),
			Position:  m.GetPosition(),
			Temporary: m.GetTemporary(),
			MaxUsers:  m.GetMaxUsers(),
		}
		if m.Description != nil {
			cr.Description = htmlToMarkdown(m.GetDescription())
		}
		c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_ChannelCreate{ChannelCreate: cr}}, cr.Name)
		return
	}
	id := m.GetChannelId()
	up := &pb.ChannelUpdate{
		ChannelId:   id,
		Parent:      m.Parent,
		Name:        m.Name,
		Position:    m.Position,
		MaxUsers:    m.MaxUsers,
		LinksAdd:    m.LinksAdd,
		LinksRemove: m.LinksRemove,
	}
	if m.Description != nil {
		up.Description = proto.String(htmlToMarkdown(m.GetDescription()))
	}
	if len(m.Links) > 0 {
		// A full links list: turn it into the difference.
		c.mu.Lock()
		cur := c.links[id]
		c.mu.Unlock()
		want := map[uint32]bool{}
		for _, l := range m.Links {
			want[l] = true
			if !containsID(cur, l) {
				up.LinksAdd = appendUnique(up.LinksAdd, l)
			}
		}
		for _, l := range cur {
			if !want[l] {
				up.LinksRemove = appendUnique(up.LinksRemove, l)
			}
		}
	}
	if proto.Equal(up, &pb.ChannelUpdate{ChannelId: id}) {
		return
	}
	c.request(&pb.ClientMessage{Msg: &pb.ClientMessage_ChannelUpdate{ChannelUpdate: up}}, m.GetName())
}

func containsID(l []uint32, id uint32) bool {
	for _, x := range l {
		if x == id {
			return true
		}
	}
	return false
}

// ─── UDP ────────────────────────────────────────────────────────────────

// setUDPAddr records the client's UDP address and returns the previous one.
func (c *conn) setUDPAddr(a netip.AddrPort) netip.AddrPort {
	c.udpMu.Lock()
	defer c.udpMu.Unlock()
	old := c.udpAddr
	c.udpAddr = a
	return old
}

func (c *conn) setTunnel(on bool) {
	c.udpMu.Lock()
	c.tunnel = on
	c.udpMu.Unlock()
}

// udpPacket decrypts a UDP packet from addr with this connection's key and
// handles it, reporting whether it authenticated. known says addr is this
// connection's learnt address; otherwise success learns it.
func (c *conn) udpPacket(pkt []byte, from netip.AddrPort, known bool) bool {
	if c.crypt == nil {
		return false
	}
	c.cryptMu.Lock()
	plain, err := c.crypt.Decrypt(nil, pkt)
	resync := false
	if err != nil && known {
		now := time.Now()
		if now.Sub(c.crypt.LastGood) > resyncAfter && now.Sub(c.lastRequest) > resyncAfter {
			c.lastRequest = now
			resync = true
		}
	}
	c.cryptMu.Unlock()
	if err != nil {
		if resync {
			// Our decrypt IV drifted from the client's encrypt IV: ask
			// for it (the reply is a CryptSetup with client_nonce).
			c.send(&mumblepb.CryptSetup{})
		}
		return false
	}
	if !known {
		c.g.udp.learn(c, from)
	}
	c.udpIn.Add(1)
	p, err := mumblewire.DecodePacket(plain, c.format, mumblewire.ToServer)
	if err != nil {
		return true // authenticated, but nothing to do (CELT, Speex, junk)
	}
	if p.Kind == mumblewire.KindPing {
		// Echo it unchanged, encrypted: the client times its UDP with it.
		c.cryptMu.Lock()
		out := c.crypt.Encrypt(nil, plain)
		c.cryptMu.Unlock()
		c.g.udp.send(out, from)
		return true
	}
	c.setTunnel(false)
	c.queueVoice(p.Audio)
	return true
}
