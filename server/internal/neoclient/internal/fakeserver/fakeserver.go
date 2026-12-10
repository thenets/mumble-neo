// Package fakeserver is a minimal mumble-neo server built directly on
// webtransport-go, for testing neoclient before (and independently of) the
// real server: the handshake with real signature verification, an atomic
// snapshot, a few deltas (moves, self-mute, channel create, text), voice
// routing (normal and loopback) over datagrams and fallback streams, ping
// echo and in-memory blob streams.
//
// It follows docs/protocol.md where it implements something, and answers
// CODE_UNIMPLEMENTED for the rest. It is not the reference server.
package fakeserver

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Config tunes the fake.
type Config struct {
	// Password, when set, is required from every client.
	Password string
	// AllowedOrigin, when set, is the only Origin accepted (else any).
	AllowedOrigin string
	// IdleTimeout for QUIC (default 30 s).
	IdleTimeout time.Duration
	// MaxVoiceDatagram is advertised in ServerConfig (0 = wire default).
	MaxVoiceDatagram uint32
	// RejectGrace is how long to wait between writing Reject and closing the
	// session (default 50 ms). Zero-ish values exercise the race where the
	// close overtakes the Reject frame.
	RejectGrace time.Duration
}

// Blob is a stored blob.
type Blob struct {
	Mime string
	Data []byte
}

// Server is a running fake.
type Server struct {
	// URL is the session URL (https://127.0.0.1:port/neo/v1).
	URL string
	// Addr is host:port (UDP).
	Addr string
	// CertHash is the SHA-256 of the certificate, for Options.CertHashes.
	CertHash [32]byte
	ServerID []byte

	cfg Config
	wt  *webtransport.Server
	udp *net.UDPConn

	mu       sync.Mutex
	version  uint64
	nextSess uint32
	nextChan uint32
	channels map[uint32]*pb.ChannelState
	users    map[uint32]*user
	blobs    map[[32]byte]Blob
	received []*pb.ClientMessage
}

type user struct {
	session     uint32
	name        string
	channel     uint32
	selfMute    bool
	selfDeaf    bool
	fingerprint string
	noDatagrams bool

	sess *webtransport.Session
	ctrl *webtransport.Stream
	wmu  sync.Mutex

	vmu  sync.Mutex
	down *webtransport.SendStream
}

// Start runs a fake on an ephemeral loopback port until the test ends.
func Start(t testing.TB, cfg Config) *Server {
	t.Helper()
	if cfg.IdleTimeout == 0 {
		cfg.IdleTimeout = 30 * time.Second
	}
	if cfg.RejectGrace == 0 {
		cfg.RejectGrace = 50 * time.Millisecond
	}
	cert, hash, err := selfSigned()
	if err != nil {
		t.Fatal(err)
	}
	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{
		Addr:     udp.LocalAddr().String(),
		CertHash: hash,
		ServerID: []byte("fake-server-id16"),
		cfg:      cfg,
		udp:      udp,
		nextSess: 1,
		nextChan: 2,
		channels: map[uint32]*pb.ChannelState{
			0: {ChannelId: 0, Name: proto.String("Root"), Position: proto.Int32(0), Temporary: proto.Bool(false), MaxUsers: proto.Uint32(0)},
			1: {ChannelId: 1, Parent: proto.Uint32(0), Name: proto.String("Lobby"), Position: proto.Int32(0), Temporary: proto.Bool(false), MaxUsers: proto.Uint32(0)},
		},
		users: map[uint32]*user{},
		blobs: map[[32]byte]Blob{},
	}
	s.URL = "https://" + s.Addr + "/neo/v1"

	mux := http.NewServeMux()
	h3 := &http3.Server{
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{http3.NextProtoH3}},
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			MaxIdleTimeout:                   cfg.IdleTimeout,
			KeepAlivePeriod:                  cfg.IdleTimeout / 3,
		},
		Handler: mux,
	}
	webtransport.ConfigureHTTP3Server(h3)
	s.wt = &webtransport.Server{
		H3: h3,
		CheckOrigin: func(r *http.Request) bool {
			return cfg.AllowedOrigin == "" || r.Header.Get("Origin") == cfg.AllowedOrigin
		},
	}
	mux.HandleFunc("/neo/v1", func(w http.ResponseWriter, r *http.Request) {
		if cfg.AllowedOrigin != "" && r.Header.Get("Origin") != cfg.AllowedOrigin {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		sess, err := s.wt.Upgrade(w, r)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		go s.serve(sess, r.Host)
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = s.wt.Serve(udp)
	}()
	t.Cleanup(func() {
		_ = s.wt.Close()
		_ = udp.Close()
		<-done
	})
	return s
}

func selfSigned() (tls.Certificate, [32]byte, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, [32]byte{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "fakeserver"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(10 * 24 * time.Hour),
		IPAddresses:  []net.IP{net.IPv4(127, 0, 0, 1)},
		DNSNames:     []string{"localhost"},
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, [32]byte{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, sha256.Sum256(der), nil
}

// Received returns every ClientMessage the fake has read after the
// handshake, in order.
func (s *Server) Received() []*pb.ClientMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]*pb.ClientMessage(nil), s.received...)
}

// Sessions lists the online sessions.
func (s *Server) Sessions() []uint32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]uint32, 0, len(s.users))
	for id := range s.users {
		out = append(out, id)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// Kick closes a session with close code 200+reason after broadcasting
// UserRemoved, as the real server's kick/ban/replace does.
func (s *Server) Kick(session uint32, reason pb.RemoveReason) {
	s.mu.Lock()
	u := s.users[session]
	if u != nil {
		s.removeLocked(u, reason)
	}
	s.mu.Unlock()
	if u != nil {
		_ = u.sess.CloseWithError(webtransport.SessionErrorCode(wire.RemoveCode(reason)), "kicked")
	}
}

// Inject sends an arbitrary ServerMessage to a session (for testing how a
// client handles contract violations or unknown messages).
func (s *Server) Inject(session uint32, sm *pb.ServerMessage) error {
	s.mu.Lock()
	u := s.users[session]
	s.mu.Unlock()
	if u == nil {
		return fmt.Errorf("no session %d", session)
	}
	return u.send(sm)
}

// InjectRaw writes raw bytes to a session's control stream.
func (s *Server) InjectRaw(session uint32, b []byte) error {
	s.mu.Lock()
	u := s.users[session]
	s.mu.Unlock()
	if u == nil {
		return fmt.Errorf("no session %d", session)
	}
	u.wmu.Lock()
	defer u.wmu.Unlock()
	_, err := u.ctrl.Write(b)
	return err
}

// PutBlob stores a blob directly and returns its hash.
func (s *Server) PutBlob(mime string, data []byte) []byte {
	sum := sha256.Sum256(data)
	s.mu.Lock()
	s.blobs[sum] = Blob{Mime: mime, Data: append([]byte(nil), data...)}
	s.mu.Unlock()
	return sum[:]
}

func (u *user) send(sm *pb.ServerMessage) error {
	b, err := wire.EncodeFrame(sm)
	if err != nil {
		return err
	}
	u.wmu.Lock()
	defer u.wmu.Unlock()
	_, err = u.ctrl.Write(b)
	return err
}

func (u *user) state() *pb.UserState {
	return &pb.UserState{
		Session: u.session, Name: proto.String(u.name), ChannelId: proto.Uint32(u.channel),
		Mute: proto.Bool(false), Deaf: proto.Bool(false), Suppress: proto.Bool(false),
		SelfMute: proto.Bool(u.selfMute), SelfDeaf: proto.Bool(u.selfDeaf),
		PrioritySpeaker: proto.Bool(false), Recording: proto.Bool(false),
		Fingerprint: proto.String(u.fingerprint),
	}
}

// broadcastLocked bumps the version and sends one delta to every user.
func (s *Server) broadcastLocked(build func(*pb.ServerMessage)) {
	s.version++
	sm := &pb.ServerMessage{StateVersion: s.version}
	build(sm)
	for _, u := range s.users {
		_ = u.send(sm)
	}
}

func (s *Server) removeLocked(u *user, reason pb.RemoveReason) {
	if s.users[u.session] != u {
		return
	}
	delete(s.users, u.session)
	s.broadcastLocked(func(sm *pb.ServerMessage) {
		sm.Msg = &pb.ServerMessage_UserRemoved{UserRemoved: &pb.UserRemoved{Session: u.session, Reason: reason}}
	})
}

func reject(sess *webtransport.Session, ctrl *webtransport.Stream, grace time.Duration, reason pb.RejectReason, msg string) {
	b, _ := wire.EncodeFrame(&pb.ServerMessage{Msg: &pb.ServerMessage_Reject{Reject: &pb.Reject{Reason: reason, Message: msg}}})
	_, _ = ctrl.Write(b)
	time.Sleep(grace)
	_ = sess.CloseWithError(webtransport.SessionErrorCode(wire.RejectCode(reason)), msg)
}

func (s *Server) serve(sess *webtransport.Session, authority string) {
	ctx, cancel := context.WithTimeout(sess.Context(), 5*time.Second)
	ctrl, err := sess.AcceptStream(ctx)
	cancel()
	if err != nil {
		_ = sess.CloseWithError(webtransport.SessionErrorCode(wire.CloseProtocolError), "no control stream")
		return
	}
	r := wire.NewReader(ctrl)
	if k, err := wire.ReadStreamKind(r.Raw()); err != nil || k != wire.StreamControl {
		_ = sess.CloseWithError(webtransport.SessionErrorCode(wire.CloseProtocolError), "first stream is not control")
		return
	}
	_ = ctrl.SetReadDeadline(time.Now().Add(5 * time.Second))
	var hello pb.ClientMessage
	if err := r.Read(&hello); err != nil || hello.GetHello() == nil {
		reject(sess, ctrl, s.cfg.RejectGrace, pb.RejectReason_REJECT_REASON_AUTH_TIMEOUT, "expected Hello")
		return
	}
	if hello.GetHello().ProtoMajor != wire.ProtoMajor {
		reject(sess, ctrl, s.cfg.RejectGrace, pb.RejectReason_REJECT_REASON_WRONG_VERSION, "protocol 2 only")
		return
	}
	challenge := make([]byte, identity.ChallengeSize)
	_, _ = rand.Read(challenge)
	b, _ := wire.EncodeFrame(&pb.ServerMessage{Msg: &pb.ServerMessage_ServerHello{ServerHello: &pb.ServerHello{
		ProtoMajor: wire.ProtoMajor, ServerVersion: "fake", Challenge: challenge, ServerId: s.ServerID,
		PasswordRequired: s.cfg.Password != "",
	}}})
	if _, err := ctrl.Write(b); err != nil {
		return
	}
	_ = ctrl.SetReadDeadline(time.Now().Add(10 * time.Second))
	var authMsg pb.ClientMessage
	if err := r.Read(&authMsg); err != nil || authMsg.GetAuthenticate() == nil {
		reject(sess, ctrl, s.cfg.RejectGrace, pb.RejectReason_REJECT_REASON_AUTH_TIMEOUT, "expected Authenticate")
		return
	}
	_ = ctrl.SetReadDeadline(time.Time{})
	auth := authMsg.GetAuthenticate()
	tr := identity.Transcript(identity.NormalizeAuthority(authority), challenge, s.ServerID)
	if auth.KeyType != pb.KeyType_KEY_TYPE_ECDSA_P256_SHA256 || identity.Verify(auth.PublicKeySpki, tr, auth.Signature) != nil {
		reject(sess, ctrl, s.cfg.RejectGrace, pb.RejectReason_REJECT_REASON_BAD_SIGNATURE, "bad signature")
		return
	}
	if s.cfg.Password != "" && auth.ServerPassword != s.cfg.Password {
		reject(sess, ctrl, s.cfg.RejectGrace, pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD, "wrong password")
		return
	}
	fp := string(identity.Fingerprint(auth.PublicKeySpki))

	u := &user{
		name: auth.Username, channel: 1, fingerprint: fp,
		noDatagrams: hello.GetHello().MaxDatagramSize == 0,
		sess:        sess, ctrl: ctrl,
	}

	s.mu.Lock()
	if auth.Username == "" {
		s.mu.Unlock()
		reject(sess, ctrl, s.cfg.RejectGrace, pb.RejectReason_REJECT_REASON_INVALID_USERNAME, "empty name")
		return
	}
	var replaced *user
	for _, o := range s.users {
		if o.fingerprint == fp {
			replaced = o
		} else if o.name == auth.Username {
			s.mu.Unlock()
			reject(sess, ctrl, s.cfg.RejectGrace, pb.RejectReason_REJECT_REASON_USERNAME_IN_USE, "name in use")
			return
		}
	}
	if replaced != nil {
		s.removeLocked(replaced, pb.RemoveReason_REMOVE_REASON_REPLACED)
		go func() {
			_ = replaced.sess.CloseWithError(webtransport.SessionErrorCode(wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_REPLACED)), "replaced")
		}()
	}
	u.session = s.nextSess
	s.nextSess++
	// Announce the newcomer to everyone else first, then hand the newcomer
	// a snapshot at that version, so no delta is missed or duplicated.
	s.broadcastLocked(func(sm *pb.ServerMessage) {
		sm.Msg = &pb.ServerMessage_UserState{UserState: u.state()}
	})
	s.users[u.session] = u
	s.sendSnapshotLocked(u)
	s.mu.Unlock()

	go s.acceptStreams(u)
	go s.acceptUni(u)
	go s.readDatagrams(u)
	s.controlLoop(u, r)
}

func (s *Server) sendSnapshotLocked(u *user) {
	maxDgram := s.cfg.MaxVoiceDatagram
	if maxDgram == 0 {
		maxDgram = wire.MaxVoiceDatagram
	}
	_ = u.send(&pb.ServerMessage{Msg: &pb.ServerMessage_ServerConfig{ServerConfig: &pb.ServerConfig{
		ServerName: "fake", MaxBandwidth: 72000, MaxUsers: 100, MaxVoiceDatagram: maxDgram,
	}}})
	// Parents first: ids are allocated increasing and parents always exist
	// before children, so id order is parent order.
	ids := make([]uint32, 0, len(s.channels))
	for id := range s.channels {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		_ = u.send(&pb.ServerMessage{Msg: &pb.ServerMessage_ChannelState{ChannelState: s.channels[id]}})
	}
	for _, o := range s.users {
		_ = u.send(&pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: o.state()}})
	}
	_ = u.send(&pb.ServerMessage{StateVersion: s.version, Msg: &pb.ServerMessage_ServerSync{ServerSync: &pb.ServerSync{
		Session: u.session, WelcomeText: "welcome to the fake",
	}}})
}

func result(req uint32, code pb.Code) *pb.ServerMessage {
	return &pb.ServerMessage{Req: req, Msg: &pb.ServerMessage_Result{Result: &pb.Result{Code: code}}}
}

func (s *Server) controlLoop(u *user, r *wire.Reader) {
	defer func() {
		s.mu.Lock()
		s.removeLocked(u, pb.RemoveReason_REMOVE_REASON_LEFT)
		s.mu.Unlock()
	}()
	for {
		var cm pb.ClientMessage
		if err := r.Read(&cm); err != nil {
			if errors.Is(err, wire.ErrFrameTooLarge) {
				_ = u.sess.CloseWithError(webtransport.SessionErrorCode(wire.CloseFrameTooLarge), "frame too large")
			} else if !errors.Is(err, io.EOF) {
				var se *webtransport.SessionError
				var ae *quic.ApplicationError
				var it *quic.IdleTimeoutError
				if !errors.As(err, &se) && !errors.As(err, &ae) && !errors.As(err, &it) {
					_ = u.sess.CloseWithError(webtransport.SessionErrorCode(wire.CloseProtocolError), err.Error())
				}
			}
			return
		}
		s.mu.Lock()
		s.received = append(s.received, proto.Clone(&cm).(*pb.ClientMessage))
		reply := s.handleLocked(u, &cm)
		s.mu.Unlock()
		if reply != nil && cm.Req != 0 {
			reply.Req = cm.Req
			_ = u.send(reply)
		}
	}
}

func (s *Server) handleLocked(u *user, cm *pb.ClientMessage) *pb.ServerMessage {
	switch m := cm.Msg.(type) {
	case *pb.ClientMessage_Hello, *pb.ClientMessage_Authenticate:
		go func() {
			_ = u.sess.CloseWithError(webtransport.SessionErrorCode(wire.CloseProtocolError), "handshake message after auth")
		}()
		return nil
	case *pb.ClientMessage_Ping:
		return &pb.ServerMessage{Msg: &pb.ServerMessage_Pong{Pong: &pb.Pong{
			ClientTimeUs: m.Ping.ClientTimeUs, ServerTimeUs: uint64(time.Now().UnixMicro()),
		}}}
	case *pb.ClientMessage_UserState:
		c := m.UserState
		if c.Session != u.session {
			return &pb.ServerMessage{Msg: &pb.ServerMessage_Result{Result: &pb.Result{
				Code: pb.Code_CODE_PERMISSION_DENIED, Permission: 0x20, ChannelId: u.channel, Session: c.Session,
			}}}
		}
		delta := &pb.UserState{Session: u.session, Actor: u.session}
		if c.ChannelId != nil {
			if _, ok := s.channels[*c.ChannelId]; !ok {
				return result(0, pb.Code_CODE_NOT_FOUND)
			}
			u.channel = *c.ChannelId
			delta.ChannelId = proto.Uint32(u.channel)
		}
		if c.SelfMute != nil {
			u.selfMute = *c.SelfMute
			delta.SelfMute = proto.Bool(u.selfMute)
		}
		if c.SelfDeaf != nil {
			u.selfDeaf = *c.SelfDeaf
			delta.SelfDeaf = proto.Bool(u.selfDeaf)
		}
		s.broadcastLocked(func(sm *pb.ServerMessage) { sm.Msg = &pb.ServerMessage_UserState{UserState: delta} })
		return result(0, pb.Code_CODE_OK)
	case *pb.ClientMessage_ChannelCreate:
		c := m.ChannelCreate
		if _, ok := s.channels[c.Parent]; !ok || c.Name == "" {
			return result(0, pb.Code_CODE_INVALID_CHANNEL_NAME)
		}
		ch := &pb.ChannelState{
			ChannelId: s.nextChan, Parent: proto.Uint32(c.Parent), Name: proto.String(c.Name),
			Position: proto.Int32(c.Position), Temporary: proto.Bool(c.Temporary), MaxUsers: proto.Uint32(c.MaxUsers),
			Actor: u.session,
		}
		s.nextChan++
		s.channels[ch.ChannelId] = ch
		s.broadcastLocked(func(sm *pb.ServerMessage) { sm.Msg = &pb.ServerMessage_ChannelState{ChannelState: ch} })
		return &pb.ServerMessage{Msg: &pb.ServerMessage_Result{Result: &pb.Result{ChannelId: ch.ChannelId}}}
	case *pb.ClientMessage_ChannelUpdate:
		c := m.ChannelUpdate
		ch, ok := s.channels[c.ChannelId]
		if !ok {
			return result(0, pb.Code_CODE_NOT_FOUND)
		}
		delta := &pb.ChannelState{ChannelId: c.ChannelId, Name: c.Name, LinksAdd: c.LinksAdd, LinksRemove: c.LinksRemove, Actor: u.session}
		if c.Name != nil {
			ch.Name = c.Name
		}
		s.broadcastLocked(func(sm *pb.ServerMessage) { sm.Msg = &pb.ServerMessage_ChannelState{ChannelState: delta} })
		return result(0, pb.Code_CODE_OK)
	case *pb.ClientMessage_ChannelRemove:
		id := m.ChannelRemove.ChannelId
		if _, ok := s.channels[id]; !ok || id == 0 {
			return result(0, pb.Code_CODE_NOT_FOUND)
		}
		for _, o := range s.users {
			if o.channel == id {
				o.channel = 0
				delta := &pb.UserState{Session: o.session, ChannelId: proto.Uint32(0)}
				s.broadcastLocked(func(sm *pb.ServerMessage) { sm.Msg = &pb.ServerMessage_UserState{UserState: delta} })
			}
		}
		delete(s.channels, id)
		s.broadcastLocked(func(sm *pb.ServerMessage) {
			sm.Msg = &pb.ServerMessage_ChannelRemoved{ChannelRemoved: &pb.ChannelRemoved{ChannelId: id, Actor: u.session}}
		})
		return result(0, pb.Code_CODE_OK)
	case *pb.ClientMessage_Text:
		t := m.Text
		out := &pb.ServerMessage{Msg: &pb.ServerMessage_Text{Text: &pb.TextMessage{
			Actor: u.session, Sessions: t.Sessions, ChannelIds: t.ChannelIds, Message: t.Message,
		}}}
		for _, o := range s.users {
			if o == u {
				continue
			}
			hit := false
			for _, id := range t.Sessions {
				hit = hit || id == o.session
			}
			for _, id := range t.ChannelIds {
				hit = hit || id == o.channel
			}
			if hit {
				_ = o.send(out)
			}
		}
		return result(0, pb.Code_CODE_OK)
	case *pb.ClientMessage_Tokens:
		return result(0, pb.Code_CODE_OK)
	}
	return result(0, pb.Code_CODE_UNIMPLEMENTED)
}

func (s *Server) readDatagrams(u *user) {
	for {
		b, err := u.sess.ReceiveDatagram(context.Background())
		if err != nil {
			return
		}
		s.handleVoice(u, b)
	}
}

func (s *Server) handleVoice(u *user, b []byte) {
	typ, err := wire.DatagramType(b)
	if err != nil {
		return
	}
	if typ == wire.TypePing {
		if _, err := wire.ParsePing(b); err == nil {
			_ = u.sess.SendDatagram(b)
		}
		return
	}
	v, err := wire.ParseClientVoice(b)
	if err != nil {
		return
	}
	s.mu.Lock()
	var rcpts []*user
	ctx := wire.ContextNormal
	switch {
	case v.Target == wire.TargetLoopback:
		rcpts, ctx = []*user{u}, wire.ContextLoopback
	case v.Target == wire.TargetNormal:
		for _, o := range s.users {
			if o != u && o.channel == u.channel && !o.selfDeaf {
				rcpts = append(rcpts, o)
			}
		}
	default:
		// Whisper stand-in: voice target n reaches session n.
		if o := s.users[uint32(v.Target)]; o != nil && o != u {
			rcpts, ctx = []*user{o}, wire.ContextWhisper
		}
	}
	mute := u.selfMute
	s.mu.Unlock()
	if mute {
		return
	}
	for _, o := range rcpts {
		out := wire.AppendRelay(nil, &v, ctx, u.session, true)
		o.sendVoice(out)
	}
}

func (u *user) sendVoice(body []byte) {
	if !u.noDatagrams && len(body) <= wire.MaxVoiceDatagram {
		if u.sess.SendDatagram(body) == nil {
			return
		}
	}
	u.vmu.Lock()
	defer u.vmu.Unlock()
	if u.down == nil {
		s, err := u.sess.OpenUniStream()
		if err != nil {
			return
		}
		if err := wire.WriteStreamKind(s, wire.StreamVoiceDown); err != nil {
			return
		}
		u.down = s
	}
	_, _ = u.down.Write(wire.AppendVoiceStreamBody(nil, body))
}

func (s *Server) acceptUni(u *user) {
	for {
		str, err := u.sess.AcceptUniStream(context.Background())
		if err != nil {
			return
		}
		go func() {
			r := bufio.NewReader(str)
			k, err := wire.ReadStreamKind(r)
			if err != nil || k != wire.StreamVoiceUp {
				str.CancelRead(0)
				return
			}
			var buf []byte
			for {
				body, err := wire.ReadVoiceStreamBody(r, buf)
				if err != nil {
					return
				}
				buf = body
				s.handleVoice(u, append([]byte(nil), body...))
			}
		}()
	}
}

func (s *Server) acceptStreams(u *user) {
	for {
		str, err := u.sess.AcceptStream(context.Background())
		if err != nil {
			return
		}
		go s.serveStream(u, str)
	}
}

func (s *Server) serveStream(u *user, str *webtransport.Stream) {
	defer str.Close()
	_ = str.SetDeadline(time.Now().Add(10 * time.Second))
	r := wire.NewReader(str)
	k, err := wire.ReadStreamKind(r.Raw())
	if err != nil {
		return
	}
	switch k {
	case wire.StreamBlobGet:
		var get pb.BlobGet
		if err := r.Read(&get); err != nil {
			str.CancelRead(0)
			return
		}
		var key [32]byte
		copy(key[:], get.Hash)
		s.mu.Lock()
		blob, ok := s.blobs[key]
		s.mu.Unlock()
		hdr := &pb.BlobHeader{Hash: get.Hash, Code: pb.Code_CODE_NOT_FOUND}
		if ok && len(get.Hash) == 32 {
			hdr.Code, hdr.Size, hdr.Mime = pb.Code_CODE_OK, uint64(len(blob.Data)), blob.Mime
		}
		b, _ := wire.EncodeFrame(hdr)
		if ok {
			b = append(b, blob.Data...)
		}
		_, _ = str.Write(b)
	case wire.StreamBlobPut:
		var put pb.BlobPut
		if err := r.Read(&put); err != nil {
			str.CancelRead(0)
			return
		}
		res := &pb.Result{}
		const limit = 1 << 20
		if put.Size > limit {
			res.Code = pb.Code_CODE_BLOB_TOO_LARGE
		} else {
			data := make([]byte, put.Size)
			if _, err := io.ReadFull(r.Raw(), data); err != nil {
				res.Code = pb.Code_CODE_INVALID_ARGUMENT
			} else if sum := sha256.Sum256(data); string(sum[:]) != string(put.Sha256) {
				res.Code, res.Message = pb.Code_CODE_INVALID_ARGUMENT, "hash mismatch"
			} else {
				s.mu.Lock()
				s.blobs[sum] = Blob{Mime: put.Mime, Data: data}
				s.mu.Unlock()
				res.Hash = sum[:]
			}
		}
		b, _ := wire.EncodeFrame(res)
		_, _ = str.Write(b)
	case wire.StreamControl:
		_ = u.sess.CloseWithError(webtransport.SessionErrorCode(wire.CloseProtocolError), "second control stream")
	default:
		str.CancelRead(0)
		str.CancelWrite(0)
	}
}
