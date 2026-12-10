package mumblewire

import (
	"bytes"
	"encoding/hex"
	"errors"
	"io"
	"math"
	"reflect"
	"strings"
	"sync"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
)

func mustHex(s string) []byte {
	b, err := hex.DecodeString(strings.ReplaceAll(s, " ", ""))
	if err != nil {
		panic(err)
	}
	return b
}

func neg(x int64) uint64 { return uint64(x) }

// Varint encodings worked out from upstream PacketDataStream::operator<<.
var varintVectors = []struct {
	v   uint64
	hex string
}{
	{0, "00"},
	{0x7f, "7f"},
	{0x80, "8080"},
	{300, "812c"},
	{0x3fff, "bfff"},
	{0x4000, "c04000"},
	{0x1fffff, "dfffff"},
	{0x200000, "e0200000"},
	{0xfffffff, "efffffff"},
	{0x10000000, "f010000000"},
	{0xffffffff, "f0ffffffff"},
	{0x100000000, "f40000000100000000"},
	{0x8000000000000000, "f48000000000000000"},
	{neg(-1), "fc"},
	{neg(-4), "ff"},
	{neg(-5), "f804"},
	{neg(-300), "f8812b"},
	{neg(-0x100000000), "f8f0ffffffff"},
	// Its complement no longer fits in 32 bits: written as positive 64-bit.
	{neg(-0x100000001), "f4fffffffeffffffff"},
}

func TestVarintVectors(t *testing.T) {
	for _, v := range varintVectors {
		want := mustHex(v.hex)
		if got := AppendVarint(nil, v.v); !bytes.Equal(got, want) {
			t.Errorf("AppendVarint(%#x) = %x, want %x", v.v, got, want)
		}
		got, n, err := ReadVarint(append(want, 0xAA))
		if err != nil || got != v.v || n != len(want) {
			t.Errorf("ReadVarint(%x) = %#x, %d, %v; want %#x, %d", want, got, n, err, v.v, len(want))
		}
	}
}

func TestVarintDecodeOnly(t *testing.T) {
	// Nested negative prefixes, as upstream decodes them.
	if v, n, err := ReadVarint(mustHex("f8f801")); err != nil || v != 1 || n != 3 {
		t.Fatalf("f8f801 = %d, %d, %v", v, n, err)
	}
	// Too deep.
	if _, _, err := ReadVarint(append(bytes.Repeat([]byte{0xf8}, 9), 1)); !errors.Is(err, ErrVarint) {
		t.Fatalf("deep nesting: %v", err)
	}
	// Truncated forms.
	for _, h := range []string{"", "80", "c000", "e00000", "f0000000", "f400000000000000", "f8"} {
		if _, _, err := ReadVarint(mustHex(h)); !errors.Is(err, ErrVarint) {
			t.Errorf("truncated %q: %v", h, err)
		}
	}
}

func FuzzVarint(f *testing.F) {
	for _, v := range varintVectors {
		f.Add(v.v)
	}
	f.Fuzz(func(t *testing.T, v uint64) {
		b := AppendVarint(nil, v)
		got, n, err := ReadVarint(b)
		if err != nil || got != v || n != len(b) || n > MaxVarintLen+1 {
			t.Fatalf("%#x -> %x -> %#x, %d, %v", v, b, got, n, err)
		}
	})
}

func TestMessageTypes(t *testing.T) {
	// The numbering of upstream src/MumbleProtocol.h.
	names := []string{"Version", "UDPTunnel", "Authenticate", "Ping", "Reject", "ServerSync",
		"ChannelRemove", "ChannelState", "UserRemove", "UserState", "BanList", "TextMessage",
		"PermissionDenied", "ACL", "QueryUsers", "CryptSetup", "ContextActionModify",
		"ContextAction", "UserList", "VoiceTarget", "PermissionQuery", "CodecVersion",
		"UserStats", "RequestBlob", "ServerConfig", "SuggestConfig", "PluginDataTransmission"}
	for i, name := range names {
		mt := MessageType(i)
		if mt.String() != name {
			t.Errorf("type %d = %s, want %s", i, mt, name)
		}
		m := NewMessage(mt)
		if string(m.ProtoReflect().Descriptor().Name()) != name {
			t.Errorf("NewMessage(%d) = %T", i, m)
		}
		if got, ok := TypeOf(m); !ok || got != mt {
			t.Errorf("TypeOf(%T) = %d, %v", m, got, ok)
		}
	}
	if MessageType(27).Known() || NewMessage(27) != nil {
		t.Error("type 27 known")
	}
	if _, ok := TypeOf(&mumblepb.UserState_VolumeAdjustment{}); ok {
		t.Error("TypeOf accepted a nested message")
	}
}

func TestFrameRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	w := NewWriter(&buf)
	msgs := []proto.Message{
		VersionMessage(MakeVersion(1, 5, 735), "test", "linux", ""),
		&mumblepb.Authenticate{Username: proto.String("alice"), Opus: proto.Bool(true)},
		&mumblepb.UDPTunnel{Packet: []byte{0x20, 0x05}},
		&mumblepb.Ping{Timestamp: proto.Uint64(42)},
	}
	for _, m := range msgs {
		if err := w.WriteMessage(m); err != nil {
			t.Fatal(err)
		}
	}
	// An unknown type in the middle is skipped by ReadMessage.
	if err := w.WriteFrame(99, []byte("??")); err != nil {
		t.Fatal(err)
	}
	if err := w.WriteMessage(&mumblepb.ServerSync{Session: proto.Uint32(7)}); err != nil {
		t.Fatal(err)
	}

	raw := buf.Bytes()
	// The tunnel frame's payload is the raw packet, not a protobuf.
	tunnel := mustHex("0001 00000002 2005")
	if !bytes.Contains(raw, tunnel) {
		t.Fatalf("tunnel frame %x not in stream %x", tunnel, raw)
	}

	r := NewReader(bytes.NewReader(raw))
	for _, want := range msgs {
		_, got, err := r.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		if !proto.Equal(got, want) {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
	mt, m, err := r.ReadMessage()
	if err != nil || mt != 99 || m != nil {
		t.Fatalf("unknown frame: %v %v %v", mt, m, err)
	}
	if _, m, err = r.ReadMessage(); err != nil || m.(*mumblepb.ServerSync).GetSession() != 7 {
		t.Fatalf("after unknown: %v %v", m, err)
	}
	if _, _, err := r.ReadMessage(); err != io.EOF {
		t.Fatalf("end: %v, want io.EOF", err)
	}
}

func TestFrameErrors(t *testing.T) {
	r := NewReader(bytes.NewReader(mustHex("0003 00000010 01")))
	if _, err := r.ReadFrame(); err != io.ErrUnexpectedEOF {
		t.Fatalf("truncated payload: %v", err)
	}
	r = NewReader(bytes.NewReader(mustHex("0003 0000")))
	if _, err := r.ReadFrame(); err != io.ErrUnexpectedEOF {
		t.Fatalf("truncated header: %v", err)
	}
	r = NewReader(bytes.NewReader(mustHex("0003 00000100")))
	r.SetMaxFrameSize(255)
	if _, err := r.ReadFrame(); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("oversize: %v", err)
	}
	r = NewReader(bytes.NewReader(mustHex("0003 00800000")))
	if _, err := r.ReadFrame(); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("over murmur's limit: %v", err)
	}
	// A required proto2 field missing (UserRemove.session).
	if _, err := DecodeMessage(Frame{Type: TypeUserRemove, Payload: nil}); err == nil {
		t.Fatal("UserRemove without session decoded")
	}
	if _, err := EncodeMessage(&mumblepb.UserState_VolumeAdjustment{}); err == nil {
		t.Fatal("nested message encoded")
	}
}

func TestWriterConcurrent(t *testing.T) {
	var buf bytes.Buffer
	w := NewWriter(&buf)
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			for range 50 {
				_ = w.WriteFrame(TypeUDPTunnel, bytes.Repeat([]byte{byte(i)}, 100+i))
			}
		})
	}
	wg.Wait()
	r := NewReader(&buf)
	for range 400 {
		f, err := r.ReadFrame()
		if err != nil {
			t.Fatal(err)
		}
		i := int(f.Payload[0])
		if len(f.Payload) != 100+i || !bytes.Equal(f.Payload, bytes.Repeat([]byte{byte(i)}, 100+i)) {
			t.Fatal("interleaved frames")
		}
	}
}

func TestVersion(t *testing.T) {
	v := MakeVersion(1, 5, 735)
	if uint64(v) != 1<<48|5<<32|735<<16 || v.String() != "1.5.735" {
		t.Fatalf("v2 = %#x %s", uint64(v), v)
	}
	if v.V1() != 0x0105ff { // patch saturates at 255
		t.Fatalf("V1 = %#x", v.V1())
	}
	if got := FromV1(0x010402); got != MakeVersion(1, 4, 2) {
		t.Fatalf("FromV1 = %s", got)
	}
	m := VersionMessage(MakeVersion(1, 4, 0), "Mumble 1.4", "", "")
	if m.VersionV2 != nil || m.GetVersionV1() != 0x010400 || m.Os != nil {
		t.Fatalf("1.4 message = %v", m)
	}
	if VersionOf(m) != MakeVersion(1, 4, 0) {
		t.Fatal("VersionOf(v1)")
	}
	m = VersionMessage(v, "", "", "")
	if m.GetVersionV2() != uint64(v) || m.GetVersionV1() != 0x0105ff || VersionOf(m) != v {
		t.Fatalf("1.5 message = %v", m)
	}
	if VersionOf(nil) != 0 || VersionOf(&mumblepb.Version{}) != 0 {
		t.Fatal("VersionOf(empty)")
	}
	if FormatFor(0) != FormatLegacy || FormatFor(MakeVersion(1, 4, 99)) != FormatLegacy ||
		FormatFor(MakeVersion(1, 5, 0)) != FormatProtobuf {
		t.Fatal("FormatFor")
	}
}

func f32le(f float32) string {
	b := math.Float32bits(f)
	return hex.EncodeToString([]byte{byte(b), byte(b >> 8), byte(b >> 16), byte(b >> 24)})
}

// TestLegacyAudioGolden: the bytes worked out by hand from upstream
// prepareAudioPacket_legacy / addPositionalData_legacy.
func TestLegacyAudioGolden(t *testing.T) {
	cases := []struct {
		name string
		d    Direction
		a    Audio
		hex  string
	}{
		{"to client, terminator", ToClient,
			Audio{TargetOrContext: ContextNormal, Sender: 5, FrameNumber: 300, Opus: []byte("abc"), Terminator: true},
			"80 05 812c a003 616263"},
		{"to server, whisper target, position", ToServer,
			Audio{TargetOrContext: 3, FrameNumber: 2, Opus: []byte{0xfc}, Positions: []float32{1, -2.5, 0}},
			"83 02 01 fc" + f32le(1) + f32le(-2.5) + f32le(0)},
		{"loopback, big sequence", ToServer,
			Audio{TargetOrContext: TargetLoopback, FrameNumber: 0x12345678, Opus: bytes.Repeat([]byte{7}, 200)},
			"9f f012345678 80c8" + strings.Repeat("07", 200)},
	}
	for _, c := range cases {
		want := mustHex(c.hex)
		got, err := AppendAudio(nil, FormatLegacy, c.d, &c.a)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s: encode = %x, %v; want %x", c.name, got, err, want)
		}
		p, err := DecodePacket(want, FormatLegacy, c.d)
		if err != nil || p.Kind != KindAudio || p.Format != FormatLegacy {
			t.Fatalf("%s: decode %v %+v", c.name, err, p)
		}
		if !reflect.DeepEqual(p.Audio, c.a) {
			t.Fatalf("%s: decoded %+v, want %+v", c.name, p.Audio, c.a)
		}
	}
}

func TestLegacyPingGolden(t *testing.T) {
	got, _ := AppendPing(nil, FormatLegacy, ToServer, &Ping{Timestamp: 0x4000})
	if want := mustHex("20 c04000"); !bytes.Equal(got, want) {
		t.Fatalf("ping = %x, want %x", got, want)
	}
	p, err := DecodePacket(got, FormatLegacy, ToClient)
	if err != nil || p.Kind != KindPing || p.Ping.Timestamp != 0x4000 {
		t.Fatalf("decode ping: %+v %v", p, err)
	}

	// Server-info query and reply (unencrypted, no header byte).
	q, _ := AppendPing(nil, FormatLegacy, ToServer, &Ping{Timestamp: 0x0102030405060708, RequestExtended: true})
	if want := mustHex("00000000 0807060504030201"); !bytes.Equal(q, want) {
		t.Fatalf("query = %x, want %x", q, want)
	}
	qp, qf, err := DecodeUnconnectedPing(q, ToServer)
	if err != nil || qf != FormatLegacy || !qp.RequestExtended || qp.Timestamp != 0x0102030405060708 {
		t.Fatalf("decode query: %+v %v", qp, err)
	}
	if _, _, err := DecodeUnconnectedPing(q, ToClient); err == nil {
		t.Fatal("query accepted as a reply")
	}
	info := Ping{Timestamp: 0x0102030405060708, Extended: true, ServerVersion: MakeVersion(1, 5, 735),
		UserCount: 3, MaxUserCount: 100, MaxBandwidthPerUser: 558000}
	r, _ := AppendPing(nil, FormatLegacy, ToClient, &info)
	if want := mustHex("000105ff 0807060504030201 00000003 00000064 000883b0"); !bytes.Equal(r, want) {
		t.Fatalf("reply = %x, want %x", r, want)
	}
	rp, _, err := DecodeUnconnectedPing(r, ToClient)
	info.ServerVersion = MakeVersion(1, 5, 255) // v1 saturates
	if err != nil || rp != info {
		t.Fatalf("decode reply: %+v %v", rp, err)
	}

	// A protobuf query (what a 1.5 server browser sends).
	pq, _ := AppendPing(nil, FormatProtobuf, ToServer, &Ping{Timestamp: 5, RequestExtended: true})
	if qp, qf, err := DecodeUnconnectedPing(pq, ToServer); err != nil || qf != FormatProtobuf || !qp.RequestExtended {
		t.Fatalf("protobuf query: %+v %v %v", qp, qf, err)
	}

	// Inside a connection a 24-byte legacy voice packet is voice, not a
	// server-info reply (upstream's decoder gets this wrong).
	a := Audio{Sender: 0x275897d0, FrameNumber: 101, Opus: bytes.Repeat([]byte{9}, 16)}
	b, _ := AppendAudio(nil, FormatLegacy, ToClient, &a)
	if len(b) != 24 {
		t.Fatalf("setup: %d bytes", len(b))
	}
	if p, err := DecodePacket(b, FormatLegacy, ToClient); err != nil || p.Kind != KindAudio || !reflect.DeepEqual(p.Audio, a) {
		t.Fatalf("24-byte voice: %+v %v", p, err)
	}
}

func TestProtobufAudio(t *testing.T) {
	// Upstream writes the "static" fields first and the target/context
	// after; field order must not matter.
	up := mustHex("00 2001 2a026162 0800")
	p, err := DecodePacket(up, FormatProtobuf, ToServer)
	if err != nil || p.Audio.TargetOrContext != 0 || p.Audio.FrameNumber != 1 || string(p.Audio.Opus) != "ab" {
		t.Fatalf("decode upstream order: %+v %v", p, err)
	}

	for _, d := range []Direction{ToServer, ToClient} {
		a := Audio{TargetOrContext: 2, FrameNumber: 1 << 40, Opus: []byte("opus!"), Terminator: true,
			Positions: []float32{1, 2, 3}}
		if d == ToClient {
			a.Sender = 77
			a.VolumeAdjustment = 0.5
		}
		b, err := AppendAudio([]byte{0xEE}, FormatProtobuf, d, &a)
		if err != nil || b[0] != 0xEE || b[1] != 0 {
			t.Fatalf("encode: %x %v", b, err)
		}
		p, err := DecodePacket(b[1:], FormatProtobuf, d)
		if err != nil || !reflect.DeepEqual(p.Audio, a) {
			t.Fatalf("dir %d: decoded %+v %v, want %+v", d, p.Audio, err, a)
		}
	}
	// A client's target is field 1, a server's context field 2.
	b, _ := AppendAudio(nil, FormatProtobuf, ToServer, &Audio{TargetOrContext: 0, Opus: []byte{1}})
	if !bytes.Contains(b, []byte{0x08, 0x00}) {
		t.Fatalf("target 0 not encoded explicitly: %x", b)
	}
	b, _ = AppendAudio(nil, FormatProtobuf, ToClient, &Audio{TargetOrContext: 1, Opus: []byte{1}})
	if !bytes.Contains(b, []byte{0x10, 0x01}) {
		t.Fatalf("context not field 2: %x", b)
	}
}

func TestProtobufPing(t *testing.T) {
	for _, p := range []Ping{
		{Timestamp: 99},
		{Timestamp: 99, RequestExtended: true},
		{Timestamp: 99, Extended: true, ServerVersion: MakeVersion(1, 5, 735), UserCount: 1, MaxUserCount: 2, MaxBandwidthPerUser: 3},
	} {
		b, err := AppendPing(nil, FormatProtobuf, ToClient, &p)
		if err != nil || b[0] != 1 {
			t.Fatalf("encode %x %v", b, err)
		}
		got, err := DecodePacket(b, FormatProtobuf, ToClient)
		if err != nil || got.Kind != KindPing || got.Ping != p {
			t.Fatalf("decoded %+v %v, want %+v", got.Ping, err, p)
		}
		// A legacy connection takes a protobuf ping too.
		got, err = DecodePacket(b, FormatLegacy, ToServer)
		if err != nil || got.Format != FormatProtobuf || got.Ping != p {
			t.Fatalf("on legacy: %+v %v", got, err)
		}
	}
}

func TestDecodeErrors(t *testing.T) {
	cases := []struct {
		name string
		f    Format
		d    Direction
		hex  string
		err  error
	}{
		{"empty", FormatLegacy, ToServer, "", ErrMalformed},
		{"header only", FormatLegacy, ToServer, "80", ErrMalformed},
		{"CELT alpha", FormatLegacy, ToServer, "00 01 02 03", ErrUnsupportedCodec},
		{"Speex", FormatLegacy, ToServer, "40 01 02 03", ErrUnsupportedCodec},
		{"CELT beta", FormatLegacy, ToServer, "60 01 02 03", ErrUnsupportedCodec},
		{"type 5", FormatLegacy, ToServer, "a0 01 02 03", ErrMalformed},
		{"opus overruns", FormatLegacy, ToServer, "80 01 05 6161", ErrMalformed},
		{"trailing junk", FormatLegacy, ToServer, "80 01 01 61 0000", ErrMalformed},
		{"truncated varint", FormatLegacy, ToClient, "80 05 81", ErrMalformed},
		{"long legacy ping", FormatLegacy, ToServer, "20 f4 0000000000000000 00", ErrMalformed},
		{"pb type 2", FormatProtobuf, ToServer, "02 00", ErrMalformed},
		{"pb garbage", FormatProtobuf, ToServer, "00 ffffffff", ErrMalformed},
		{"pb no opus", FormatProtobuf, ToServer, "00 2001", ErrMalformed},
		{"pb two positions", FormatProtobuf, ToServer, "00 2a0161 3208 0000803f 0000803f", ErrMalformed},
		{"pb lone ping byte", FormatProtobuf, ToServer, "01", ErrMalformed},
	}
	for _, c := range cases {
		if _, err := DecodePacket(mustHex(c.hex), c.f, c.d); !errors.Is(err, c.err) {
			t.Errorf("%s: %v, want %v", c.name, err, c.err)
		}
	}
	if _, err := DecodePacket(make([]byte, MaxUDPPacketSize+1), FormatLegacy, ToServer); !errors.Is(err, ErrPacketTooLarge) {
		t.Errorf("oversize: %v", err)
	}
}

func TestEncodeErrors(t *testing.T) {
	for _, c := range []struct {
		f Format
		a Audio
	}{
		{FormatLegacy, Audio{TargetOrContext: 32, Opus: []byte{1}}},
		{FormatLegacy, Audio{Opus: make([]byte, MaxLegacyOpusSize+1)}},
		{FormatProtobuf, Audio{}},
		{FormatProtobuf, Audio{Opus: []byte{1}, Positions: []float32{1}}},
	} {
		if _, err := AppendAudio(nil, c.f, ToServer, &c.a); !errors.Is(err, ErrInvalidAudio) {
			t.Errorf("%v %+v: %v", c.f, c.a, err)
		}
	}
	dst := []byte("keep")
	out, err := AppendAudio(dst, FormatProtobuf, ToServer, &Audio{Opus: make([]byte, MaxUDPPacketSize)})
	if !errors.Is(err, ErrPacketTooLarge) || string(out) != "keep" {
		t.Errorf("oversize: %q %v", out, err)
	}
}

// FuzzDecodePacket: no input panics, and whatever decodes as Opus audio
// re-encodes to something that decodes the same.
func FuzzDecodePacket(f *testing.F) {
	f.Add(mustHex("80 05 812c a003 616263"), false, true)
	f.Add(mustHex("00 2001 2a026162 0800"), true, false)
	f.Add(mustHex("20 c04000"), false, false)
	f.Add(mustHex("00000000 0807060504030201"), false, false)
	f.Fuzz(func(t *testing.T, b []byte, protobuf, toClient bool) {
		fm, d := FormatLegacy, ToServer
		if protobuf {
			fm = FormatProtobuf
		}
		if toClient {
			d = ToClient
		}
		p, err := DecodePacket(b, fm, d)
		if err != nil || p.Kind != KindAudio {
			return
		}
		enc, err := AppendAudio(nil, p.Format, d, &p.Audio)
		if err != nil {
			return // e.g. a legacy terminator-only packet with no Opus, in protobuf
		}
		q, err := DecodePacket(enc, p.Format, d)
		if err != nil {
			t.Fatalf("re-encoded %x does not decode: %v", enc, err)
		}
		if !reflect.DeepEqual(norm(q.Audio), norm(p.Audio)) {
			t.Fatalf("round trip %+v != %+v", q.Audio, p.Audio)
		}
	})
}

func norm(a Audio) Audio {
	if len(a.Opus) == 0 {
		a.Opus = nil
	}
	if a.VolumeAdjustment == 1 || a.VolumeAdjustment != a.VolumeAdjustment {
		a.VolumeAdjustment = 0
	}
	for i, p := range a.Positions {
		if p != p { // NaN
			a.Positions[i] = 0
		}
	}
	return a
}
