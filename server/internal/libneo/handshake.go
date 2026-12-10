package libneo

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"slices"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The session handshake (docs/protocol.md sections 2-3): Hello, ServerHello,
// the identity signature over the transcript (made by the app's sign
// callback), Authenticate with the E2EE agreement key announcement (signed
// the same way), then the snapshot up to ServerSync. Every message from
// ServerHello on is applied and forwarded like any other.

// capScreenShare is never announced: the core cannot carry screen sharing
// yet, and the server would send this client video it cannot read.
const capScreenShare = "screen-share-v2"

// wire.CapCamera is announced only when the core carries camera video for
// this client: ClientConfig.camera and the camera callbacks registered.

// stepTimeout bounds each handshake step (as the web client's 15 s).
func (c *Client) stepTimeout() time.Duration {
	if d := c.knobs.stepTimeout; d > 0 {
		return d
	}
	return 15 * time.Second
}

// capabilities are Hello.capabilities: the app's, with e2ee-audio-v1,
// without screen-share-v2, and with camera-v1 only when camera is set (the
// app's own camera-v1 is ignored otherwise).
func capabilities(cfg *lnpb.ClientConfig, camera bool) []string {
	var caps []string
	for _, c := range cfg.GetCapabilities() {
		if c != capScreenShare && c != wire.CapCamera && !slices.Contains(caps, c) {
			caps = append(caps, c)
		}
	}
	if !slices.Contains(caps, wire.CapE2eeAudio) {
		caps = append(caps, wire.CapE2eeAudio)
	}
	if camera {
		caps = append(caps, wire.CapCamera)
	}
	return caps
}

func (s *session) handshake(ctx context.Context) error {
	c, cfg, opts := s.c, s.c.cfg, s.r.opts
	step := c.stepTimeout()
	ctrl, err := s.conn.OpenStreamSync(ctx)
	if err != nil {
		return s.endErr(err)
	}
	s.ctrl = ctrl
	s.ctrlR = wire.NewReader(ctrl)
	stop := context.AfterFunc(ctx, func() { _ = ctrl.SetDeadline(time.Now()) })
	defer stop()

	name := cfg.GetClientName()
	if name == "" {
		name = DefaultClientName
	}
	hello := &pb.ClientMessage{Msg: &pb.ClientMessage_Hello{Hello: &pb.Hello{
		ProtoMajor:      wire.ProtoMajor,
		ClientName:      name,
		ClientVersion:   cfg.GetClientVersion(),
		Os:              cfg.GetOs(),
		MaxDatagramSize: wire.MaxVoiceDatagram,
		Capabilities:    capabilities(cfg, s.camOn),
	}}}
	first, err := wire.AppendFrame([]byte{byte(wire.StreamControl)}, hello)
	if err != nil {
		return err
	}
	_ = ctrl.SetWriteDeadline(time.Now().Add(step))
	if _, err := ctrl.Write(first); err != nil {
		return s.endErr(err)
	}

	sm, err := s.readHandshake(step)
	if err != nil {
		return err
	}
	sh := sm.GetServerHello()
	if sh == nil {
		return &protocolError{msg: "expected ServerHello, got " + msgName(sm)}
	}
	if sh.ProtoMajor != wire.ProtoMajor {
		return &mismatchError{server: sh.ProtoMajor}
	}
	if len(sh.Challenge) != identity.ChallengeSize || len(sh.ServerId) != identity.ServerIDSize {
		return &protocolError{msg: "malformed ServerHello"}
	}
	s.hello = sh
	s.onMessage(sm)

	sign := identity.SignFunc(c.Sign)
	spki := cfg.GetIdentitySpki()
	sig, err := sign.Sign(identity.Transcript(s.conn.Authority(), sh.Challenge, sh.ServerId))
	if err != nil {
		return &signError{err: err}
	}
	var ek *pb.E2EeKey
	if s.e2ee != nil {
		if ek, err = s.e2ee.AnnounceSigned(sign, spki, sh.ServerId); err != nil {
			return &signError{err: err}
		}
	} else {
		// Without E2EE (tests only) the server still wants an announcement.
		dh, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			return err
		}
		ekSig, err := sign.Sign(e2ee.KeyTranscript(sh.ServerId, spki, dh.PublicKey().Bytes()))
		if err != nil {
			return &signError{err: err}
		}
		ek = &pb.E2EeKey{DhPublic: dh.PublicKey().Bytes(), Signature: ekSig}
	}
	auth := &pb.ClientMessage{Msg: &pb.ClientMessage_Authenticate{Authenticate: &pb.Authenticate{
		KeyType:             pb.KeyType_KEY_TYPE_ECDSA_P256_SHA256,
		PublicKeySpki:       spki,
		Signature:           sig,
		Username:            opts.GetUsername(),
		ServerPassword:      opts.GetPassword(),
		Tokens:              opts.GetTokens(),
		KeyLinkCode:         opts.GetLinkCode(),
		AdminBootstrapToken: opts.GetAdminToken(),
		E2EeKey:             ek,
	}}}
	frame, err := wire.EncodeFrame(auth)
	if err != nil {
		return err
	}
	_ = ctrl.SetWriteDeadline(time.Now().Add(step))
	if _, err := ctrl.Write(frame); err != nil {
		return s.endErr(err)
	}
	_ = ctrl.SetWriteDeadline(time.Time{})

	s.r.status(lnpb.Phase_PHASE_SYNCING, nil)
	sawConfig := false
	for {
		sm, err := s.readHandshake(step)
		if err != nil {
			return err
		}
		switch m := sm.Msg.(type) {
		case *pb.ServerMessage_ServerConfig:
			sawConfig = true
		case *pb.ServerMessage_ServerSync:
			if !sawConfig {
				return &protocolError{msg: "ServerSync before ServerConfig"}
			}
			s.self.Store(m.ServerSync.Session)
			s.onMessage(sm)
			_ = ctrl.SetDeadline(time.Time{})
			return nil
		}
		s.onMessage(sm)
	}
}

// readHandshake reads one message within step, turning Reject and a close
// into errors.
func (s *session) readHandshake(step time.Duration) (*pb.ServerMessage, error) {
	_ = s.ctrl.SetReadDeadline(time.Now().Add(step))
	sm := &pb.ServerMessage{}
	if err := s.ctrlR.Read(sm); err != nil {
		if s.ctx.Err() != nil && s.r.ctx.Err() != nil {
			return nil, s.r.ctx.Err()
		}
		if errors.Is(err, context.DeadlineExceeded) || isTimeout(err) {
			// The session may have closed under us: prefer its reason.
			if le := s.lostReasonNow(); le != nil {
				return nil, le
			}
			return nil, &protocolError{msg: "the handshake timed out"}
		}
		e := s.endErr(err)
		var ce *closeError
		if errors.As(e, &ce) && ce.remote {
			if r, ok := ce.code.Reject(); ok {
				return nil, &rejectError{reason: r, message: ce.message}
			}
		}
		return nil, e
	}
	s.st.bytesRecv.Add(uint64(proto.Size(sm)))
	if rj := sm.GetReject(); rj != nil {
		return nil, &rejectError{reason: rj.Reason, message: rj.Message, banExpires: rj.BanExpiresUnix}
	}
	return sm, nil
}

func (s *session) lostReasonNow() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lostErr
}

func isTimeout(err error) bool {
	var t interface{ Timeout() bool }
	return errors.As(err, &t) && t.Timeout()
}

func msgName(sm *pb.ServerMessage) string {
	if sm.Msg == nil {
		return "an empty message"
	}
	return string(sm.ProtoReflect().WhichOneof(sm.ProtoReflect().Descriptor().Oneofs().ByName("msg")).Name())
}
