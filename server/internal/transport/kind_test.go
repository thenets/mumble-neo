package transport

import (
	"net/netip"
	"testing"
)

// KindOf tells the classic bridge's pipe from a plain in-memory pipe; the
// QUIC and relay sessions are their own types.
func TestKindOf(t *testing.T) {
	remote := netip.MustParseAddrPort("192.0.2.7:51000")
	bridged, cb := NewPipe(PipeOptions{Remote: remote, Bridged: true})
	defer cb.CloseWithError(0, "")
	plain, cp := NewPipe(PipeOptions{Remote: remote})
	defer cp.CloseWithError(0, "")
	if k := KindOf(bridged); k != KindClassic {
		t.Errorf("bridged pipe: %v", k)
	}
	if k := KindOf(plain); k != KindUnknown {
		t.Errorf("plain pipe: %v", k)
	}
	if k := KindOf(&relaySession{}); k != KindRelay {
		t.Errorf("relay: %v", k)
	}
	if k := KindOf(&session{}); k != KindQUIC {
		t.Errorf("quic: %v", k)
	}
}
