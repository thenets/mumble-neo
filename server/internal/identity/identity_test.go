package identity

import (
	"bytes"
	"testing"
)

// TestTranscriptBytes pins the transcript layout documented in docs/protocol.md.
func TestTranscriptBytes(t *testing.T) {
	ch := bytes.Repeat([]byte{0xAA}, ChallengeSize)
	id := bytes.Repeat([]byte{0xBB}, ServerIDSize)
	got := Transcript("h:1", ch, id)
	want := append([]byte("mumble-neo/1 auth\x00\x03h:1"), append(ch, id...)...)
	if !bytes.Equal(got, want) {
		t.Fatalf("transcript\n got %x\nwant %x", got, want)
	}
}

func TestFingerprint(t *testing.T) {
	// SHA-256("") as hex.
	if got := Fingerprint(nil); got != "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" {
		t.Fatalf("fingerprint %s", got)
	}
}
