package model

import (
	"testing"
	"time"
)

func TestPermValues(t *testing.T) {
	// Mumble's numeric values are part of the wire contract.
	if PermWrite != 1 || PermListen != 0x800 || PermKick != 0x10000 || PermResetUserContent != 0x100000 || PermCached != 0x8000000 {
		t.Fatal("permission bit values drifted from Mumble's")
	}
	if PermScreenShare != 0x1000 || PermCamera != 0x2000 {
		t.Fatal("ScreenShare / Camera bits drifted from the protocol's")
	}
	if PermDefault != 0x3F0E {
		t.Fatalf("PermDefault = %#x, want 0x3f0e", uint64(PermDefault))
	}
	if PermAll&PermCached != 0 {
		t.Fatal("Cached must not be grantable")
	}
	if got := (PermEnter | PermSpeak).String(); got != "Enter|Speak" {
		t.Fatalf("String = %q", got)
	}
	if got := PermCamera.String(); got != "Camera" {
		t.Fatalf("String = %q", got)
	}
	if got := Perm(0x4000).String(); got != "0x4000" {
		t.Fatalf("unknown bits = %q", got)
	}
}

func TestBanExpired(t *testing.T) {
	now := time.Unix(1000, 0)
	if (Ban{Start: now.Add(-time.Hour)}).Expired(now) {
		t.Fatal("permanent ban expired")
	}
	if !(Ban{Start: now.Add(-time.Hour), Duration: time.Minute}).Expired(now) {
		t.Fatal("old ban still active")
	}
}
