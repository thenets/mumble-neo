package integration

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/netimpair"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/voiceprobe"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The WebSocket relay fallback (docs/protocol.md, "Relay"): peers whose UDP
// cannot reach the server join over wss:///neo/v1/ws on the TCP listener and
// get the same session as QUIC peers, in the same channels, with the same
// admission, bans and shutdown.

// relay joins a voice peer over the relay.
func (w *world) relay(t *testing.T, name string, id byte, opts ...neoclient.Options) *neoclient.Client {
	t.Helper()
	var o neoclient.Options
	if len(opts) > 0 {
		o = opts[0]
	}
	o.ProbeID = id
	return w.RelayClient(t, name, o)
}

func xff(addr string) http.Header { return http.Header{"X-Forwarded-For": {addr}} }

// TestRelayMixedPath: a relay peer and a QUIC peer in one channel see each
// other, chat, and hear each other's voice byte for byte, both ways; the
// relay peer's datagram ping and fallback stream work too.
func TestRelayMixedPath(t *testing.T) {
	w := newWorld(t)
	q := w.probe(t, "quic", 1)
	r := w.relay(t, "relay", 2)
	nd := w.relay(t, "relay-nodgram", 3, neoclient.Options{NoDatagrams: true})
	for _, c := range []*neoclient.Client{q, r, nd} {
		c.AwaitState(t, wait, "three users", func(s *neoclient.State) bool { return len(s.Users) == 3 })
	}
	if u := q.UserNamed("relay"); u == nil || u.GetFingerprint() != string(r.Fingerprint()) {
		t.Fatalf("the QUIC peer sees the relay peer as %v", u)
	}

	if err := r.Chat(ctx(t), "hello from the relay"); err != nil {
		t.Fatal(err)
	}
	q.AwaitChat(t, "hello from the relay", wait)
	if err := q.Chat(ctx(t), "hello from QUIC"); err != nil {
		t.Fatal(err)
	}
	r.AwaitChat(t, "hello from QUIC", wait)

	// QUIC -> relay and relay -> QUIC, as datagrams on both legs.
	talk(t, q, wire.TargetNormal, burst)
	if n := heard(t, r, q, 1, wire.ContextNormal); n < burst*9/10 {
		t.Fatalf("relay peer heard %d/%d frames", n, burst)
	}
	talk(t, r, wire.TargetNormal, burst)
	if n := heard(t, q, r, 2, wire.ContextNormal); n < burst*9/10 {
		t.Fatalf("QUIC peer heard %d/%d frames", n, burst)
	}
	if st := r.VoiceStats(); st.DatagramsSent < burst || st.DatagramsRecv < burst*9/10 {
		t.Fatalf("relay peer voice stats %+v: want datagrams both ways", st)
	}
	// The relay peer without datagrams uses the 0x03/0x13 streams.
	heard(t, nd, q, 1, wire.ContextNormal)
	talk(t, nd, wire.TargetNormal, burst)
	heard(t, q, nd, 3, wire.ContextNormal)
	heard(t, r, nd, 3, wire.ContextNormal)
	if st := nd.VoiceStats(); st.DatagramsSent != 0 || st.StreamSent < burst || st.DatagramsRecv != 0 {
		t.Fatalf("relay peer without datagrams: %+v", st)
	}

	if rtt, err := r.DatagramPing(ctx(t)); err != nil || rtt <= 0 {
		t.Fatalf("datagram ping over the relay: %v %v", rtt, err)
	}
	if _, err := r.Ping(ctx(t)); err != nil {
		t.Fatal(err)
	}
	// Admission counted it: no session stuck in the unauthenticated cap.
	m := w.Manager()
	if m == nil || m.Sessions() != 3 {
		t.Fatalf("manager sessions: %v", m)
	}
}

// TestRelayBlobs: avatars and attachments cross between paths in both
// directions, including a multi-megabyte attachment that spans many relay
// chunks.
func TestRelayBlobs(t *testing.T) {
	w := newWorld(t)
	q := w.Client(t, "quic")
	r := w.RelayClient(t, "relay")
	if _, err := q.WaitUser("relay", wait); err != nil {
		t.Fatal(err)
	}
	png := func(n int) []byte {
		b := make([]byte, n)
		_, _ = rand.Read(b)
		copy(b, "\x89PNG\r\n\x1a\n")
		return b
	}

	avatar := png(100 << 10)
	if _, err := r.BlobPut(ctx(t), pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", avatar); err != nil {
		t.Fatalf("avatar over the relay: %v", err)
	}
	sum := sha256.Sum256(avatar)
	rs := r.Session()
	q.AwaitState(t, wait, "relay peer's avatar", func(s *neoclient.State) bool {
		u := s.Users[rs]
		return u != nil && bytes.Equal(u.AvatarHash, sum[:])
	})
	if _, data, err := q.BlobGet(ctx(t), sum[:]); err != nil || !bytes.Equal(data, avatar) {
		t.Fatalf("QUIC fetch of the relay avatar: %v", err)
	}

	big := png(3 << 20)
	res, err := q.BlobPut(ctx(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", big)
	if err != nil {
		t.Fatal(err)
	}
	if _, data, err := r.BlobGet(ctx(t), res.Hash); err != nil || !bytes.Equal(data, big) {
		t.Fatalf("relay fetch of a 3 MiB attachment: %d bytes, %v", len(data), err)
	}
	res, err = r.BlobPut(ctx(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", png(2<<20))
	if err != nil {
		t.Fatalf("2 MiB upload over the relay: %v", err)
	}
	if _, err := r.Request(ctx(t), &pb.TextMessageSend{ChannelIds: []uint32{0}, Message: "look", Attachments: [][]byte{res.Hash}}); err != nil {
		t.Fatal(err)
	}
	if tm := q.AwaitChat(t, "look", wait); len(tm.Attachments) != 1 || !bytes.Equal(tm.Attachments[0], res.Hash) {
		t.Fatalf("attachment message %v", tm)
	}
	if _, _, err := q.BlobGet(ctx(t), res.Hash); err != nil {
		t.Fatal(err)
	}
}

// TestRelayScreenShare: a share from a relay peer reaches QUIC and relay
// viewers, and a QUIC share reaches a relay viewer, frames and share audio
// intact.
func TestRelayScreenShare(t *testing.T) {
	w := newWorld(t)
	share := neoclient.Options{ScreenShare: true}
	rs := w.relay(t, "relay-sharer", 1, share)
	qv := w.probe(t, "quic-viewer", 2, share)
	rv := w.relay(t, "relay-viewer", 3, share)
	for _, c := range []*neoclient.Client{rs, qv, rv} {
		c.AwaitState(t, wait, "three users", func(s *neoclient.State) bool { return len(s.Users) == 3 })
	}
	start := &pb.ScreenShareStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30, HasAudio: true, AudioChannels: 1}

	id, err := rs.ShareStart(ctx(t), start)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []*neoclient.Client{qv, rv} {
		v.AwaitState(t, wait, "share", func(s *neoclient.State) bool { return s.UserNamed("relay-sharer").ScreenShare.GetShareId() == id })
		if err := v.Watch(ctx(t), rs.Session(), true); err != nil {
			t.Fatal(err)
		}
	}
	gop := realGOP(t, 7)
	if _, err := rs.SendVideoGOP(id, 1, gop...); err != nil {
		t.Fatal(err)
	}
	from := rs.Session()
	for _, v := range []*neoclient.Client{qv, rv} {
		v.AwaitVideo(t, wait, "GOP from the relay sharer", func(gs []*neoclient.VideoGOP) bool { return gopsDone(gs, from) == 1 })
		g := v.VideoGOPs(from)[0]
		if len(g.Frames) != len(gop) {
			t.Fatalf("%s got %d frames", v.Self().GetName(), len(g.Frames))
		}
		for i, f := range g.Frames {
			if !bytes.Equal(f.Data, gop[i].Data) {
				t.Fatalf("%s: frame %d altered", v.Self().GetName(), i)
			}
		}
	}
	opus := voiceprobe.Frame(9, 1) // an encrypted body, as far as the server can tell
	for seq := uint16(0); seq < 10; seq += 2 {
		if err := rs.SendShareAudio(seq, opus, false, false); err != nil {
			t.Fatal(err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	for _, v := range []*neoclient.Client{qv, rv} {
		if err := v.WaitShareAudio(from, 5, wait); err != nil {
			t.Fatalf("%s: share audio: %v", v.Self().GetName(), err)
		}
	}

	// The other way: a QUIC share to a relay viewer.
	qid, err := qv.ShareStart(ctx(t), start)
	if err != nil {
		t.Fatal(err)
	}
	rv.AwaitState(t, wait, "QUIC share", func(s *neoclient.State) bool { return s.UserNamed("quic-viewer").ScreenShare.GetShareId() == qid })
	if err := rv.Watch(ctx(t), qv.Session(), true); err != nil {
		t.Fatal(err)
	}
	if _, err := qv.SendVideoGOP(qid, 1, realGOP(t, 3)...); err != nil {
		t.Fatal(err)
	}
	qs := qv.Session()
	rv.AwaitVideo(t, wait, "GOP from the QUIC sharer", func(gs []*neoclient.VideoGOP) bool { return gopsDone(gs, qs) == 1 })
}

// TestRelayRefusals: the relay admits with the WebTransport checks and
// shares their counters.
func TestRelayRefusals(t *testing.T) {
	t.Run("origin", func(t *testing.T) {
		w := newWorld(t)
		o := w.ClientOptions(t, "evil", neoclient.Options{Origin: "https://evil.example"})
		_, err := neoclient.Dial(ctx(t), w.RelayURL, o)
		var he *neoclient.HTTPError
		if !errors.As(err, &he) || he.Status != http.StatusForbidden {
			t.Fatalf("foreign origin: %v, want 403", err)
		}
	})
	t.Run("allowed origin", func(t *testing.T) {
		w := newWorld(t, neotest.Options{Configure: func(c *config.Config) { c.AllowedOrigins = []string{"https://app.example"} }})
		w.RelayClient(t, "app", neoclient.Options{Origin: "https://app.example"})
	})
	t.Run("rate limit", func(t *testing.T) {
		w := newWorld(t, neotest.Options{Transport: func(o *transport.Options) { o.ConnectRate, o.ConnectBurst = 0.001, 2 }})
		w.Client(t, "first")
		w.RelayClient(t, "second")
		_, err := neoclient.Dial(ctx(t), w.RelayURL, w.ClientOptions(t, "third"))
		var he *neoclient.HTTPError
		if !errors.As(err, &he) || he.Status != http.StatusTooManyRequests {
			t.Fatalf("third connection: %v, want 429", err)
		}
	})
	t.Run("unauthenticated cap shared with QUIC", func(t *testing.T) {
		w := newWorld(t, neotest.Options{Transport: func(o *transport.Options) { o.MaxUnauthenticated = 1 }})
		// A relay connection that never starts its handshake holds the
		// only slot.
		hold, _, err := websocket.Dial(ctx(t), w.RelayURL, &websocket.DialOptions{
			HTTPClient: &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
				InsecureSkipVerify: true, //nolint:gosec // the development certificate
			}}},
			HTTPHeader:   http.Header{"Origin": {w.BaseURL}},
			Subprotocols: []string{transport.RelaySubprotocol},
		})
		if err != nil {
			t.Fatal(err)
		}
		for _, url := range []string{w.RelayURL, w.URL} {
			_, err := neoclient.Dial(ctx(t), url, w.ClientOptions(t, "late"))
			var he *neoclient.HTTPError
			if !errors.As(err, &he) || he.Status != http.StatusServiceUnavailable {
				t.Fatalf("%s over the cap: %v, want 503", url, err)
			}
		}
		_ = hold.CloseNow() // the slot is released when the session ends
		deadline := time.Now().Add(wait)
		for {
			c, err := neoclient.Dial(ctx(t), w.RelayURL, w.ClientOptions(t, "relay"))
			if err == nil {
				c.Close()
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("slot never released: %v", err)
			}
			time.Sleep(50 * time.Millisecond)
		}
	})
	t.Run("relay certificate verified", func(t *testing.T) {
		// Pinning the QUIC certificate no longer waives the HTTPS one:
		// with no relay pin, the self-signed certificate is not trusted.
		w := newWorld(t)
		o := w.ClientOptions(t, "pinned")
		o.RelayCertHashes = nil
		if _, err := neoclient.Dial(ctx(t), w.RelayURL, o); err == nil || !strings.Contains(err.Error(), "certificate") {
			t.Fatalf("unpinned self-signed relay certificate: %v", err)
		}
		o.RelayCertHashes = [][32]byte{{1, 2, 3}}
		if _, err := neoclient.Dial(ctx(t), w.RelayURL, o); err == nil || !strings.Contains(err.Error(), "not pinned") {
			t.Fatalf("wrong relay pin: %v", err)
		}
		o.RelayCertHashes = w.RelayCertHashes
		c, err := neoclient.Dial(ctx(t), w.RelayURL, o)
		if err != nil {
			t.Fatalf("pinned relay certificate: %v", err)
		}
		c.Close()
	})
	t.Run("wrong authority", func(t *testing.T) {
		w := newWorld(t)
		rj := neoclient.JoinRejected(t, w.RelayURL, w.ClientOptions(t, "liar", neoclient.Options{Authority: "elsewhere.example:443"}))
		if rj.Reason != pb.RejectReason_REJECT_REASON_BAD_SIGNATURE {
			t.Fatalf("relay with a foreign authority: %v", rj)
		}
	})
}

// banVictim has admin ban victim (key and address) and returns the banned
// address from the ban list.
func banVictim(t *testing.T, w *world, admin, victim *neoclient.Client) []byte {
	t.Helper()
	if _, err := admin.WaitUser(victim.Self().GetName(), wait); err != nil {
		t.Fatal(err)
	}
	if _, err := neoclient.Call[*pb.Result](ctx(t), admin, &pb.Kick{Session: victim.Session(), Reason: "spam", Ban: true}); err != nil {
		t.Fatal(err)
	}
	ce, err := victim.AwaitClose(wait)
	if err != nil || ce.Code != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_BANNED) || !ce.Remote {
		t.Fatalf("victim closed with %+v, %v", ce, err)
	}
	bl, err := neoclient.Call[*pb.BanList](ctx(t), admin, &pb.BanListGet{})
	if err != nil || len(bl.Bans) != 1 {
		t.Fatalf("ban list %v, %v", bl, err)
	}
	return bl.Bans[0].Address
}

func addrOf(b []byte) netip.Addr {
	a, _ := netip.AddrFromSlice(b)
	return a.Unmap()
}

// TestRelayBanByForwardedAddress: behind a trusted proxy the relay peer's
// address is the one X-Forwarded-For names: the ban is on it, another
// identity from it is refused, other addresses (and the proxy itself) are
// not.
func TestRelayBanByForwardedAddress(t *testing.T) {
	w := newWorld(t, neotest.Options{Configure: func(c *config.Config) { c.TrustedProxies = []string{"127.0.0.1/32"} }})
	admin := w.admin(t, "admin")
	victim := w.RelayClient(t, "victim", neoclient.Options{RelayHeader: xff("198.51.100.20, 203.0.113.7"), AllowViolations: true})
	if a := addrOf(banVictim(t, w, admin, victim)); a != netip.MustParseAddr("203.0.113.7") {
		t.Fatalf("banned address %v, want 203.0.113.7", a)
	}
	rj := neoclient.JoinRejected(t, w.RelayURL, w.ClientOptions(t, "sock", neoclient.Options{RelayHeader: xff("203.0.113.7")}))
	if rj.Reason != pb.RejectReason_REJECT_REASON_BANNED {
		t.Fatalf("same forwarded address: %v", rj)
	}
	w.RelayClient(t, "neighbour", neoclient.Options{RelayHeader: xff("203.0.113.8")})
	w.RelayClient(t, "via-proxy", neoclient.Options{}) // the proxy's own address: not banned
	w.Client(t, "quic")                                // QUIC ignores X-Forwarded-For entirely
}

// TestRelaySpoofedForwardedForIgnored: without -trusted-proxies a client's
// X-Forwarded-For is ignored: the ban lands on its real address.
func TestRelaySpoofedForwardedForIgnored(t *testing.T) {
	w := newWorld(t)
	admin := w.admin(t, "admin")
	victim := w.RelayClient(t, "victim", neoclient.Options{RelayHeader: xff("203.0.113.7"), AllowViolations: true})
	if a := addrOf(banVictim(t, w, admin, victim)); a != netip.MustParseAddr("127.0.0.1") {
		t.Fatalf("banned address %v, want the real 127.0.0.1", a)
	}
	// The real address is banned on both paths, whatever header is sent.
	for _, url := range []string{w.RelayURL, w.URL} {
		rj := neoclient.JoinRejected(t, url, w.ClientOptions(t, "sock", neoclient.Options{RelayHeader: xff("198.51.100.1")}))
		if rj.Reason != pb.RejectReason_REJECT_REASON_BANNED {
			t.Fatalf("%s: %v", url, rj)
		}
	}
}

// TestRelayShutdownClose: a server shutting down closes relay sessions with
// 205 like QUIC ones, and a client can rejoin over the relay after restart.
func TestRelayShutdownClose(t *testing.T) {
	w := newWorld(t)
	r := w.RelayClient(t, "relay", neoclient.Options{AllowViolations: true})
	q := w.Client(t, "quic", neoclient.Options{AllowViolations: true})
	w.Restart(t)
	for _, c := range []*neoclient.Client{r, q} {
		ce, err := c.AwaitClose(wait)
		if err != nil {
			t.Fatal(err)
		}
		if ce.Code != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN) || !ce.Remote {
			t.Fatalf("%s closed with %+v", c.Self().GetName(), ce)
		}
	}
	w.RelayClient(t, "relay-again")
}

// TestRelayIdleTimeout: a relay peer whose TCP path goes silent (netimpair
// Cut: no FIN, no RST) is removed with TIMEOUT after the idle timeout, and
// the client notices too.
func TestRelayIdleTimeout(t *testing.T) {
	const idle = 2 * time.Second
	w := newWorld(t, neotest.Options{IdleTimeout: idle})
	p := w.Impair(t, netimpair.Config{})
	a := w.RelayClientVia(t, p.Addr, "doomed", neoclient.Options{AllowViolations: true})
	b := w.Client(t, "watcher")
	as := a.Session()
	if _, err := b.WaitUser("doomed", wait); err != nil {
		t.Fatal(err)
	}
	mark := b.Mark()
	cut := time.Now()
	p.Cut()
	rm := neoclient.AwaitSince(t, b, mark, idle+3*time.Second, func(m *pb.UserRemoved) bool { return m.Session == as })
	took := time.Since(cut)
	if rm.Reason != pb.RemoveReason_REMOVE_REASON_TIMEOUT {
		t.Fatalf("removed with %v, want TIMEOUT", rm.Reason)
	}
	if took < idle/2 {
		t.Fatalf("removed after %s, before the %s idle timeout", took, idle)
	}
	ce, err := a.AwaitClose(idle + 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if !ce.IdleTimeout() {
		t.Fatalf("client side ended with %v, want an idle timeout", ce)
	}
}

// TestRelayThroughProxy: a relay session through a TCP proxy with latency
// and jitter carries control and voice both ways, with the proxy's
// authority signed into the handshake. (netimpair's Cut discards TCP bytes
// rather than holding them, so a cut-and-restore cannot be survived by any
// TCP stream and is not tested here.)
func TestRelayThroughProxy(t *testing.T) {
	w := newWorld(t)
	p := w.Impair(t, netimpair.Config{Latency: 20 * time.Millisecond, Jitter: 5 * time.Millisecond})
	a := w.RelayClientVia(t, p.Addr, "proxied", neoclient.Options{ProbeID: 1})
	b := w.probe(t, "direct", 2)
	if _, err := b.WaitUser("proxied", wait); err != nil {
		t.Fatal(err)
	}
	if got := a.State().Self().GetName(); got != "proxied" {
		t.Fatalf("self %q", got)
	}
	talk(t, a, wire.TargetNormal, burst)
	heard(t, b, a, 1, wire.ContextNormal)
	talk(t, b, wire.TargetNormal, burst)
	heard(t, a, b, 2, wire.ContextNormal)
	if err := a.Chat(ctx(t), "still here"); err != nil {
		t.Fatal(err)
	}
	b.AwaitChat(t, "still here", wait)
	select {
	case <-a.Closed():
		t.Fatalf("session closed: %v", a.CloseErr())
	default:
	}
}

// hostRewritingProxy is a TLS reverse proxy in front of the server that does
// what Caddy does by default for an https:// upstream: the upstream request's
// Host is the upstream's address, and the client's Host is passed on in
// X-Forwarded-Host (with X-Forwarded-For and -Proto). It carries WebSocket
// upgrades. It returns the proxy's host:port and the hash of its own TLS
// certificate (what a client dialling it pins).
func hostRewritingProxy(t *testing.T, w *world) (string, [][32]byte) {
	t.Helper()
	target, err := url.Parse(w.BaseURL)
	if err != nil {
		t.Fatal(err)
	}
	rp := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target) // Out.Host = "": the upstream's host:port
			r.SetXForwarded()
		},
		Transport: &http.Transport{TLSClientConfig: &tls.Config{
			InsecureSkipVerify: true, //nolint:gosec // the development certificate
		}},
	}
	p := httptest.NewTLSServer(rp)
	t.Cleanup(p.Close)
	return strings.TrimPrefix(p.URL, "https://"), [][32]byte{sha256.Sum256(p.Certificate().Raw)}
}

// TestRelayBehindHostRewritingProxy: behind a trusted proxy that rewrites
// Host (Caddy's default for an HTTPS upstream, as in docs/deployment.md), the
// relay checks the Origin against, and verifies the handshake with, the host
// the browser dialled, from X-Forwarded-Host. From a proxy that is not
// trusted, X-Forwarded-Host is ignored and the request is refused as before.
func TestRelayBehindHostRewritingProxy(t *testing.T) {
	t.Run("trusted", func(t *testing.T) {
		w := newWorld(t, neotest.Options{Configure: func(c *config.Config) { c.TrustedProxies = []string{"127.0.0.1/32"} }})
		addr, pin := hostRewritingProxy(t, w)
		a := w.RelayClientVia(t, addr, "proxied", neoclient.Options{ProbeID: 1, RelayCertHashes: pin})
		b := w.probe(t, "direct", 2)
		if _, err := b.WaitUser("proxied", wait); err != nil {
			t.Fatal(err)
		}
		talk(t, a, wire.TargetNormal, burst)
		heard(t, b, a, 1, wire.ContextNormal)
		talk(t, b, wire.TargetNormal, burst)
		heard(t, a, b, 2, wire.ContextNormal)
	})
	t.Run("untrusted", func(t *testing.T) {
		w := newWorld(t)
		addr, pin := hostRewritingProxy(t, w)
		o := w.ClientOptions(t, "proxied", neoclient.Options{Origin: "https://" + addr, RelayCertHashes: pin})
		_, err := neoclient.Dial(ctx(t), "wss://"+addr+"/neo/v1/ws", o)
		var he *neoclient.HTTPError
		if !errors.As(err, &he) || he.Status != http.StatusForbidden {
			t.Fatalf("X-Forwarded-Host from an untrusted proxy: %v, want 403", err)
		}
	})
}
