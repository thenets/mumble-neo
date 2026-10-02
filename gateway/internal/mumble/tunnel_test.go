package mumble

import (
	"bytes"
	"testing"
)

// TestTunnelBodyIsTheSameFrameTheUdpPathBuilds pins the one property the tunnel
// depends on.
//
// A tunnelled voice frame is not a MumbleProto.UDPTunnel message: the server
// never parses the body, it feeds the raw bytes to the same decoder that reads
// UDP datagrams. So the body has to be byte-identical to the plaintext a
// datagram would have carried before encryption -- a MumbleUDP type byte
// followed by protobuf MumbleUDP.Audio -- and wrapping it in a protobuf because
// the message exists in the schema would produce bytes no server accepts.
func TestTunnelBodyIsTheSameFrameTheUdpPathBuilds(t *testing.T) {
	plain, err := marshalAudioFrame(0, 42, []byte("opus payload"), true)
	if err != nil {
		t.Fatalf("marshalAudioFrame: %v", err)
	}

	if plain[0] != byte(UDPTypeAudio) {
		t.Fatalf("first byte is %d, want the audio type %d -- a protobuf wrapper here would be invisible to the server",
			plain[0], UDPTypeAudio)
	}

	frame, ok := parsePlainAudio(plain)
	if !ok {
		t.Fatal("the frame this client would put in a datagram did not parse as one")
	}
	if !bytes.Equal(frame.Opus, []byte("opus payload")) {
		t.Errorf("opus = %q, want %q", frame.Opus, "opus payload")
	}
	if frame.FrameNumber != 42 {
		t.Errorf("frame number = %d, want 42", frame.FrameNumber)
	}
	if !frame.Terminator {
		t.Error("terminator was lost")
	}
}

// TestParsePlainAudioIgnoresOtherMessageTypes keeps a ping from being reported as
// audio.
//
// The two transports can be mixed on one session, so the decoder has to be
// selective rather than assuming everything arriving on the control channel is
// voice.
func TestParsePlainAudioIgnoresOtherMessageTypes(t *testing.T) {
	ping, err := marshalPing(12345)
	if err != nil {
		t.Fatalf("marshalPing: %v", err)
	}
	body := append([]byte{byte(UDPTypePing)}, ping...)

	if _, ok := parsePlainAudio(body); ok {
		t.Error("a ping was decoded as audio")
	}
	if _, ok := parsePlainAudio([]byte{byte(UDPTypeAudio)}); ok {
		t.Error("a bare type byte was decoded as audio")
	}
}

// TestTunnelFrameCarriesTheRawBody pins the framing, because the mistake here is
// invisible until the server silently discards every frame.
//
// Server::message hands a UDPTunnel frame's body straight to the UDP decoder, so
// the header says "type 1, this many bytes" and the rest is the voice packet. If
// this ever grows a protobuf envelope around it, the frame is well-formed TCP and
// still carries nothing anyone can hear.
func TestTunnelFrameCarriesTheRawBody(t *testing.T) {
	client, server := pipeConns(t)
	defer client.Close()
	defer server.Close()

	cc := newControlConn(client)
	sc := newControlConn(server)

	body, err := marshalAudioFrame(0, 7, []byte("voice"), false)
	if err != nil {
		t.Fatalf("marshalAudioFrame: %v", err)
	}

	errc := make(chan error, 1)
	go func() { errc <- cc.sendRaw(TypeUDPTunnel, body) }()

	typ, got, err := sc.read()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if err := <-errc; err != nil {
		t.Fatalf("sendRaw: %v", err)
	}

	if typ != TypeUDPTunnel {
		t.Fatalf("type = %d, want %d", typ, TypeUDPTunnel)
	}
	if !bytes.Equal(got, body) {
		t.Errorf("body = %v, want the voice frame verbatim %v", got, body)
	}
}

// TestTunnelVoiceSendsThroughTheControlChannel exercises the send path against a
// stub reader, which is the only way to see the frame without a server.
func TestTunnelVoiceSendsThroughTheControlChannel(t *testing.T) {
	client, server := pipeConns(t)
	defer client.Close()
	defer server.Close()

	c := &Client{cfg: Config{}, cc: newControlConn(client)}
	tv := &tunnelVoice{c: c}
	tv.enabled.Store(true)

	errc := make(chan error, 1)
	go func() { errc <- tv.SendAudio(0, []byte("frame"), true) }()

	typ, body, err := newControlConn(server).read()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if err := <-errc; err != nil {
		t.Fatalf("SendAudio: %v", err)
	}

	if typ != TypeUDPTunnel {
		t.Fatalf("type = %d, want %d", typ, TypeUDPTunnel)
	}
	if _, ok := parsePlainAudio(body); !ok {
		t.Fatalf("what went on the wire is not a voice frame: %v", body)
	}
	if tv.pktsSent.Load() != 1 {
		t.Errorf("pktsSent = %d, want 1", tv.pktsSent.Load())
	}

	// Muting has to work the same as over UDP, or the tunnel would be a way to
	// talk while muted.
	tv.SetEnabled(false)
	if err := tv.SendAudio(0, []byte("frame"), true); err != nil {
		t.Errorf("SendAudio while muted: %v", err)
	}
	if tv.pktsSent.Load() != 1 {
		t.Errorf("a muted tunnel sent a frame: pktsSent = %d, want 1", tv.pktsSent.Load())
	}
}
