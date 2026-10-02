package gateway

import (
	"net"
	"strings"
	"testing"
)

// Bad ICE settings fail at startup with the flag named, rather than per
// browser at offer time where the only symptom is a call that never connects.
func TestICESettingsAreValidatedAtStartup(t *testing.T) {
	for name, tc := range map[string]struct {
		cfg  Config
		want string
	}{
		"min without max": {Config{UDPPortMin: 20000}, "set both"},
		"max without min": {Config{UDPPortMax: 20100}, "set both"},
		"min above max":   {Config{UDPPortMin: 20100, UDPPortMax: 20000}, "above"},
		"udp port range":  {Config{ICEUDPPort: 70000}, "out of range"},
		"public hostname": {Config{ICEPublicIPs: []string{"example.com"}}, "-ice-public-ip"},
		"public 0.0.0.0":  {Config{ICEPublicIPs: []string{"0.0.0.0"}}, "unspecified"},
	} {
		t.Run(name, func(t *testing.T) {
			tc.cfg.MumbleAddr = "127.0.0.1:1"
			g, err := New(tc.cfg)
			if err == nil {
				_ = g.Close()
				t.Fatalf("New accepted %+v", tc.cfg)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q does not mention %q", err, tc.want)
			}
		})
	}
}

// The shared ICE port is bound by New and released by Close, so a restart in
// the same process (or a test) can bind it again.
func TestICEUDPPortIsBoundAndReleased(t *testing.T) {
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := c.LocalAddr().(*net.UDPAddr).Port
	_ = c.Close()

	for i := 0; i < 2; i++ {
		g, err := New(Config{MumbleAddr: "127.0.0.1:1", ICEUDPPort: port, ICEPublicIPs: []string{"203.0.113.7"}})
		if err != nil {
			t.Fatalf("round %d: %v", i, err)
		}
		if err := g.Close(); err != nil {
			t.Fatalf("round %d close: %v", i, err)
		}
	}
}
