package webrtc

import (
	"net"
	"strconv"
	"strings"
	"testing"

	"github.com/pion/webrtc/v4"
)

// answerFor plays the browser: it offers one audio track and the control data
// channel, then returns the gateway's answer SDP once ICE gathering finished.
func answerFor(t *testing.T, cfg Config) string {
	t.Helper()

	browser, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("browser peer: %v", err)
	}
	t.Cleanup(func() { _ = browser.Close() })
	if _, err := browser.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio); err != nil {
		t.Fatalf("add transceiver: %v", err)
	}
	if _, err := browser.CreateDataChannel(controlChannelLabel, nil); err != nil {
		t.Fatalf("data channel: %v", err)
	}
	offer, err := browser.CreateOffer(nil)
	if err != nil {
		t.Fatalf("create offer: %v", err)
	}
	if err := browser.SetLocalDescription(offer); err != nil {
		t.Fatalf("set local: %v", err)
	}

	gateway, err := New(cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = gateway.Close() })

	answer, err := gateway.AcceptOffer(*browser.LocalDescription())
	if err != nil {
		t.Fatalf("AcceptOffer: %v", err)
	}
	return answer.SDP
}

// A cloud instance behind a 1:1 NAT never sees its public address on an
// interface, so without the rewrite the browser is offered only a private
// address and audio never connects while signalling looks healthy.
func TestPublicIPIsAdvertisedInHostCandidates(t *testing.T) {
	const public = "203.0.113.7"

	sdp := answerFor(t, Config{PublicIPs: []string{public}, UDPPortMin: 40000, UDPPortMax: 40100})
	if !strings.Contains(sdp, " "+public+" ") {
		t.Fatalf("answer does not advertise %s:\n%s", public, sdp)
	}
	// An IPv4 public address stands in for IPv4 host candidates only; IPv6 ones
	// are left alone, which is correct rather than a gap.
	for _, line := range strings.Split(sdp, "\n") {
		if !strings.HasPrefix(line, "a=candidate:") || !strings.Contains(line, " typ host") {
			continue
		}
		ip := net.ParseIP(strings.Fields(line)[4])
		if ip != nil && ip.To4() != nil && ip.String() != public {
			t.Errorf("IPv4 host candidate still carries a local address: %s", strings.TrimSpace(line))
		}
	}
}

// The port range is what a firewall is opened for, so a candidate outside it is
// a call that cannot connect.
func TestICEPortRangeIsHonoured(t *testing.T) {
	sdp := answerFor(t, Config{UDPPortMin: 40000, UDPPortMax: 40100})
	seen := 0
	for _, line := range strings.Split(sdp, "\n") {
		if !strings.HasPrefix(line, "a=candidate:") {
			continue
		}
		fields := strings.Fields(line)
		port, err := strconv.Atoi(fields[5])
		if err != nil {
			t.Fatalf("candidate port: %v", err)
		}
		if port < 40000 || port > 40100 {
			t.Errorf("candidate port %d outside 40000-40100: %s", port, strings.TrimSpace(line))
		}
		seen++
	}
	if seen == 0 {
		t.Fatal("no candidates gathered")
	}
}

func TestNoPublicIPLeavesCandidatesAlone(t *testing.T) {
	sdp := answerFor(t, Config{})
	if strings.Contains(sdp, "203.0.113.7") {
		t.Fatal("public address advertised without being configured")
	}
}
