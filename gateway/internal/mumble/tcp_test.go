package mumble

import (
	"errors"
	"io"
	"net"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// pipeConns returns two ends of an in-memory connection.
func pipeConns(t *testing.T) (client, server net.Conn) {
	t.Helper()
	return net.Pipe()
}

func TestControlConnRoundTrip(t *testing.T) {
	client, server := pipeConns(t)
	defer client.Close()
	defer server.Close()

	cc := newControlConn(client)
	sc := newControlConn(server)

	go func() {
		if err := cc.send(TypeTextMessage, &MumbleProto.TextMessage{
			Actor:   proto.Uint32(7),
			Message: proto.String("hello"),
		}); err != nil {
			t.Errorf("send: %v", err)
		}
	}()

	typ, body, err := sc.read()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if typ != TypeTextMessage {
		t.Fatalf("type = %d, want %d", typ, TypeTextMessage)
	}

	var got MumbleProto.TextMessage
	if err := proto.Unmarshal(body, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got.GetActor() != 7 {
		t.Errorf("actor = %d, want 7", got.GetActor())
	}
	if got.GetMessage() != "hello" {
		t.Errorf("message = %q, want %q", got.GetMessage(), "hello")
	}
}

// TestControlConnWireFormat pins the bytes on the wire. The framing is not
// obvious from the protobuf definitions -- a uint16 type then a uint32 length,
// with no type varint inside the body -- so a regression here would be silent
// and total.
func TestControlConnWireFormat(t *testing.T) {
	client, server := pipeConns(t)
	defer client.Close()
	defer server.Close()

	cc := newControlConn(client)

	// UserState{Actor: 1} encodes as field 2 varint: tag 0x10, value 0x01.
	// So the frame must be: type 9 (UserState) as a uint16, then a uint32
	// length of 2, then the two body bytes.
	want := []byte{0x00, 0x09, 0x00, 0x00, 0x00, 0x02, 0x10, 0x01}

	go func() {
		// send() writes header and body separately, so read both from the raw
		// pipe rather than through controlConn.
		var hdr [6]byte
		if _, err := io.ReadFull(server, hdr[:]); err != nil {
			t.Errorf("read header: %v", err)
			return
		}
		for i := range hdr {
			if hdr[i] != want[i] {
				t.Errorf("header byte %d = %#02x, want %#02x", i, hdr[i], want[i])
				return
			}
		}
		gotBody := make([]byte, len(want)-6)
		if _, err := io.ReadFull(server, gotBody); err != nil {
			t.Errorf("read body: %v", err)
			return
		}
		for i := range gotBody {
			if gotBody[i] != want[6+i] {
				t.Errorf("body byte %d = %#02x, want %#02x", i, gotBody[i], want[6+i])
				return
			}
		}
	}()

	if err := cc.send(TypeUserState, &MumbleProto.UserState{Actor: proto.Uint32(1)}); err != nil {
		t.Fatalf("send: %v", err)
	}
}

func TestControlConnReadRejectsOversizedBody(t *testing.T) {
	client, server := pipeConns(t)
	defer client.Close()

	// Claim a body far beyond the cap without actually sending it; read must
	// fail on the length alone rather than trying to allocate.
	go func() {
		_, _ = server.Write([]byte{0x00, 0x00, 0xff, 0xff, 0xff, 0xff})
	}()

	cc := newControlConn(client)
	_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := cc.read(); err == nil {
		t.Fatal("expected an error for an oversized body length")
	}
}

func TestControlConnReadReportsClosedPeer(t *testing.T) {
	client, server := pipeConns(t)
	server.Close()

	cc := newControlConn(client)
	if _, _, err := cc.read(); !errors.Is(err, io.EOF) {
		t.Fatalf("err = %v, want io.EOF", err)
	}
}

func TestControlConnConcurrentSendsDoNotInterleave(t *testing.T) {
	client, server := pipeConns(t)
	defer server.Close()

	cc := newControlConn(client)
	sc := newControlConn(server)

	const senders, perSender = 8, 16
	done := make(chan error, senders)
	for s := 0; s < senders; s++ {
		go func(id int) {
			for i := 0; i < perSender; i++ {
				// Distinct payloads make a torn frame detectable.
				if err := cc.send(TypePing, &MumbleProto.Ping{Good: proto.Uint32(uint32(id*1000 + i))}); err != nil {
					done <- err
					return
				}
			}
			done <- nil
		}(s)
	}

	// Every frame must decode as a well-formed Ping with a value we intended.
	for i := 0; i < senders*perSender; i++ {
		_ = server.SetReadDeadline(time.Now().Add(3 * time.Second))
		typ, body, err := sc.read()
		if err != nil {
			t.Fatalf("frame %d: read: %v", i, err)
		}
		if typ != TypePing {
			t.Fatalf("frame %d: type = %d, want %d", i, typ, TypePing)
		}
		var p MumbleProto.Ping
		if err := proto.Unmarshal(body, &p); err != nil {
			t.Fatalf("frame %d: torn frame, unmarshal failed: %v", i, err)
		}
		if p.Good == nil {
			t.Fatalf("frame %d: ping missing expected field", i)
		}
	}
	for s := 0; s < senders; s++ {
		if err := <-done; err != nil {
			t.Fatalf("sender: %v", err)
		}
	}
}
