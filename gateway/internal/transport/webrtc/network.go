package webrtc

import (
	"fmt"
	"net"
	"strings"

	"github.com/pion/ice/v4"
)

// UDPMux carries the ICE traffic of many peers on one UDP port. It is pion's
// type, aliased so callers configuring the transport need not import pion.
type UDPMux = ice.UDPMux

// ListenUDPMux binds port on every usable local address (loopback excluded,
// as for ordinary host candidates) and returns a mux that every peer can share.
//
// One port for every browser is what makes a container or a firewall simple:
// a single -p 20000:20000/udp instead of a range, and no ceiling on concurrent
// browsers set by how wide that range is. Peers are told apart by their ICE
// credentials, not by port. The caller closes the mux when the gateway stops.
func ListenUDPMux(port int, log Logger) (UDPMux, error) {
	if port <= 0 || port > 65535 {
		return nil, fmt.Errorf("webrtc: ice udp port %d out of range 1-65535", port)
	}
	mux, err := ice.NewMultiUDPMuxFromPort(port)
	if err != nil {
		return nil, fmt.Errorf("webrtc: listen on ice udp port %d: %w", port, err)
	}
	if log != nil {
		addrs := make([]string, 0)
		for _, a := range mux.GetListenAddresses() {
			addrs = append(addrs, a.String())
		}
		log.Info("ice udp mux listening", "addresses", strings.Join(addrs, ","))
	}
	return mux, nil
}

// ParsePublicIPs validates a comma separated list of IP addresses for
// Config.PublicIPs. Empty input is not an error: it means no rewrite.
//
// Hostnames are refused rather than resolved, because the address advertised
// must be the one the browser reaches, and a name resolved here at startup may
// resolve differently there (split DNS) or change later.
func ParsePublicIPs(spec string) ([]string, error) {
	var out []string
	seen := map[string]bool{}
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		ip := net.ParseIP(part)
		if ip == nil {
			return nil, fmt.Errorf("ice public ip %q is not an IP address (IPv4 or IPv6, no port, no hostname)", part)
		}
		if ip.IsUnspecified() {
			return nil, fmt.Errorf("ice public ip %q is unspecified; give the address browsers connect to", part)
		}
		canon := ip.String()
		if seen[canon] {
			return nil, fmt.Errorf("ice public ip %q is listed twice", part)
		}
		seen[canon] = true
		out = append(out, canon)
	}
	return out, nil
}
