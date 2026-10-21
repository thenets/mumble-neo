//go:build linux || darwin

package relaymux

import (
	"net"
	"testing"

	"golang.org/x/sys/unix"
)

// notSentLowat reads the option back (tests).
func notSentLowat(c *net.TCPConn) (int, error) {
	rc, err := c.SyscallConn()
	if err != nil {
		return 0, err
	}
	var v int
	var gerr error
	if err := rc.Control(func(fd uintptr) {
		v, gerr = unix.GetsockoptInt(int(fd), unix.IPPROTO_TCP, unix.TCP_NOTSENT_LOWAT)
	}); err != nil {
		return 0, err
	}
	return v, gerr
}

// The relay's TCP connections keep little unsent data in the kernel, so
// voice is not stuck behind a bulk stream's buffered bytes.
func TestSetNotSentLowat(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		if c, err := ln.Accept(); err == nil {
			defer c.Close()
		}
	}()
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if !SetNotSentLowat(wrapped{c}) {
		t.Fatal("not set")
	}
	if v, err := notSentLowat(c.(*net.TCPConn)); err != nil || v != NotSentLowat {
		t.Fatalf("TCP_NOTSENT_LOWAT %d, %v", v, err)
	}
	if SetNotSentLowat(&net.UnixConn{}) {
		t.Fatal("set on a non-TCP conn")
	}
}

// wrapped stands in for *tls.Conn.
type wrapped struct{ net.Conn }

func (w wrapped) NetConn() net.Conn { return w.Conn }
