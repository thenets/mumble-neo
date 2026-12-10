package wire

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

func TestFrameRoundTrip(t *testing.T) {
	msgs := []*pb.ClientMessage{
		{Req: 1, Msg: &pb.ClientMessage_Hello{Hello: &pb.Hello{ProtoMajor: 1, ClientName: "t"}}},
		{Req: 0, Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{ClientTimeUs: 42}}},
		{Req: 7, Msg: &pb.ClientMessage_Text{Text: &pb.TextMessageSend{Message: strings.Repeat("x", 100000)}}},
	}
	var buf bytes.Buffer
	for _, m := range msgs {
		if err := WriteFrame(&buf, m); err != nil {
			t.Fatal(err)
		}
	}
	r := NewReader(&buf)
	for i, want := range msgs {
		got := &pb.ClientMessage{}
		if err := r.Read(got); err != nil {
			t.Fatalf("frame %d: %v", i, err)
		}
		if !proto.Equal(got, want) {
			t.Fatalf("frame %d mismatch", i)
		}
	}
	if err := r.Read(&pb.ClientMessage{}); err != io.EOF {
		t.Fatalf("after last frame: %v, want io.EOF", err)
	}
}

func TestFrameTooLarge(t *testing.T) {
	big := &pb.ClientMessage{Msg: &pb.ClientMessage_Text{Text: &pb.TextMessageSend{Message: strings.Repeat("x", MaxFrameSize)}}}
	if _, err := EncodeFrame(big); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("encode: %v, want ErrFrameTooLarge", err)
	}
	// A declared length over the cap must fail without reading the body.
	var b []byte
	b = append(b, 0x81, 0x80, 0x10) // uvarint 262145
	r := NewReader(bytes.NewReader(b))
	if err := r.Read(&pb.ClientMessage{}); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("decode: %v, want ErrFrameTooLarge", err)
	}
}

func TestFrameTruncated(t *testing.T) {
	b, _ := EncodeFrame(&pb.ServerMessage{Req: 3, Msg: &pb.ServerMessage_Pong{Pong: &pb.Pong{ClientTimeUs: 9}}})
	r := NewReader(bytes.NewReader(b[:len(b)-1]))
	if err := r.Read(&pb.ServerMessage{}); err != io.ErrUnexpectedEOF {
		t.Fatalf("got %v, want io.ErrUnexpectedEOF", err)
	}
}

func TestStreamKind(t *testing.T) {
	var buf bytes.Buffer
	_ = WriteStreamKind(&buf, StreamBlobPut)
	k, err := ReadStreamKind(&buf)
	if err != nil || k != StreamBlobPut {
		t.Fatalf("got %v %v", k, err)
	}
	if !StreamControl.ClientBidi() || StreamVoiceUp.ClientBidi() || !StreamVoiceUp.ClientUni() || StreamVoiceDown.ClientUni() {
		t.Fatal("stream direction table wrong")
	}
}

func TestClientVoiceLayout(t *testing.T) {
	// The sealed position is 28 opaque bytes between seq and the body.
	var pos Position
	for i := range pos {
		pos[i] = byte(0x40 + i)
	}
	v := ClientVoice{Target: 5, Seq: 0x1234, Terminator: true, HasPos: true, Pos: pos, Body: []byte{0xAA, 0xBB}}
	b := v.AppendTo(nil)
	want := append(append([]byte{0x03, 5, 0x12, 0x34}, pos[:]...), 0xAA, 0xBB)
	if !bytes.Equal(b, want) {
		t.Fatalf("layout\n got %x\nwant %x", b, want)
	}
	got, err := ParseClientVoice(b)
	if err != nil || !reflect.DeepEqual(got, v) {
		t.Fatalf("parse: %+v %v", got, err)
	}
}

func TestServerVoiceLayout(t *testing.T) {
	v := ServerVoice{Context: ContextWhisper, Sender: 300, Seq: 2, Body: []byte{1, 2, 3}}
	b := v.AppendTo(nil)
	want := []byte{0x00, 2, 0xAC, 0x02, 0x00, 0x02, 1, 2, 3}
	if !bytes.Equal(b, want) {
		t.Fatalf("layout\n got %x\nwant %x", b, want)
	}
	got, err := ParseServerVoice(b)
	if err != nil || !reflect.DeepEqual(got, v) {
		t.Fatalf("parse: %+v %v", got, err)
	}
}

func TestAppendRelay(t *testing.T) {
	in := ClientVoice{Target: 0, Seq: 10, HasPos: true, Pos: Position{4, 5, 6, 27: 7}, Body: []byte{9}}
	with, _ := ParseServerVoice(AppendRelay(nil, &in, ContextListen, 7, true))
	if !with.HasPos || with.Pos != in.Pos || with.Sender != 7 || with.Context != ContextListen || with.Seq != 10 {
		t.Fatalf("relay with pos: %+v", with)
	}
	without, _ := ParseServerVoice(AppendRelay(nil, &in, ContextNormal, 7, false))
	if without.HasPos || !bytes.Equal(without.Body, []byte{9}) {
		t.Fatalf("relay without pos: %+v", without)
	}
}

func TestVoiceErrors(t *testing.T) {
	cases := map[string][]byte{
		"empty":     {},
		"short":     {0x00, 0, 1},
		"ping type": {0x10, 0, 0, 1},
		"reserved":  {0x04, 0, 0, 1},
		"target":    {0x00, 32, 0, 1},
		"short pos": {0x02, 0, 0, 1, 1, 2, 3},
	}
	for name, b := range cases {
		if _, err := ParseClientVoice(b); err == nil {
			t.Errorf("%s: parsed without error", name)
		}
	}
	if _, err := ParseClientVoice(make([]byte, MaxVoiceBody+1)); !errors.Is(err, ErrDatagramTooLarge) {
		t.Errorf("oversize: %v", err)
	}
	if _, err := ParseServerVoice([]byte{0x00, 0, 0x80}); err == nil {
		t.Error("truncated sender varint parsed")
	}
}

func TestPing(t *testing.T) {
	b := AppendPing(nil, 0x0102030405060708)
	if !bytes.Equal(b, []byte{0x10, 1, 2, 3, 4, 5, 6, 7, 8}) {
		t.Fatalf("layout %x", b)
	}
	ts, err := ParsePing(b)
	if err != nil || ts != 0x0102030405060708 {
		t.Fatalf("parse %x %v", ts, err)
	}
	if ty, _ := DatagramType(b); ty != TypePing {
		t.Fatal("type nibble")
	}
	for _, bad := range [][]byte{b[:8], append(b, 0), {0x11, 1, 2, 3, 4, 5, 6, 7, 8}, {0x00, 1, 2, 3, 4, 5, 6, 7, 8}} {
		if _, err := ParsePing(bad); err == nil {
			t.Errorf("ParsePing(%x) succeeded", bad)
		}
	}
}

func TestVoiceStream(t *testing.T) {
	var b []byte
	b = AppendVoiceStreamBody(b, []byte{1, 2, 3})
	b = AppendVoiceStreamBody(b, bytes.Repeat([]byte{7}, 2000))
	r := bufio.NewReader(bytes.NewReader(b))
	one, err := ReadVoiceStreamBody(r, nil)
	if err != nil || !bytes.Equal(one, []byte{1, 2, 3}) {
		t.Fatalf("first: %x %v", one, err)
	}
	two, err := ReadVoiceStreamBody(r, one)
	if err != nil || len(two) != 2000 {
		t.Fatalf("second: %d %v", len(two), err)
	}
	if _, err := ReadVoiceStreamBody(r, nil); err != io.EOF {
		t.Fatalf("end: %v", err)
	}
}

func TestSerial(t *testing.T) {
	cases := []struct {
		a, b uint16
		less bool
	}{
		{1, 2, true}, {2, 1, false}, {65535, 0, true}, {0, 65535, false},
		{65534, 2, true}, {100, 100, false}, {0, 32767, true}, {0, 32769, false},
		{0, 32768, false}, {32768, 0, false},
	}
	for _, c := range cases {
		if got := SeqLess(c.a, c.b); got != c.less {
			t.Errorf("SeqLess(%d,%d) = %v, want %v", c.a, c.b, got, c.less)
		}
	}
	if SeqDiff(1, 65535) != 2 || SeqDiff(65535, 1) != -2 || SeqAdd(65535, 2) != 1 {
		t.Fatal("SeqDiff / SeqAdd wrap")
	}
}

func TestCloseCodes(t *testing.T) {
	c := RejectCode(pb.RejectReason_REJECT_REASON_BANNED)
	if c != 106 {
		t.Fatalf("reject banned = %d", c)
	}
	if r, ok := c.Reject(); !ok || r != pb.RejectReason_REJECT_REASON_BANNED {
		t.Fatal("Reject() round trip")
	}
	rc := RemoveCode(pb.RemoveReason_REMOVE_REASON_REPLACED)
	if rc != 204 {
		t.Fatalf("remove replaced = %d", rc)
	}
	if r, ok := rc.Remove(); !ok || r != pb.RemoveReason_REMOVE_REASON_REPLACED {
		t.Fatal("Remove() round trip")
	}
	if _, ok := CloseProtocolError.Reject(); ok {
		t.Fatal("protocol error is not a reject")
	}
}
