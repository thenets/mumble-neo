package relaymux

import "net"

// NotSentLowat is the TCP_NOTSENT_LOWAT a relay connection gets: the kernel
// holds at most this much not-yet-sent data, so a bulk stream cannot fill
// megabytes of socket buffer that voice would then wait behind; queued
// datagrams stay in the Mux, where they are dropped by age instead.
const NotSentLowat = 32 << 10

// SetNotSentLowat sets TCP_NOTSENT_LOWAT on c's TCP connection (through
// *tls.Conn and other wrappers that expose NetConn). Best effort: it reports
// whether it was set, and is a no-op where the option does not exist.
func SetNotSentLowat(c net.Conn) bool {
	for {
		w, ok := c.(interface{ NetConn() net.Conn })
		if !ok {
			break
		}
		c = w.NetConn()
	}
	tc, ok := c.(*net.TCPConn)
	if !ok {
		return false
	}
	return setNotSentLowat(tc, NotSentLowat)
}
