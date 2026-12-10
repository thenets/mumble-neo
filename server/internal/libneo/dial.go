package libneo

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/transport/relaymux"
)

// Which path an attempt takes, as web/src/net/dial.ts does it ("happy
// eyeballs"):
//
//   - QUIC (WebTransport) starts at once. If it fails, or is not ready after
//     RelayDelay, the WebSocket relay starts alongside it.
//   - Whichever is ready first is used and the other is closed.
//   - No relay advertised: QUIC alone. TRANSPORT_QUIC / TRANSPORT_RELAY
//     dial only that path.
//   - Both failed: one retriable "unreachable" error naming both.
//   - A relay session carries fallback_reason: why it is not on QUIC.
//
// Stateless: every attempt tries QUIC first again, so a network that
// regains UDP goes back to QUIC on the next reconnect.

// RelayDelay is how long QUIC gets on its own before the relay joins.
const RelayDelay = 2500 * time.Millisecond

const (
	quicIdleTimeout = 30 * time.Second
	quicKeepAlive   = 10 * time.Second
	relaySubproto   = "neo.v1" // transport.RelaySubprotocol
)

// dialError is both paths failing (or the only one).
type dialError struct {
	quic, relay error
}

func (e *dialError) Error() string {
	switch {
	case e.quic != nil && e.relay != nil:
		return fmt.Sprintf("could not reach the server over QUIC or the relay (QUIC: %v; relay: %v)", e.quic, e.relay)
	case e.relay != nil:
		return fmt.Sprintf("could not reach the server over the relay: %v", e.relay)
	default:
		return fmt.Sprintf("could not reach the server over QUIC: %v", e.quic)
	}
}

func (e *dialError) Unwrap() []error { return []error{e.quic, e.relay} }

// httpStatusError is a CONNECT or relay upgrade the server answered with a
// non-2xx status (403 Origin, 429 rate, 503 busy).
type httpStatusError struct{ status int }

func (e *httpStatusError) Error() string { return fmt.Sprintf("the server answered HTTP %d", e.status) }

type pathDialer func(ctx context.Context) (conn, error)

// dialed is the winner of a race.
type dialed struct {
	c        conn
	fallback string // why the relay is used, "" on QUIC
}

// race dials quic and relay (either may be nil when not allowed) as
// described above.
func race(ctx context.Context, quicD, relayD pathDialer, quicURL string, delay time.Duration, forced bool) (dialed, error) {
	switch {
	case quicD == nil && relayD == nil:
		return dialed{}, errors.New("libneo: no transport to dial")
	case quicD == nil:
		c, err := relayD(ctx)
		if err != nil {
			return dialed{}, &dialError{relay: err}
		}
		why := "The server offers no WebTransport URL."
		if forced {
			why = "The relay was forced (ConnectOptions.transport)."
		}
		return dialed{c: c, fallback: why}, nil
	case relayD == nil:
		c, err := quicD(ctx)
		if err != nil {
			return dialed{}, &dialError{quic: err}
		}
		return dialed{c: c}, nil
	}

	type result struct {
		c     conn
		err   error
		relay bool
	}
	ch := make(chan result, 2)
	qctx, qcancel := context.WithCancel(ctx)
	rctx, rcancel := context.WithCancel(ctx)
	// The contexts bound only the dials: cancelling them after a win leaves
	// the winner open (webtransport-go, quic-go and coder/websocket alike).
	defer qcancel()
	defer rcancel()
	go func() { c, err := quicD(qctx); ch <- result{c, err, false} }()
	pending := 1
	relayStarted := false
	startRelay := func() {
		if relayStarted {
			return
		}
		relayStarted = true
		pending++
		go func() { c, err := relayD(rctx); ch <- result{c, err, true} }()
	}
	// The loser may still connect after the race is decided: close it.
	closeLate := func(n int) {
		go func() {
			for ; n > 0; n-- {
				if r := <-ch; r.c != nil {
					_ = r.c.CloseWithError(0, "")
				}
			}
		}()
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	why := fmt.Sprintf("QUIC (%s) was not ready after %.1f s.", quicURL, delay.Seconds())
	var qerr, rerr error
	for pending > 0 {
		select {
		case <-timer.C:
			startRelay()
		case r := <-ch:
			pending--
			if r.err == nil {
				if r.relay {
					// QUIC wins a tie: one already waiting in the channel.
					select {
					case q := <-ch:
						pending--
						if q.err == nil && !q.relay {
							_ = r.c.CloseWithError(0, "")
							rcancel()
							closeLate(pending)
							return dialed{c: q.c}, nil
						}
					default:
					}
					qcancel()
					closeLate(pending)
					return dialed{c: r.c, fallback: why}, nil
				}
				rcancel()
				closeLate(pending)
				return dialed{c: r.c}, nil
			}
			if r.relay {
				rerr = r.err
			} else {
				qerr = r.err
				why = fmt.Sprintf("QUIC to %s failed: %v", quicURL, r.err)
				startRelay()
			}
		case <-ctx.Done():
			qcancel()
			rcancel()
			closeLate(pending)
			return dialed{}, ctx.Err()
		}
	}
	qcancel()
	rcancel()
	return dialed{}, &dialError{quic: qerr, relay: rerr}
}

// dialQUIC opens a WebTransport session at rawURL, pinning the QUIC
// certificate by the info's certHashes. No Origin header: the server
// accepts non-browser clients without one.
func dialQUIC(ctx context.Context, rawURL string, hashes [][32]byte, roots *x509.CertPool) (conn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	d := &webtransport.Dialer{
		TLSClientConfig: quicTLS(hostOf(u.Host), roots, hashes),
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			MaxIdleTimeout:                   quicIdleTimeout,
			KeepAlivePeriod:                  quicKeepAlive,
		},
	}
	rsp, sess, err := d.Dial(ctx, rawURL, http.Header{})
	if err != nil {
		_ = d.Close()
		if rsp != nil && (rsp.StatusCode < 200 || rsp.StatusCode >= 300) {
			return nil, &httpStatusError{status: rsp.StatusCode}
		}
		return nil, err
	}
	return &quicConn{Session: sess, dialer: d, authority: u.Host}, nil
}

// dialRelay opens the WebSocket relay at a wss:// URL: subprotocol neo.v1,
// the HTTPS certificate trusted as for the info fetch, no Origin header.
func dialRelay(ctx context.Context, rawURL string, roots *x509.CertPool, pins [][]byte) (conn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	ws, rsp, err := websocket.Dial(ctx, rawURL, &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: &http.Transport{
			TLSClientConfig:   httpsTLS(hostOf(u.Host), roots, pins),
			ForceAttemptHTTP2: false,
			Proxy:             nil,
			// Little unsent data in the kernel, as on the server.
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				nc, err := (&net.Dialer{}).DialContext(ctx, network, addr)
				if err == nil {
					relaymux.SetNotSentLowat(nc)
				}
				return nc, err
			},
		}},
		Subprotocols:    []string{relaySubproto},
		CompressionMode: websocket.CompressionDisabled,
	})
	if err != nil {
		var uc *UntrustedCertError
		if errors.As(err, &uc) {
			return nil, uc
		}
		if rsp != nil && rsp.StatusCode != http.StatusSwitchingProtocols {
			return nil, &httpStatusError{status: rsp.StatusCode}
		}
		return nil, err
	}
	ws.SetReadLimit(relaymux.MaxMessage)
	m := relaymux.New(ws, relaymux.Config{
		Role:        relaymux.Client,
		IdleTimeout: quicIdleTimeout,
		KeepAlive:   quicKeepAlive,
	})
	return &relayConn{m: m, authority: u.Host}, nil
}

// dialServer picks the dialers ConnectOptions.transport allows for info
// and races them.
func (c *Client) dialServer(ctx context.Context, info *serverInfo, opts *lnpb.ConnectOptions) (dialed, error) {
	roots, pins := c.knobs.rootCAs, opts.GetPinnedCertSha256()
	var quicD, relayD pathDialer
	quicD = func(ctx context.Context) (conn, error) { return dialQUIC(ctx, info.url, info.certHashes, roots) }
	if info.relayURL != "" {
		relayD = func(ctx context.Context) (conn, error) { return dialRelay(ctx, info.relayURL, roots, pins) }
	}
	forced := false
	switch opts.GetTransport() {
	case lnpb.Transport_TRANSPORT_QUIC:
		relayD = nil
	case lnpb.Transport_TRANSPORT_RELAY:
		if relayD == nil {
			return dialed{}, &dialError{relay: errors.New("the server offers no relay")}
		}
		quicD, forced = nil, true
	}
	delay := c.knobs.relayDelay
	if delay <= 0 {
		delay = RelayDelay
	}
	return race(ctx, quicD, relayD, info.url, delay, forced)
}
