package mumble

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// controlConn frames messages on Mumble's TLS control channel.
//
// The framing is a fixed six-byte header followed by a protobuf body:
//
//	uint16 message type | uint32 body length | body
//
// Both integers are big-endian. Note that the type is a plain uint16 and the
// body is *not* prefixed by a type varint, which is the opposite of what the
// protobuf definitions suggest and the single most common way to get this
// wrong. There is also no per-packet version byte.
type controlConn struct {
	conn net.Conn
	br   *bufio.Reader

	// writeMu serialises writes. A partially written frame desynchronises the
	// stream irrecoverably, so a send holds this lock for the whole frame.
	writeMu sync.Mutex
}

func newControlConn(c net.Conn) *controlConn {
	return &controlConn{
		conn: c,
		br:   bufio.NewReaderSize(c, 8192),
	}
}

// send marshals msg and writes it as a single frame of the given type.
func (cc *controlConn) send(typ uint16, m proto.Message) error {
	body, err := proto.Marshal(m)
	if err != nil {
		return fmt.Errorf("marshal type %d: %w", typ, err)
	}
	return cc.sendRaw(typ, body)
}

// sendRaw writes one already-encoded frame of the given type.
//
// It exists for the voice tunnel, whose body is not a protobuf message at all:
// the server reads a TCPMSG_UDPTUNNEL frame's payload as a voice packet and
// never parses it, so wrapping it in MumbleProto.UDPTunnel would send bytes that
// are simply wrong. See tunnel.go.
func (cc *controlConn) sendRaw(typ uint16, body []byte) error {
	if uint64(len(body)) > maxControlBody {
		return fmt.Errorf("control message type %d too large: %d bytes", typ, len(body))
	}

	frame := make([]byte, controlHeaderLen, controlHeaderLen+len(body))
	binary.BigEndian.PutUint16(frame[0:2], uint16(typ))
	binary.BigEndian.PutUint32(frame[2:6], uint32(len(body)))

	cc.writeMu.Lock()
	defer cc.writeMu.Unlock()
	if _, err := cc.conn.Write(frame); err != nil {
		return fmt.Errorf("write type %d: %w", typ, err)
	}
	if _, err := cc.conn.Write(body); err != nil {
		return fmt.Errorf("write body of type %d: %w", typ, err)
	}
	return nil
}

// read blocks for the next frame, returning the message type and its protobuf
// body. The returned body is only valid until the next call.
func (cc *controlConn) read() (typ uint16, body []byte, err error) {
	var hdr [controlHeaderLen]byte
	if _, err := io.ReadFull(cc.br, hdr[:]); err != nil {
		return 0, nil, err
	}

	typ = binary.BigEndian.Uint16(hdr[0:2])
	length := binary.BigEndian.Uint32(hdr[2:6])
	if length > maxControlBody {
		return 0, nil, fmt.Errorf("control frame type %d: body of %d bytes exceeds limit %d", typ, length, maxControlBody)
	}

	body = make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(cc.br, body); err != nil {
			return 0, nil, err
		}
	}
	return typ, body, nil
}

const (
	// controlHeaderLen is the size of the type+length preamble.
	controlHeaderLen = 6

	// maxControlBody bounds how large a single control body we will allocate
	// for. The length field is a uint32, so it could claim up to 4 GiB; real
	// Mumble messages top out in the kilobytes even for large ACL lists, so
	// this is generous while still refusing to be made into a memory
	// amplifier by a hostile or desynchronised server.
	maxControlBody = 8 << 20
)

// pingStats mirrors the fields a client reports to the server to keep the
// connection alive and to publish a round-trip estimate.
type pingStats struct {
	timestamp uint64
	good      uint32
	late      uint32
	lost      uint32
	udp       uint32
	tcp       uint32
}

func (p pingStats) message() *MumbleProto.Ping {
	return &MumbleProto.Ping{
		Timestamp:  proto.Uint64(p.timestamp),
		Good:       proto.Uint32(p.good),
		Late:       proto.Uint32(p.late),
		Lost:       proto.Uint32(p.lost),
		UdpPackets: proto.Uint32(p.udp),
		TcpPackets: proto.Uint32(p.tcp),
	}
}

var errClosed = errors.New("mumble: connection closed")
