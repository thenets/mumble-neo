package classictest

import (
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
)

// These tests prove mumblewire and cryptstate against the real thing: a
// private murmur (mumble-server 1.5) with two classictest clients. They are
// skipped when no murmur binary is found (MUMBLE_SERVER_BIN, else
// mumble-server or murmurd on PATH). The stay-connected soak lasts
// MURMUR_SOAK (default 20s; 0 skips it, as does -short): twice murmur's
// idle timeout, which these tests set to 10 s (murmurTimeout). murmur sweeps
// for idle clients every few seconds, so one that stops pinging is dropped
// about 15 s in, well inside the soak. (With murmur's default 30 s timeout a
// 30 s soak could end before the drop.)

func murmurBinary(t *testing.T) string {
	t.Helper()
	if p := os.Getenv("MUMBLE_SERVER_BIN"); p != "" {
		return p
	}
	for _, name := range []string{"mumble-server", "murmurd"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	t.Skip("no mumble-server/murmurd binary (set MUMBLE_SERVER_BIN)")
	return ""
}

// freePort returns a port free on 127.0.0.1 for both TCP and UDP (racy, but
// good enough for a test), never 4096.
func freePort(t *testing.T) int {
	t.Helper()
	for range 50 {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := l.Addr().(*net.TCPAddr).Port
		u, err := net.ListenPacket("udp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
		l.Close()
		if err != nil || port == 4096 {
			continue
		}
		u.Close()
		return port
	}
	t.Fatal("no free port")
	return 0
}

// startMurmur runs a private murmur on 127.0.0.1 with its own sqlite
// database, and returns its address once it accepts connections.
func startMurmur(t *testing.T, bin string) string {
	t.Helper()
	dir := t.TempDir()
	port := freePort(t)
	ini := fmt.Sprintf(`database=%s
host=127.0.0.1
port=%d
ice=""
logfile=%s
pidfile=
welcometext="classictest"
users=100
allowping=true
autobanAttempts=0
registerName=
opusthreshold=0
timeout=%d
`, filepath.Join(dir, "murmur.sqlite"), port, filepath.Join(dir, "murmur.log"), int(murmurTimeout/time.Second))
	iniPath := filepath.Join(dir, "murmur.ini")
	if err := os.WriteFile(iniPath, []byte(ini), 0o600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	cmd := exec.Command(bin, "-fg", "-ini", iniPath)
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	dumpLog := func() {
		logBytes, _ := os.ReadFile(filepath.Join(dir, "murmur.log"))
		t.Logf("murmur output:\n%s\nmurmur log:\n%s", out.String(), logBytes)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		<-exited
		if t.Failed() {
			dumpLog()
		}
	})

	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	deadline := time.Now().Add(15 * time.Second)
	for {
		select {
		case err := <-exited:
			exited <- err
			t.Fatalf("murmur exited early: %v", err)
		default:
		}
		if c, err := net.DialTimeout("tcp", addr, 200*time.Millisecond); err == nil {
			c.Close()
			return addr
		}
		if time.Now().After(deadline) {
			t.Fatal("murmur did not start listening")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// murmurTimeout is the idle timeout the private murmur runs with (its
// default is 30 s). The soak outlasts it, twice over.
const murmurTimeout = 10 * time.Second

func soakDuration(t *testing.T) time.Duration {
	if testing.Short() {
		return 0
	}
	if s := os.Getenv("MURMUR_SOAK"); s != "" {
		d, err := time.ParseDuration(s)
		if err != nil {
			t.Fatalf("MURMUR_SOAK: %v", err)
		}
		return d
	}
	return 2 * murmurTimeout
}

var (
	v14 = mumblewire.MakeVersion(1, 4, 0)
	v15 = mumblewire.MakeVersion(1, 5, 0)
)

// TestMurmurInterop: for each UDP format, and for a legacy and a protobuf
// client talking to each other through murmur's re-encoding.
func TestMurmurInterop(t *testing.T) {
	t.Parallel() // alongside TestMurmurResync: each run has its own murmur
	bin := murmurBinary(t)
	soak := soakDuration(t)
	for _, tc := range []struct {
		name   string
		va, vb mumblewire.Version
	}{
		{"protobuf", v15, v15},
		{"legacy", v14, v14},
		{"mixed", v14, v15},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			addr := startMurmur(t, bin)
			s := soak
			if tc.name == "mixed" {
				s = 0 // the two pure runs soak; this one checks re-encoding
			}
			runInterop(t, addr, tc.va, tc.vb, s)
		})
	}
}

func runInterop(t *testing.T, addr string, va, vb mumblewire.Version, soak time.Duration) {
	ctx, cancel := context.WithTimeout(context.Background(), soak+90*time.Second)
	defer cancel()

	cert, err := SelfSignedCert("alice")
	if err != nil {
		t.Fatal(err)
	}
	dial := func(name string, v mumblewire.Version, cert *tls.Certificate) *Client {
		t.Helper()
		c, err := Dial(ctx, Config{
			Addr: addr, Username: name, Version: v, Certificate: cert,
			PingInterval: time.Second,
			Logf:         t.Logf,
		})
		if err != nil {
			t.Fatalf("dial %s: %v", name, err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	a := dial("alice", va, &cert)
	b := dial("bob", vb, nil)

	// Version gating of the UDP format: murmur 1.5 picks by the client's
	// announced version.
	if a.ServerVersion() < v15 {
		t.Fatalf("server version %s", a.ServerVersion())
	}
	for _, c := range []struct {
		cl *Client
		v  mumblewire.Version
	}{{a, va}, {b, vb}} {
		if want := mumblewire.FormatFor(c.v); c.cl.Format() != want {
			t.Fatalf("format %s, want %s", c.cl.Format(), want)
		}
	}

	// Both connect and see each other; murmur reports alice's certificate
	// hash, so the TLS client certificate went through.
	ub, err := a.WaitUser(ctx, "bob")
	if err != nil {
		t.Fatal(err)
	}
	ua, err := b.WaitUser(ctx, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if ub.GetSession() != b.Session() || ua.GetSession() != a.Session() {
		t.Fatalf("sessions: a sees bob=%d (is %d), b sees alice=%d (is %d)",
			ub.GetSession(), b.Session(), ua.GetSession(), a.Session())
	}
	if got, want := ua.GetHash(), CertHash(cert); got != want {
		t.Errorf("alice's hash as bob sees it = %q, want %q", got, want)
	}
	if len(a.Channels()) == 0 {
		t.Error("no channels")
	}

	// UDP ping round trip: murmur decrypted our packet and we decrypted its
	// reply, so cryptstate interoperates both ways.
	for _, c := range []*Client{a, b} {
		rtt, err := pingUDP(ctx, c)
		if err != nil {
			t.Fatalf("UDP ping: %v", err)
		}
		t.Logf("UDP ping rtt %v", rtt)
	}
	// murmur's TCP Ping replies carry its own decrypt counters for us.
	waitServerGood(t, ctx, a, 1)
	waitServerGood(t, ctx, b, 1)

	// Voice A -> B over UDP, and back.
	talk(t, ctx, a, b, 0, PathUDP, PathUDP)
	talk(t, ctx, b, a, 1000, PathUDP, PathUDP)

	// Over the TCP tunnel both ways: once B has sent a UDPTunnel message,
	// murmur tunnels B's incoming voice too.
	for _, c := range []*Client{a, b} {
		if err := c.SetTunnel(true); err != nil {
			t.Fatal(err)
		}
		if err := c.SyncTCP(ctx); err != nil {
			t.Fatal(err)
		}
	}
	talk(t, ctx, a, b, 2000, PathTunnel, PathTunnel)
	talk(t, ctx, b, a, 3000, PathTunnel, PathTunnel)

	// Back to UDP: A's voice over UDP still reaches B through the tunnel
	// (murmur switches a client back to UDP only when it sends UDP voice);
	// then B talks over UDP, and A, who sent UDP voice, gets it over UDP.
	for _, c := range []*Client{a, b} {
		if err := c.SetTunnel(false); err != nil {
			t.Fatal(err)
		}
		if err := c.WaitUDP(ctx); err != nil {
			t.Fatal(err)
		}
	}
	talk(t, ctx, a, b, 4000, PathUDP, PathTunnel)
	talk(t, ctx, b, a, 5000, PathUDP, PathUDP)

	if soak <= 0 {
		return
	}
	// Stay connected, pinging, for the soak.
	before := [2]Stats{a.Stats(), b.Stats()}
	t.Logf("soaking for %v", soak)
	timer := time.NewTimer(soak)
	defer timer.Stop()
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
soakLoop:
	for {
		select {
		case <-timer.C:
			break soakLoop
		case <-a.Done():
			t.Fatalf("alice disconnected: %v", a.Err())
		case <-b.Done():
			t.Fatalf("bob disconnected: %v", b.Err())
		case <-tick.C:
			for _, c := range []*Client{a, b} {
				if !c.UDPWorking() {
					t.Fatalf("UDP stopped working: %+v", c.Stats())
				}
			}
		}
	}
	for i, c := range []*Client{a, b} {
		if _, err := pingUDP(ctx, c); err != nil {
			t.Fatalf("UDP ping after soak: %v", err)
		}
		s := c.Stats()
		minPongs := int(soak/time.Second) / 2
		if s.TCPPongs-before[i].TCPPongs < minPongs || s.UDPPongs-before[i].UDPPongs < minPongs {
			t.Fatalf("too few pongs during the soak: %+v (before %+v)", s, before[i])
		}
		if s.Server.GetGood() <= before[i].Server.GetGood() || s.Late != 0 || s.Lost != 0 || s.Resync != 0 {
			t.Fatalf("stats after soak: %+v server %v", s, s.Server)
		}
		t.Logf("after soak: %d TCP and %d UDP pongs, we decrypted %d, murmur decrypted %d of ours",
			s.TCPPongs, s.UDPPongs, s.Good, s.Server.GetGood())
	}
	talk(t, ctx, a, b, 6000, PathUDP, PathUDP)
}

func waitServerGood(t *testing.T, ctx context.Context, c *Client, n uint32) {
	t.Helper()
	if err := c.Wait(ctx, func(c *Client) bool {
		s := c.Stats()
		return s.Server != nil && s.Server.GetGood() >= n
	}); err != nil {
		t.Fatalf("murmur never reported decrypting our UDP packets: %v (%+v)", err, c.Stats())
	}
}

// talk sends a 25-packet talk spurt (20 ms apart, last one a terminator)
// from one client and checks the other receives all of it, intact, in
// order, by the expected paths.
//
// One loss is murmur's, not ours, and allowed: before decrypting a UDP
// packet from a known client, murmur tries to parse the *encrypted* bytes as
// an unencrypted ping (Server::run, for server-browser pings), and when the
// first byte (our IV byte) is 0x01 the rest often parses as a protobuf
// MumbleUDP.Ping, so murmur answers it as a ping and drops it. Real clients
// lose the same packet; mumble-neo's gateway should decrypt known peers
// first.
func talk(t *testing.T, ctx context.Context, from, to *Client, seq0 uint64, sendVia, recvVia Path) {
	t.Helper()
	const n = 25
	drain(to)
	sent := make([]mumblewire.Audio, n)
	maySkip := make([]bool, n)
	for i := range sent {
		opus := bytes.Repeat([]byte{byte(seq0/1000 + 1), byte(i)}, 20+i) // fake but distinct Opus bytes
		sent[i] = mumblewire.Audio{
			TargetOrContext: mumblewire.TargetNormal,
			FrameNumber:     seq0 + uint64(2*i), // 20 ms packets count 2 x 10 ms frames
			Opus:            opus,
			Terminator:      i == n-1,
		}
		via, err := from.SendAudio(sent[i])
		if err != nil {
			t.Fatalf("send: %v", err)
		}
		if via != sendVia {
			t.Fatalf("sent via %s, want %s", via, sendVia)
		}
		if via == PathUDP {
			from.cryptMu.Lock()
			maySkip[i] = from.lastIVByte == 0x01
			from.cryptMu.Unlock()
		}
		time.Sleep(20 * time.Millisecond)
	}
	timeout := time.After(3 * time.Second)
	j := 0 // next expected packet
	for j < n {
		select {
		case r := <-to.Audio():
			if r.Sender != from.Session() {
				continue
			}
			for j < n-1 && maySkip[j] && r.FrameNumber != sent[j].FrameNumber {
				t.Logf("packet %d (IV byte 0x01) eaten by murmur, as expected", j)
				j++
			}
			w := sent[j]
			if r.FrameNumber != w.FrameNumber || !bytes.Equal(r.Opus, w.Opus) || r.Terminator != w.Terminator ||
				r.TargetOrContext != mumblewire.ContextNormal || r.Via != recvVia {
				t.Fatalf("packet %d: got seq %d term %v ctx %d via %s (%d bytes), want seq %d term %v via %s (%d bytes)",
					j, r.FrameNumber, r.Terminator, r.TargetOrContext, r.Via, len(r.Opus),
					w.FrameNumber, w.Terminator, recvVia, len(w.Opus))
			}
			j++
		case <-timeout:
			for ; j < n && maySkip[j]; j++ {
			}
			if j < n {
				t.Fatalf("packet %d of %d never arrived (%s -> %s)", j, n, sendVia, recvVia)
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
}

// pingUDP is PingUDP with up to three 1 s attempts: murmur eats a packet
// whose IV byte is 0x01 now and then (see talk), pings included.
func pingUDP(ctx context.Context, c *Client) (time.Duration, error) {
	var err error
	for range 3 {
		pctx, cancel := context.WithTimeout(ctx, time.Second)
		var rtt time.Duration
		rtt, err = c.PingUDP(pctx)
		cancel()
		if err == nil {
			return rtt, nil
		}
	}
	return 0, err
}

func drain(c *Client) {
	for {
		select {
		case <-c.Audio():
		default:
			return
		}
	}
}

// TestMurmurResync knocks each side's IV out of step and checks the
// CryptSetup resync brings UDP back, in both directions: our decrypt IV
// (we ask, murmur sends server_nonce) and murmur's decrypt IV (murmur asks,
// we send client_nonce).
func TestMurmurResync(t *testing.T) {
	if testing.Short() {
		t.Skip("takes over 10 s")
	}
	t.Parallel()
	bin := murmurBinary(t)
	addr := startMurmur(t, bin)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c, err := Dial(ctx, Config{Addr: addr, Username: "carol", PingInterval: time.Second, Logf: t.Logf})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := pingUDP(ctx, c); err != nil {
		t.Fatal(err)
	}

	// pingUntil retries short UDP pings until one comes back.
	pingUntil := func(what string) {
		t.Helper()
		deadline := time.Now().Add(25 * time.Second)
		for time.Now().Before(deadline) {
			pctx, pcancel := context.WithTimeout(ctx, 500*time.Millisecond)
			_, err := c.PingUDP(pctx)
			pcancel()
			if err == nil {
				return
			}
		}
		t.Fatalf("%s: UDP never recovered (%+v)", what, c.Stats())
	}

	// Our decrypt IV goes wrong: murmur's replies stop decrypting, and after
	// 5 s without a good packet we ask for its encrypt IV.
	c.cryptMu.Lock()
	div := c.crypt.DecryptIV()
	div[7] ^= 0x5a
	_ = c.crypt.SetDecryptIV(div)
	c.cryptMu.Unlock()
	pingUntil("client resync")
	if s := c.Stats(); s.Resync != 1 {
		t.Fatalf("client resync count %d, want 1", s.Resync)
	}

	// Our encrypt IV jumps: murmur cannot decrypt us until, 5 s later, it
	// asks for our IV and we answer.
	c.cryptMu.Lock()
	eiv := c.crypt.EncryptIV()
	eiv[9] ^= 0xa5
	_ = c.crypt.SetEncryptIV(eiv)
	c.cryptMu.Unlock()
	pingUntil("server resync")
	if err := c.Wait(ctx, func(c *Client) bool {
		return c.Stats().Server.GetResync() >= 1
	}); err != nil {
		t.Fatalf("murmur never reported its resync: %v", err)
	}
}
