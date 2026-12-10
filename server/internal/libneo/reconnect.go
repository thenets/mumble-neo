package libneo

import (
	"context"
	"math"
	"math/rand/v2"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// The connection loop, as web/src/net/session.ts runs it:
//
//	CONNECTING (info, dial) → HANDSHAKING → SYNCING → CONNECTED
//	                                         ↘ RECONNECTING ↺ / FAILED
//
//   - A failure before the first ServerSync of a neo_connect ends in FAILED
//     (the join screen shows the error; retrying is the user's call).
//   - After a sync, losing the session schedules a reconnect with backoff
//     min(500·2^n, 15000) ms ±20 % (n counts failures since the last sync),
//     unless the error is fatal (not retriable: banned, kicked, wrong
//     password, replaced, untrusted certificate, ...) or auto_reconnect is
//     off: then FAILED.
//   - /api/v1/info is fetched again on every attempt (the QUIC certificate
//     rotates), and every attempt races QUIC and the relay again.
//   - A key link code is spent by the first successful join and not sent
//     again on reconnects.

// backoffDelay is the wait before reconnect n (0-based).
func backoffDelay(n int) time.Duration {
	base := math.Min(500*math.Pow(2, math.Min(float64(n), 30)), 15000)
	return time.Duration(math.Round(base*(1+(rand.Float64()*2-1)*0.2))) * time.Millisecond
}

// runner is one neo_connect's loop.
type runner struct {
	c      *Client
	opts   *lnpb.ConnectOptions // the loop's own copy (link_code and admin_token are cleared after use)
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
	wake   chan struct{}

	reconnecting bool // waiting to retry; guarded by c.mu

	// Owned by the loop goroutine.
	attempt    uint32
	failures   int
	everSynced bool
	info       *lnpb.ServerInfo
	transport  pb.SessionTransport
	fallback   string
	session    uint32
}

func newRunner(c *Client, opts *lnpb.ConnectOptions) *runner {
	ctx, cancel := context.WithCancel(context.Background())
	return &runner{c: c, opts: opts, ctx: ctx, cancel: cancel, done: make(chan struct{}), wake: make(chan struct{}, 1)}
}

// status posts a Status for the current attempt; f, when set, is why it
// failed.
func (r *runner) status(phase lnpb.Phase, f *failure, mod ...func(*lnpb.Status)) {
	st := &lnpb.Status{
		Phase:          phase,
		Attempt:        r.attempt,
		Transport:      r.transport,
		FallbackReason: r.fallback,
		Session:        r.session,
	}
	if r.info != nil {
		st.Server = proto.Clone(r.info).(*lnpb.ServerInfo)
	}
	if f != nil {
		st.Error = f.msg
		st.ErrorCode = f.code
		st.CloseCode = f.closeCode
		st.Fatal = f.fatal
		st.BanExpiresUnix = f.banUntil
		st.UntrustedCert = f.untrusted
	}
	for _, m := range mod {
		m(st)
	}
	r.c.postWaitMessage(r.ctx.Done(), EventStatus, st)
}

func (r *runner) loop() {
	defer close(r.done)
	for {
		r.attempt++
		err := r.once()
		if r.ctx.Err() != nil {
			return
		}
		f := classify(err)
		r.session = 0
		r.c.Logf(lnpb.LogLevel_LOG_LEVEL_INFO, "session", "attempt %d ended: %s", r.attempt, f.msg)
		if f.fatal || !r.everSynced || !r.opts.GetAutoReconnect() {
			r.c.camEnd(lnpb.CameraStopReason_CAMERA_STOP_REASON_DISCONNECTED, f.msg)
			r.status(lnpb.Phase_PHASE_FAILED, &f)
			return
		}
		delay := r.c.backoff(r.failures)
		r.failures++
		r.c.mu.Lock()
		r.reconnecting = true
		r.c.mu.Unlock()
		r.status(lnpb.Phase_PHASE_RECONNECTING, &f, func(st *lnpb.Status) {
			st.Attempt = r.attempt + 1
			st.RetryInMs = uint32(delay / time.Millisecond)
		})
		t := time.NewTimer(delay)
		select {
		case <-t.C:
		case <-r.wake:
			t.Stop()
		case <-r.ctx.Done():
			t.Stop()
		}
		r.c.mu.Lock()
		r.reconnecting = false
		r.c.mu.Unlock()
		select { // a RetryNow that raced the timer
		case <-r.wake:
		default:
		}
		if r.ctx.Err() != nil {
			return
		}
	}
}

func (c *Client) backoff(n int) time.Duration {
	if c.knobs.backoff != nil {
		return c.knobs.backoff(n)
	}
	return backoffDelay(n)
}

// once runs one attempt and, when it syncs, the session until it ends.
func (r *runner) once() error {
	c := r.c
	r.status(lnpb.Phase_PHASE_CONNECTING, nil)
	base, err := baseURL(r.opts.GetAddress())
	if err != nil {
		return &infoError{msg: err.Error(), code: "unreachable", fatal: true}
	}
	info, err := fetchInfo(r.ctx, base, c.knobs.rootCAs, r.opts.GetPinnedCertSha256(), c.stepTimeout())
	if err != nil {
		return err
	}
	r.info = info.proto()
	d, err := c.dialServer(r.ctx, info, r.opts)
	if err != nil {
		return err
	}
	r.transport, r.fallback = d.c.Transport(), d.fallback
	s := newSession(c, r, d.c)
	r.status(lnpb.Phase_PHASE_HANDSHAKING, nil)
	if err := s.handshake(s.ctx); err != nil {
		s.close()
		return err
	}
	r.everSynced, r.failures = true, 0
	r.opts.LinkCode, r.opts.AdminToken = "", ""
	r.session = s.self.Load()
	r.info.SessionProtocol = s.hello.GetProtoMajor()
	if cfg := s.cfg.Load(); cfg != nil {
		r.info.Config = proto.Clone(cfg).(*pb.ServerConfig)
	}
	c.sess.Store(s)
	r.status(lnpb.Phase_PHASE_CONNECTED, nil)
	s.start()
	c.camAttach(s)
	err = s.wait()
	c.sess.CompareAndSwap(s, nil)
	c.camDetach(s)
	return err
}

// --- the ABI's connection calls ----------------------------------------------

// Connect starts connecting with opts (an lnpb.ConnectOptions); progress
// comes as Status events. A connection already running or retrying is
// stopped first (without an IDLE Status) and replaced.
func (c *Client) Connect(opts []byte) int32 {
	var o lnpb.ConnectOptions
	if err := proto.Unmarshal(opts, &o); err != nil || o.GetAddress() == "" {
		return ErrInvalid
	}
	if _, err := identity.ParsePublicKey(c.cfg.GetIdentitySpki()); err != nil {
		c.Logf(lnpb.LogLevel_LOG_LEVEL_ERROR, "session", "ClientConfig.identity_spki is not a P-256 SPKI: cannot connect")
		return ErrInvalid
	}
	for _, p := range o.GetPinnedCertSha256() {
		if len(p) != 32 {
			return ErrInvalid
		}
	}
	c.runMu.Lock()
	defer c.runMu.Unlock()
	c.stopRun()
	r := newRunner(c, &o)
	c.mu.Lock()
	c.run = r
	c.mu.Unlock()
	go r.loop()
	return OK
}

// stopRun stops the current loop, if any, and waits for it. It reports
// whether there was one. Callers hold runMu.
func (c *Client) stopRun() bool {
	c.mu.Lock()
	r := c.run
	c.run = nil
	c.mu.Unlock()
	if r == nil {
		return false
	}
	r.cancel()
	<-r.done
	return true
}

// Disconnect closes the session and stops reconnecting; a Status in
// PHASE_IDLE follows unless the client was idle already.
func (c *Client) Disconnect() int32 {
	c.runMu.Lock()
	defer c.runMu.Unlock()
	if c.stopRun() {
		c.camEnd(lnpb.CameraStopReason_CAMERA_STOP_REASON_DISCONNECTED, "disconnected")
		c.postWaitMessage(nil, EventStatus, &lnpb.Status{Phase: lnpb.Phase_PHASE_IDLE})
	}
	return OK
}

// RetryNow skips the wait before the next reconnect attempt. It fails with
// ErrState when the client is not waiting to reconnect.
func (c *Client) RetryNow() int32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.run == nil || !c.run.reconnecting {
		return ErrState
	}
	select {
	case c.run.wake <- struct{}{}:
	default:
	}
	return OK
}
