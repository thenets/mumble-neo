package neoclient

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"

	"github.com/mumble-neo/server/internal/transport/relaymux"
)

// conn is the session a Client runs over: a WebTransport session (https://
// URL) or the WebSocket relay (wss:// URL). The relay reports errors with
// webtransport-go's types, so everything above this file is the same for
// both.
type conn interface {
	OpenStreamSync(ctx context.Context) (biStream, error)
	OpenUniStreamSync(ctx context.Context) (sendStream, error)
	AcceptUniStream(ctx context.Context) (recvStream, error)
	SendDatagram(b []byte) error
	ReceiveDatagram(ctx context.Context) ([]byte, error)
	Context() context.Context
	CloseWithError(code webtransport.SessionErrorCode, msg string) error
}

type biStream interface {
	io.Reader
	io.Writer
	Close() error
	CancelRead(webtransport.StreamErrorCode)
	CancelWrite(webtransport.StreamErrorCode)
	SetDeadline(time.Time) error
	SetReadDeadline(time.Time) error
	SetWriteDeadline(time.Time) error
}

type sendStream interface {
	io.Writer
	Close() error
	CancelWrite(webtransport.StreamErrorCode)
	SetWriteDeadline(time.Time) error
}

type recvStream interface {
	io.Reader
	CancelRead(webtransport.StreamErrorCode)
	SetReadDeadline(time.Time) error
}

// --- WebTransport ------------------------------------------------------------

type quicConn struct{ *webtransport.Session }

func (q quicConn) OpenStreamSync(ctx context.Context) (biStream, error) {
	s, err := q.Session.OpenStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (q quicConn) OpenUniStreamSync(ctx context.Context) (sendStream, error) {
	s, err := q.Session.OpenUniStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (q quicConn) AcceptUniStream(ctx context.Context) (recvStream, error) {
	s, err := q.Session.AcceptUniStream(ctx)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (c *Client) dialQUIC(ctx context.Context, rawURL string) (conn, error) {
	opts := c.opts
	c.dialer = &webtransport.Dialer{
		TLSClientConfig: c.tlsConfig(),
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			MaxIdleTimeout:                   opts.IdleTimeout,
			KeepAlivePeriod:                  opts.KeepAlive,
			InitialStreamReceiveWindow:       opts.StreamReceiveWindow,
			MaxStreamReceiveWindow:           opts.StreamReceiveWindow,
		},
	}
	hdr := http.Header{}
	if opts.Origin != "" {
		hdr.Set("Origin", opts.Origin)
	}
	rsp, sess, err := c.dialer.Dial(ctx, rawURL, hdr)
	if err != nil {
		c.dialer.Close()
		if rsp != nil && (rsp.StatusCode < 200 || rsp.StatusCode >= 300) {
			return nil, &HTTPError{Status: rsp.StatusCode}
		}
		return nil, fmt.Errorf("neoclient: dial %s: %w", rawURL, err)
	}
	return quicConn{sess}, nil
}

// --- relay -------------------------------------------------------------------

type relayConn struct{ m *relaymux.Mux }

func (r relayConn) OpenStreamSync(context.Context) (biStream, error) {
	s, err := r.m.OpenStream()
	if err != nil {
		return nil, err
	}
	return relayBidi{s}, nil
}

func (r relayConn) OpenUniStreamSync(context.Context) (sendStream, error) {
	s, err := r.m.OpenUniStream()
	if err != nil {
		return nil, err
	}
	return relaySend{s}, nil
}

func (r relayConn) AcceptUniStream(ctx context.Context) (recvStream, error) {
	s, err := r.m.AcceptUniStream(ctx)
	if err != nil {
		return nil, err
	}
	return relayRecv{s}, nil
}

func (r relayConn) SendDatagram(b []byte) error { return r.m.SendDatagram(b) }

func (r relayConn) ReceiveDatagram(ctx context.Context) ([]byte, error) {
	return r.m.ReceiveDatagram(ctx)
}

func (r relayConn) Context() context.Context { return r.m.Context() }

func (r relayConn) CloseWithError(code webtransport.SessionErrorCode, msg string) error {
	return r.m.CloseWithError(uint32(code), msg)
}

type relayBidi struct{ *relaymux.Stream }

func (s relayBidi) CancelRead(c webtransport.StreamErrorCode)  { s.Stream.CancelRead(uint32(c)) }
func (s relayBidi) CancelWrite(c webtransport.StreamErrorCode) { s.Stream.CancelWrite(uint32(c)) }

type relaySend struct{ *relaymux.SendStream }

func (s relaySend) CancelWrite(c webtransport.StreamErrorCode) { s.SendStream.CancelWrite(uint32(c)) }

type relayRecv struct{ *relaymux.ReceiveStream }

func (s relayRecv) CancelRead(c webtransport.StreamErrorCode) { s.ReceiveStream.CancelRead(uint32(c)) }

// dialRelay opens the WebSocket relay at a wss:// URL, the way a browser
// that cannot use QUIC does: subprotocol neo.v1, the Origin header, and
// Options.RelayHeader (a reverse proxy's X-Forwarded-For in tests).
func (c *Client) dialRelay(ctx context.Context, rawURL string) (conn, error) {
	opts := c.opts
	tlsConf := &tls.Config{RootCAs: opts.RootCAs, MinVersion: tls.VersionTLS12}
	// CertHashes pin the QUIC certificate; the HTTPS certificate of a
	// development server is self-signed (a browser has had the user accept
	// it to load the page at all), so with pinning in use it is not checked.
	if opts.InsecureSkipVerify || len(opts.CertHashes) > 0 {
		tlsConf.InsecureSkipVerify = true //nolint:gosec // see above
	}
	hdr := http.Header{}
	for k, v := range opts.RelayHeader {
		hdr[k] = append([]string(nil), v...)
	}
	if opts.Origin != "" {
		hdr.Set("Origin", opts.Origin)
	}
	ws, rsp, err := websocket.Dial(ctx, rawURL, &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: &http.Transport{
			TLSClientConfig:   tlsConf,
			ForceAttemptHTTP2: false,
		}},
		HTTPHeader:      hdr,
		Subprotocols:    []string{relaySubprotocol},
		CompressionMode: websocket.CompressionDisabled,
	})
	if err != nil {
		if rsp != nil && rsp.StatusCode != http.StatusSwitchingProtocols {
			return nil, &HTTPError{Status: rsp.StatusCode}
		}
		return nil, fmt.Errorf("neoclient: relay dial %s: %w", rawURL, err)
	}
	ws.SetReadLimit(relaymux.MaxMessage)
	return relayConn{relaymux.New(ws, relaymux.Config{
		Role:        relaymux.Client,
		IdleTimeout: opts.IdleTimeout,
		KeepAlive:   opts.KeepAlive,
	})}, nil
}

// relaySubprotocol mirrors transport.RelaySubprotocol (neoclient does not
// import the server's transport).
const relaySubprotocol = "neo.v1"
