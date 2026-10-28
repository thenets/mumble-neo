package session

import (
	"io"

	"github.com/mumble-neo/server/internal/monitor"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/wire"
)

// Byte counting wrappers for the status window (monitor.Counters): one
// atomic add per Read or Write, nothing else changes.

// countReader counts what r reads as kind.
type countReader struct {
	r    io.Reader
	ctr  *monitor.Counters
	kind monitor.Kind
}

func (c countReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.ctr.In(c.kind, n)
	return n, err
}

// countRecv counts a 0x04 video stream (share video in).
type countRecv struct {
	transport.ReceiveStream
	ctr *monitor.Counters
}

func (c *countRecv) Read(p []byte) (int, error) {
	n, err := c.ReceiveStream.Read(p)
	c.ctr.In(monitor.KindShareVideo, n)
	return n, err
}

// countSend counts a 0x14 video stream (share video out).
type countSend struct {
	transport.SendStream
	ctr *monitor.Counters
}

func (c *countSend) Write(p []byte) (int, error) {
	n, err := c.SendStream.Write(p)
	c.ctr.Out(monitor.KindShareVideo, n)
	return n, err
}

// countStream counts a blob stream both ways.
type countStream struct {
	transport.Stream
	ctr *monitor.Counters
}

func (c *countStream) Read(p []byte) (int, error) {
	n, err := c.Stream.Read(p)
	c.ctr.In(monitor.KindBlob, n)
	return n, err
}

func (c *countStream) Write(p []byte) (int, error) {
	n, err := c.Stream.Write(p)
	c.ctr.Out(monitor.KindBlob, n)
	return n, err
}

// frameKind is the traffic kind of a voice or share audio body.
func frameKind(b []byte) monitor.Kind {
	if len(b) > 0 && b[0]>>4 == wire.TypeShareAudio {
		return monitor.KindShareAudio
	}
	return monitor.KindVoice
}
