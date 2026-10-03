package webrtc

import (
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// browserOffer plays the browser's half of the handshake: one recvonly audio
// transceiver per slot plus the control channel, gathered to completion.
func browserOffer(t *testing.T, slots int) webrtc.SessionDescription {
	t.Helper()
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	for i := 0; i < slots; i++ {
		if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio,
			webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendrecv}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pc.CreateDataChannel("control", nil); err != nil {
		t.Fatal(err)
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-time.After(5 * time.Second):
		t.Fatal("offerer gathering timed out")
	}
	return *pc.LocalDescription()
}

type candidate struct {
	ip   string
	port int
	typ  string
}

// answerCandidates returns the candidates the gateway advertises in its answer,
// which is exactly what a browser will try to reach.
func answerCandidates(t *testing.T, cfg Config) []candidate {
	t.Helper()
	p, err := New(cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
	answer, err := p.AcceptOffer(browserOffer(t, 1))
	if err != nil {
		t.Fatalf("AcceptOffer: %v", err)
	}
	var out []candidate
	for _, line := range strings.Split(answer.SDP, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "a=candidate:") {
			continue
		}
		// a=candidate:<foundation> <component> <proto> <prio> <ip> <port> typ <type> ...
		f := strings.Fields(strings.TrimPrefix(line, "a=candidate:"))
		if len(f) < 8 || !strings.EqualFold(f[2], "udp") {
			continue
		}
		port, _ := strconv.Atoi(f[5])
		out = append(out, candidate{ip: f[4], port: port, typ: f[7]})
	}
	if len(out) == 0 {
		t.Fatalf("answer advertises no UDP candidates:\n%s", answer.SDP)
	}
	return out
}

// The port range flags existed long before anything honoured them: the
// SettingEngine they configured was never handed to the peer connection, so
// ICE bound any ephemeral port and a published container range was useless.
func TestPortRangeIsHonoured(t *testing.T) {
	const lo, hi = 41000, 41020
	for _, c := range answerCandidates(t, Config{UDPPortMin: lo, UDPPortMax: hi}) {
		if c.port < lo || c.port > hi {
			t.Errorf("candidate %s:%d is outside the ICE port range %d-%d", c.ip, c.port, lo, hi)
		}
	}
}

// With a public IP configured, the host candidates of that family carry it
// instead of the private address -- the container's 172.x address is
// unreachable for a browser on another machine, so advertising it is noise.
func TestPublicIPReplacesHostCandidates(t *testing.T) {
	const public = "203.0.113.7"
	cands := answerCandidates(t, Config{PublicIPs: []string{public}})
	saw := false
	for _, c := range cands {
		ip := net.ParseIP(c.ip)
		if ip == nil || ip.To4() == nil {
			continue // another family is not ours to rewrite
		}
		if c.ip != public {
			t.Errorf("IPv4 candidate %s:%d (%s) leaks a local address; want only %s", c.ip, c.port, c.typ, public)
		}
		if c.typ != "host" {
			t.Errorf("candidate %s is %s, want host", c.ip, c.typ)
		}
		saw = true
	}
	if !saw {
		t.Fatalf("no IPv4 candidate carries %s: %+v", public, cands)
	}
}

// No public IP means today's behaviour: the machine's own addresses.
func TestNoPublicIPAdvertisesLocalAddresses(t *testing.T) {
	for _, c := range answerCandidates(t, Config{}) {
		if c.ip == "203.0.113.7" {
			t.Fatalf("unexpected rewrite: %+v", c)
		}
	}
}

// Every peer shares the one UDP port, which is what makes a container need
// a single -p mapping.
func TestUDPMuxSharesOnePort(t *testing.T) {
	port := freeUDPPort(t)
	mux, err := ListenUDPMux(port, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mux.Close() })

	for i := 0; i < 2; i++ {
		for _, c := range answerCandidates(t, Config{UDPMux: mux, PublicIPs: []string{"203.0.113.7"}}) {
			ip := net.ParseIP(c.ip)
			if ip != nil && ip.To4() != nil && (c.port != port || c.ip != "203.0.113.7") {
				t.Errorf("peer %d candidate %s:%d, want 203.0.113.7:%d", i, c.ip, c.port, port)
			}
		}
	}
}

func TestParsePublicIPs(t *testing.T) {
	for _, tc := range []struct {
		in      string
		want    []string
		wantErr string
	}{
		{in: "", want: nil},
		{in: " ", want: nil},
		{in: "203.0.113.7", want: []string{"203.0.113.7"}},
		{in: "203.0.113.7, 2001:db8::1", want: []string{"203.0.113.7", "2001:db8::1"}},
		{in: "127.0.0.1", want: []string{"127.0.0.1"}},
		{in: "example.com", wantErr: "not an IP address"},
		{in: "203.0.113.7:20000", wantErr: "not an IP address"},
		{in: "0.0.0.0", wantErr: "unspecified"},
		{in: "::", wantErr: "unspecified"},
		{in: "203.0.113.7,203.0.113.7", wantErr: "twice"},
	} {
		got, err := ParsePublicIPs(tc.in)
		if tc.wantErr != "" {
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Errorf("ParsePublicIPs(%q) error = %v, want one containing %q", tc.in, err, tc.wantErr)
			}
			continue
		}
		if err != nil {
			t.Errorf("ParsePublicIPs(%q): %v", tc.in, err)
			continue
		}
		if strings.Join(got, ",") != strings.Join(tc.want, ",") {
			t.Errorf("ParsePublicIPs(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func freeUDPPort(t *testing.T) int {
	t.Helper()
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := c.LocalAddr().(*net.UDPAddr).Port
	_ = c.Close()
	return port
}
