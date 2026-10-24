package wire

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"reflect"
	"testing"
)

func TestVideoHeadersRoundTrip(t *testing.T) {
	up := VideoHeader{ShareID: 0xdeadbeef, GOP: 7}
	b := AppendVideoUpHeader(nil, up)
	if len(b) != VideoUpHeaderSize || !bytes.Equal(b, []byte{0xde, 0xad, 0xbe, 0xef, 0, 0, 0, 7}) {
		t.Fatalf("up header % x", b)
	}
	got, err := ReadVideoUpHeader(bytes.NewReader(b))
	if err != nil || got != up {
		t.Fatalf("up: %+v %v", got, err)
	}
	if _, err := ReadVideoUpHeader(bytes.NewReader(b[:5])); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("short up header: %v", err)
	}

	down := VideoHeader{Sender: 300, ShareID: 9, GOP: 1 << 31}
	b = AppendVideoDownHeader(nil, down)
	if !bytes.Equal(b, []byte{0xac, 0x02, 0, 0, 0, 9, 0x80, 0, 0, 0}) {
		t.Fatalf("down header % x", b)
	}
	got, err = ReadVideoDownHeader(bufio.NewReader(bytes.NewReader(b)))
	if err != nil || got != down {
		t.Fatalf("down: %+v %v", got, err)
	}
	if _, err := ReadVideoDownHeader(bufio.NewReader(bytes.NewReader(b[:2]))); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("short down header: %v", err)
	}
}

func TestVideoFrames(t *testing.T) {
	frames := []VideoFrame{
		{Keyframe: true, TS: 0, Data: bytes.Repeat([]byte{0x82}, 300)},
		{TS: 33333, Data: []byte{0x86, 1, 2}},
		{TS: 0xffffffff, Data: []byte{9}},
	}
	var b []byte
	for _, f := range frames {
		b = AppendVideoFrame(b, f)
	}
	if !bytes.Equal(b[:8], []byte{0xac, 0x02, 0x01, 0, 0, 0, 0, 0x82}) {
		t.Fatalf("first frame % x", b[:8])
	}
	r := bufio.NewReader(bytes.NewReader(b))
	for i, want := range frames {
		got, err := ReadVideoFrame(r, nil, 1000)
		if err != nil {
			t.Fatalf("frame %d: %v", i, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("frame %d: %+v", i, got)
		}
	}
	if _, err := ReadVideoFrame(r, nil, 1000); err != io.EOF {
		t.Fatalf("after last: %v, want io.EOF", err)
	}

	bad := []struct {
		name string
		b    []byte
		want error
	}{
		{"zero length", []byte{0, 1, 0, 0, 0, 0}, ErrVideoFrameSize},
		{"over max", AppendVideoFrame(nil, VideoFrame{Data: make([]byte, 1001)}), ErrVideoFrameSize},
		{"reserved flags", []byte{1, 0x03, 0, 0, 0, 0, 0x82}, ErrVideoFlags},
		{"truncated header", []byte{1, 0x01, 0}, io.ErrUnexpectedEOF},
		{"truncated body", []byte{4, 0x01, 0, 0, 0, 0, 0x82}, io.ErrUnexpectedEOF},
	}
	for _, tc := range bad {
		_, err := ReadVideoFrame(bufio.NewReader(bytes.NewReader(tc.b)), nil, 1000)
		if !errors.Is(err, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, err, tc.want)
		}
	}
	// The size check happens before the body is read: a huge declared
	// length fails with no body behind it.
	if _, err := ReadVideoFrame(bufio.NewReader(bytes.NewReader([]byte{0xff, 0xff, 0xff, 0x7f})), nil, 1<<20); !errors.Is(err, ErrVideoFrameSize) {
		t.Fatalf("huge length: %v", err)
	}
}

func TestShareAudio(t *testing.T) {
	c := ShareAudio{Seq: 0x1234, Terminator: true, Body: []byte{0xf8, 1, 2}}
	b := c.AppendClient(nil)
	if !bytes.Equal(b, []byte{0x21, 0x12, 0x34, 0xf8, 1, 2}) {
		t.Fatalf("client body % x", b)
	}
	got, err := ParseClientShareAudio(b)
	if err != nil || !reflect.DeepEqual(got, c) {
		t.Fatalf("client parse %+v %v", got, err)
	}

	s := ShareAudio{Sender: 200, Seq: 2, Body: []byte{0xf8}}
	b = s.AppendServer(nil)
	if !bytes.Equal(b, []byte{0x20, 0xc8, 0x01, 0, 2, 0xf8}) {
		t.Fatalf("server body % x", b)
	}
	got, err = ParseServerShareAudio(b)
	if err != nil || !reflect.DeepEqual(got, s) {
		t.Fatalf("server parse %+v %v", got, err)
	}

	for _, tc := range []struct {
		b    []byte
		want error
	}{
		{nil, ErrShortDatagram},
		{[]byte{0x20, 0}, ErrShortDatagram},
		{[]byte{0x00, 0, 0}, ErrDatagramType},
		{[]byte{0x22, 0, 0}, ErrReservedFlags},
		{[]byte{0x28, 0, 0}, ErrReservedFlags},
		{make([]byte, MaxVoiceBody+1), ErrDatagramTooLarge},
	} {
		if len(tc.b) > 0 && len(tc.b) > MaxVoiceBody {
			tc.b[0] = 0x20
		}
		if _, err := ParseClientShareAudio(tc.b); !errors.Is(err, tc.want) {
			t.Errorf("client % x: %v, want %v", tc.b[:min(len(tc.b), 4)], err, tc.want)
		}
	}
	if _, err := ParseServerShareAudio([]byte{0x20, 0x80}); !errors.Is(err, ErrShortDatagram) {
		t.Errorf("server truncated varint: %v", err)
	}
	if _, err := ParseServerShareAudio([]byte{0x20, 5, 0}); !errors.Is(err, ErrShortDatagram) {
		t.Errorf("server short seq: %v", err)
	}
	if _, err := ParseServerShareAudio([]byte{0x20, 0xff, 0xff, 0xff, 0xff, 0x7f, 0, 0}); !errors.Is(err, ErrBadSender) {
		t.Errorf("server huge sender: %v", err)
	}
}
