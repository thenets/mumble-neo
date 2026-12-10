package bridge

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/mumble/cryptstate"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
)

// udpFixture is a gateway UDP socket with one admitted connection, and
// the client side of that connection's crypto on a socket of its own.
type udpFixture struct {
	u      *udpServer
	c      *conn
	client *cryptstate.CryptState
	sock   *net.UDPConn
}

func newUDPFixture(t *testing.T) *udpFixture {
	t.Helper()
	g := New(Options{MaxUsers: 7, MaxBandwidth: 82000, Users: func() int { return 3 }})
	pc, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	u := newUDPServer(g, pc)
	g.udp = u
	go u.serve()
	t.Cleanup(func() { g.Shutdown(context.Background()); pc.Close() })

	srv, err := cryptstate.New()
	if err != nil {
		t.Fatal(err)
	}
	// Start the IVs where the client's first packet has IV byte 0x01: the
	// first byte of a 1.5 server-browser ping too.
	iv := srv.DecryptIV()
	iv[0] = 0
	if err := srv.SetDecryptIV(iv); err != nil {
		t.Fatal(err)
	}
	var client cryptstate.CryptState
	if err := client.SetKey(srv.Key(), srv.DecryptIV(), srv.EncryptIV()); err != nil {
		t.Fatal(err)
	}
	sock, err := net.DialUDP("udp", nil, pc.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sock.Close() })
	c := &conn{
		g:       g,
		remote:  netip.MustParseAddrPort("127.0.0.1:1"), // the TCP peer: same IP
		format:  mumblewire.FormatProtobuf,
		crypt:   srv,
		voiceIn: make(chan voiceIn, 8),
	}
	c.ctx, c.cancel = context.WithCancel(context.Background())
	u.add(c)
	return &udpFixture{u: u, c: c, client: &client, sock: sock}
}

func (f *udpFixture) read(t *testing.T) []byte {
	t.Helper()
	buf := make([]byte, 2048)
	_ = f.sock.SetReadDeadline(time.Now().Add(2 * time.Second))
	n, err := f.sock.Read(buf)
	if err != nil {
		t.Fatalf("no reply: %v", err)
	}
	return buf[:n]
}

// An encrypted ping from an unknown address is matched to its connection
// by trial decryption, echoed encrypted, and the address learnt; a packet
// whose IV byte is 0x01 (the protobuf ping type byte) is still the
// connection's, never a server-browser ping.
func TestUDPLearnsAndEchoes(t *testing.T) {
	f := newUDPFixture(t)
	for i := range 3 {
		plain, _ := mumblewire.AppendPing(nil, mumblewire.FormatProtobuf, mumblewire.ToServer, &mumblewire.Ping{Timestamp: uint64(100 + i)})
		pkt := f.client.Encrypt(nil, plain)
		if i == 0 && pkt[0] != 0x01 {
			t.Fatalf("IV byte %#x", pkt[0])
		}
		if _, err := f.sock.Write(pkt); err != nil {
			t.Fatal(err)
		}
		echo, err := f.client.Decrypt(nil, f.read(t))
		if err != nil {
			t.Fatalf("ping %d: reply does not decrypt: %v", i, err)
		}
		p, err := mumblewire.DecodePacket(echo, mumblewire.FormatProtobuf, mumblewire.ToClient)
		if err != nil || p.Kind != mumblewire.KindPing || p.Ping.Timestamp != uint64(100+i) {
			t.Fatalf("ping %d: echo %+v %v", i, p, err)
		}
	}
	f.c.udpMu.Lock()
	learnt := f.c.udpAddr
	f.c.udpMu.Unlock()
	if learnt != addrPortOf(f.sock.LocalAddr()) {
		t.Fatalf("learnt %v, client is %v", learnt, f.sock.LocalAddr())
	}
	f.c.cryptMu.Lock()
	defer f.c.cryptMu.Unlock()
	if f.c.crypt.Good != 3 {
		t.Fatalf("good %d", f.c.crypt.Good)
	}
}

// Voice over UDP reaches the connection's voice queue and turns the
// tunnel off.
func TestUDPVoice(t *testing.T) {
	f := newUDPFixture(t)
	f.c.setTunnel(true)
	plain, err := mumblewire.AppendAudio(nil, mumblewire.FormatProtobuf, mumblewire.ToServer, &mumblewire.Audio{FrameNumber: 4, Opus: []byte{0xf8, 1, 2}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.sock.Write(f.client.Encrypt(nil, plain)); err != nil {
		t.Fatal(err)
	}
	select {
	case v := <-f.c.voiceIn:
		if v.a.FrameNumber != 4 || len(v.a.Opus) != 3 {
			t.Fatalf("%+v", v.a)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no voice")
	}
	f.c.udpMu.Lock()
	defer f.c.udpMu.Unlock()
	if f.c.tunnel {
		t.Fatal("voice over UDP left the tunnel on")
	}
}

// A server browser's query, from an address no connection can decrypt
// for, gets the server's details in its own format.
func TestUDPServerBrowserPing(t *testing.T) {
	f := newUDPFixture(t)
	q := make([]byte, 12)
	binary.LittleEndian.PutUint64(q[4:], 42)
	if _, err := f.sock.Write(q); err != nil {
		t.Fatal(err)
	}
	p, format, err := mumblewire.DecodeUnconnectedPing(f.read(t), mumblewire.ToClient)
	if err != nil || format != mumblewire.FormatLegacy {
		t.Fatal(err, format)
	}
	if p.Timestamp != 42 || p.UserCount != 3 || p.MaxUserCount != 7 || p.MaxBandwidthPerUser != classicBandwidth(82000) || p.ServerVersion.V1() != ServerVersion.V1() {
		t.Fatalf("%+v", p)
	}

	pb, _ := mumblewire.AppendPing(nil, mumblewire.FormatProtobuf, mumblewire.ToServer, &mumblewire.Ping{Timestamp: 43, RequestExtended: true})
	if _, err := f.sock.Write(pb); err != nil {
		t.Fatal(err)
	}
	p, format, err = mumblewire.DecodeUnconnectedPing(f.read(t), mumblewire.ToClient)
	if err != nil || format != mumblewire.FormatProtobuf || p.Timestamp != 43 || p.ServerVersion != ServerVersion || p.UserCount != 3 {
		t.Fatalf("%+v %v %v", p, format, err)
	}
}
