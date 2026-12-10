package libneo

import (
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/webtransport-go"
	"google.golang.org/protobuf/proto"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// One connection, from the dialled transport to its end. The runner
// (reconnect.go) makes one per attempt; after the handshake its goroutines
// are:
//
//   - watch: accepts the server's uni streams (0x13 voice fallback) and
//     learns the close code when the session ends;
//   - readControl: every ServerMessage goes to the E2EE client (Apply) and
//     then, unless it is E2EE-internal or the reply to one of the core's own
//     requests, to the app as a SERVER_MESSAGE event;
//   - readDatagrams: voice and ping datagrams;
//   - writeControl and writeVoice: the only writers of the control stream
//     and of datagrams / the 0x03 stream, fed by bounded queues, so no call
//     from the app ever blocks on the network;
//   - tick: E2EE timers (50 ms), pings (5 s), Stats (1 s).

const (
	controlQueue = 1024
	voiceQueue   = 16 // 320 ms of 20 ms frames
	// maxMissedPings unanswered pings count as a lost session.
	maxMissedPings = 3
	// ownReqTTL: a core request whose reply never came is forgotten after this.
	ownReqTTL = 60 * time.Second
)

type voiceItem struct {
	b    []byte
	ping bool // a ping datagram: never on the stream
}

type session struct {
	c    *Client
	r    *runner
	conn conn

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	ctrl  biStream
	ctrlR *wire.Reader
	out   chan []byte

	e2ee   *e2eeclient.Client // nil without ConnectOptions.e2ee
	self   atomic.Uint32
	synced atomic.Bool
	cfg    atomic.Pointer[pb.ServerConfig]
	hello  *pb.ServerHello

	mu      sync.Mutex
	own     map[uint32]time.Time               // the core's own requests awaiting a reply
	targets map[uint32]func(bool)              // voice_target requests awaiting their Result
	calls   map[uint32]func(*pb.ServerMessage) // core requests whose reply the core handles (camera)
	lostErr error
	removed error // our own UserRemoved: why the close that follows happens

	missed      atomic.Int32
	defined     targetSet // voice targets a VoiceTargetSet went out for (voice.go)
	voiceQ      chan voiceItem
	voiceUp     sendStream // writeVoice's only
	connectedAt time.Time

	// Camera video (camera.go): camOn when this session announced
	// camera-v1; view is its viewer side (nil without camera-v1).
	camOn      bool
	view       *camView
	camStreams atomic.Int32 // open 0x05 streams
	lossRecv   uint32       // the last Pong's counters, for the loss of a second
	lossLost   uint32

	st struct {
		voiceSent, voiceRecv, voiceDropped, undecryptable, viaStream atomic.Uint64
		bytesSent, bytesRecv                                         atomic.Uint64
		dgramRecv                                                    atomic.Uint32
	}
	rttMu   sync.Mutex
	srtt    float64 // smoothed datagram ping RTT, ms
	rttvar  float64
	haveRTT bool
	ctrlRTT float64
	pong    *pb.Pong
}

func newSession(c *Client, r *runner, cn conn) *session {
	ctx, cancel := context.WithCancel(r.ctx)
	s := &session{
		c: c, r: r, conn: cn, ctx: ctx, cancel: cancel,
		out:     make(chan []byte, controlQueue),
		voiceQ:  make(chan voiceItem, voiceQueue),
		own:     map[uint32]time.Time{},
		targets: map[uint32]func(bool){},
		calls:   map[uint32]func(*pb.ServerMessage){},
	}
	if c.cameraEnabled() {
		s.camOn = true
		s.view = newCamView(s)
	}
	if r.opts.GetE2Ee() {
		s.e2ee = e2eeclient.New(e2eeclient.Options{
			Send:   s.sendControl,
			NewReq: s.ownReq,
			Logf: func(format string, args ...any) {
				c.Logf(lnpb.LogLevel_LOG_LEVEL_WARN, "e2ee", format, args...)
			},
		})
	}
	// The watcher learns why the session ends; start it first so a Reject
	// closing the session is seen with its code.
	s.wg.Add(1)
	go s.watch()
	return s
}

// lost records why the session ended (the first reason wins) and stops it.
func (s *session) lost(err error) {
	s.mu.Lock()
	if s.lostErr == nil {
		s.lostErr = err
	}
	s.mu.Unlock()
	s.cancel()
}

func (s *session) lostReason() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.removed != nil {
		return s.removed
	}
	return s.lostErr
}

// closeErrFrom maps a transport error to a closeError (remote with the
// server's code when the session was closed by it).
func closeErrFrom(err error) error {
	var se *webtransport.SessionError
	if errors.As(err, &se) {
		return &closeError{code: wire.CloseCode(se.ErrorCode), message: se.Message, remote: se.Remote, err: err}
	}
	return &closeError{err: err}
}

// endErr is the reason for a failed read or write on the session: the close
// the watcher saw (given a moment to arrive), else err itself.
func (s *session) endErr(err error) error {
	var se *webtransport.SessionError
	if errors.As(err, &se) && se.Remote {
		return closeErrFrom(err)
	}
	select {
	case <-s.ctx.Done():
	case <-time.After(time.Second):
	}
	s.mu.Lock()
	le := s.lostErr
	s.mu.Unlock()
	if le != nil {
		return le
	}
	return closeErrFrom(err)
}

// close ends the session and waits for its goroutines.
func (s *session) close() {
	s.cancel()
	_ = s.conn.CloseWithError(0, "")
	s.wg.Wait()
	if s.e2ee != nil {
		s.e2ee.Reset()
	}
}

func (s *session) watch() {
	defer s.wg.Done()
	for {
		str, err := s.conn.AcceptUniStream(context.Background())
		if err != nil {
			s.lost(closeErrFrom(err))
			return
		}
		s.wg.Add(1)
		go s.readUni(str)
	}
}

// start runs the session's goroutines once the handshake is done.
func (s *session) start() {
	s.connectedAt = time.Now()
	s.synced.Store(true)
	s.wg.Add(5)
	go s.readControl()
	go s.readDatagrams()
	go s.writeControl()
	go s.writeVoice()
	go s.tick()
}

// wait blocks until the session ends and returns why (nil when the runner
// stopped it).
func (s *session) wait() error {
	<-s.ctx.Done()
	s.synced.Store(false)
	s.close()
	if s.view != nil {
		s.view.closeAll()
	}
	if s.r.ctx.Err() != nil {
		return nil
	}
	return s.lostReason()
}

// --- control stream ---------------------------------------------------------

// ownReq allocates a request id for the core's own requests (pings, E2EE
// key distribution): their replies are not forwarded to the app.
func (s *session) ownReq() uint32 {
	req := s.c.nextReq()
	s.mu.Lock()
	s.own[req] = time.Now()
	s.mu.Unlock()
	return req
}

func (s *session) takeOwn(req uint32) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.own[req]; ok {
		delete(s.own, req)
		return true
	}
	return false
}

// sendControl queues one ClientMessage for the control stream (the E2EE
// client's Send). It fails when the queue is full or the session is gone.
func (s *session) sendControl(m *pb.ClientMessage) error {
	b, err := wire.EncodeFrame(m)
	if err != nil {
		return err
	}
	if !s.enqueue(b) {
		return errors.New("libneo: control queue full or session closed")
	}
	return nil
}

func (s *session) enqueue(frame []byte) bool {
	select {
	case <-s.ctx.Done():
		return false
	default:
	}
	select {
	case s.out <- frame:
		return true
	default:
		return false
	}
}

func (s *session) writeControl() {
	defer s.wg.Done()
	for {
		select {
		case <-s.ctx.Done():
			return
		case b := <-s.out:
			if _, err := s.ctrl.Write(b); err != nil {
				s.lost(s.endErr(err))
				return
			}
			s.st.bytesSent.Add(uint64(len(b)))
		}
	}
}

func (s *session) readControl() {
	defer s.wg.Done()
	for {
		sm := &pb.ServerMessage{}
		if err := s.ctrlR.Read(sm); err != nil {
			if s.ctx.Err() != nil {
				return
			}
			if errors.Is(err, io.EOF) {
				err = io.ErrUnexpectedEOF
			}
			s.lost(s.endErr(err))
			return
		}
		s.st.bytesRecv.Add(uint64(proto.Size(sm)))
		s.onMessage(sm)
	}
}

// onMessage applies one ServerMessage and forwards it to the app unless it
// is E2EE-internal, the reply to one of the core's own requests (pings,
// E2EE, CameraStart / CameraStop / CameraWatch), or a KeyframeRequest for
// our own camera (routed to its Sender, camera.go).
func (s *session) onMessage(sm *pb.ServerMessage) {
	if s.e2ee != nil {
		for _, o := range s.e2ee.Apply(sm) {
			// Frames a sender key released from hold.
			s.deliverOpened(o, MonoNow(), false)
		}
	}
	if sm.Req != 0 {
		if fn := s.takeCall(sm.Req); fn != nil {
			fn(sm)
			return
		}
		if s.takeOwn(sm.Req) {
			if p := sm.GetPong(); p != nil {
				s.onPong(p)
			}
			return
		}
		s.mu.Lock()
		settle := s.targets[sm.Req]
		delete(s.targets, sm.Req)
		s.mu.Unlock()
		if settle != nil {
			r := sm.GetResult()
			settle(r == nil || r.Code == pb.Code_CODE_OK)
		}
	}
	if !s.camOnMessage(sm) {
		return // a KeyframeRequest for our camera
	}
	switch m := sm.Msg.(type) {
	case *pb.ServerMessage_SenderKey, *pb.ServerMessage_KeyRequest:
		return
	case *pb.ServerMessage_ServerConfig:
		s.cfg.Store(m.ServerConfig)
	case *pb.ServerMessage_UserRemoved:
		if self := s.self.Load(); self != 0 && m.UserRemoved.Session == self {
			f := fromClose(wire.RemoveCode(m.UserRemoved.Reason), m.UserRemoved.Message)
			s.mu.Lock()
			s.removed = &closeError{code: wire.CloseCode(f.closeCode), message: m.UserRemoved.Message, remote: true}
			s.mu.Unlock()
		}
	}
	b, err := proto.Marshal(sm)
	if err != nil {
		return
	}
	s.c.postWait(s.ctx.Done(), EventServerMessage, b)
}

// send sends the app's ClientMessage with a fresh req and returns it.
func (s *session) send(m *pb.ClientMessage) int64 {
	m.Req = s.c.nextReq()
	var settle func(bool)
	if vt := m.GetVoiceTarget(); vt != nil {
		s.defined.define(vt.Id)
	}
	if vt := m.GetVoiceTarget(); vt != nil && s.e2ee != nil {
		// The audience of the target follows the new definition at once
		// (docs/e2ee.md section 4.2); the Result settles it.
		settle = s.e2ee.ProposeTarget(vt.Id, vt.Targets)
		s.mu.Lock()
		s.targets[m.Req] = settle
		s.mu.Unlock()
	}
	b, err := wire.EncodeFrame(m)
	if err != nil {
		if settle != nil {
			s.dropTarget(m.Req, settle)
		}
		return ErrInvalid
	}
	if !s.enqueue(b) {
		if settle != nil {
			s.dropTarget(m.Req, settle)
		}
		if s.ctx.Err() != nil {
			return ErrState
		}
		return ErrWait
	}
	return int64(m.Req)
}

func (s *session) dropTarget(req uint32, settle func(bool)) {
	s.mu.Lock()
	delete(s.targets, req)
	s.mu.Unlock()
	settle(false)
}

// --- timers -----------------------------------------------------------------

func (s *session) tick() {
	defer s.wg.Done()
	pingEvery, statsEvery := s.c.knobs.pingEvery, s.c.knobs.statsEvery
	if pingEvery <= 0 {
		pingEvery = 5 * time.Second
	}
	if statsEvery <= 0 {
		statsEvery = time.Second
	}
	e2eeT := time.NewTicker(50 * time.Millisecond)
	pingT := time.NewTicker(pingEvery)
	statsT := time.NewTicker(statsEvery)
	defer e2eeT.Stop()
	defer pingT.Stop()
	defer statsT.Stop()
	// A first ping at once, so the RTT is known within a round trip.
	s.ping()
	for {
		select {
		case <-s.ctx.Done():
			return
		case now := <-e2eeT.C:
			if s.e2ee != nil {
				s.e2ee.Tick()
			}
			s.camTick(now)
		case <-pingT.C:
			if s.missed.Load() >= maxMissedPings {
				s.lost(errNoResponse)
				return
			}
			s.ping()
			s.pruneOwn()
		case <-statsT.C:
			s.camLink()
			s.c.PostMessage(EventStats, s.stats())
		}
	}
}

func (s *session) pruneOwn() {
	cut := time.Now().Add(-ownReqTTL)
	s.mu.Lock()
	for req, at := range s.own {
		if at.Before(cut) {
			delete(s.own, req)
		}
	}
	s.mu.Unlock()
}

// ping sends a control Ping (with our datagram stats) and a ping datagram,
// as the web client does every 5 s.
func (s *session) ping() {
	s.missed.Add(1)
	now := monoUs()
	s.rttMu.Lock()
	srtt, rttvar := s.srtt, s.rttvar
	s.rttMu.Unlock()
	_ = s.sendControl(&pb.ClientMessage{Req: s.ownReq(), Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{
		ClientTimeUs: now,
		DgramRecv:    s.st.dgramRecv.Load(),
		RttMs:        float32(srtt),
		RttVarMs:     float32(rttvar),
	}}})
	select {
	case s.voiceQ <- voiceItem{b: wire.AppendPing(nil, now), ping: true}:
	default:
	}
}

func (s *session) onPong(p *pb.Pong) {
	s.missed.Store(0)
	rtt := float64(int64(monoUs())-int64(p.ClientTimeUs)) / 1000
	s.rttMu.Lock()
	if rtt >= 0 && rtt < 600000 {
		s.ctrlRTT = rtt
	}
	s.pong = p
	s.rttMu.Unlock()
}

// onPingDatagram smooths the datagram RTT (RFC 6298, as the web client).
func (s *session) onPingDatagram(sentUs uint64) {
	r := float64(int64(monoUs())-int64(sentUs)) / 1000
	if r < 0 || r > 600000 {
		return
	}
	s.rttMu.Lock()
	defer s.rttMu.Unlock()
	if !s.haveRTT {
		s.srtt, s.rttvar, s.haveRTT = r, r/2, true
		return
	}
	d := s.srtt - r
	if d < 0 {
		d = -d
	}
	s.rttvar = 0.75*s.rttvar + 0.25*d
	s.srtt = 0.875*s.srtt + 0.125*r
}
