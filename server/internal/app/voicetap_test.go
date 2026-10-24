package app

import (
	"os"
	"path/filepath"
	"testing"
)

func TestVoiceTapFromEnv(t *testing.T) {
	tap, closeTap, err := voiceTapFromEnv(nil)
	if err != nil || tap != nil {
		t.Fatalf("unset: %v %v", tap != nil, err)
	}
	closeTap()

	path := filepath.Join(t.TempDir(), "tap")
	t.Setenv(VoiceTapEnv, path)
	tap, closeTap, err = voiceTapFromEnv(nil)
	if err != nil || tap == nil {
		t.Fatal(err)
	}
	tap(7, []byte{0xab, 0x01})
	tap(300, []byte{})
	closeTap()
	tap(8, []byte{1}) // after close: dropped
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "7 ab01\n300 \n" {
		t.Fatalf("tap file %q", got)
	}
}
