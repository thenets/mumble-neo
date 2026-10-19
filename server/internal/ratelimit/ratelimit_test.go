package ratelimit

import (
	"testing"
	"time"
)

func TestBucketBurstAndRefill(t *testing.T) {
	t0 := time.Unix(1000, 0)
	b := New(2, 3)
	for i := 0; i < 3; i++ {
		if !b.Allow(t0) {
			t.Fatalf("burst token %d refused", i)
		}
	}
	if b.Allow(t0) {
		t.Fatal("4th token allowed without refill")
	}
	if !b.Allow(t0.Add(500 * time.Millisecond)) {
		t.Fatal("token not refilled after 0.5 s at 2/s")
	}
	if b.Allow(t0.Add(500 * time.Millisecond)) {
		t.Fatal("refilled more than one token")
	}
	// Long idle refills to burst only.
	if got := b.Tokens(t0.Add(time.Hour)); got != 3 {
		t.Fatalf("tokens after idle = %v, want 3", got)
	}
	// Clock going backwards neither refills nor panics.
	if got := b.Tokens(t0); got != 3 {
		t.Fatalf("tokens after backwards clock = %v", got)
	}
	if b.AllowN(t0.Add(time.Hour), 4) {
		t.Fatal("AllowN above burst succeeded")
	}
}

func TestKeyedSeparatesAndEvicts(t *testing.T) {
	t0 := time.Unix(1000, 0)
	k := NewKeyed[string](1, 1, time.Minute)
	if !k.Allow("a", t0) || k.Allow("a", t0) {
		t.Fatal("bucket a wrong")
	}
	if !k.Allow("b", t0) {
		t.Fatal("bucket b should be independent")
	}
	if k.Len() != 2 {
		t.Fatalf("len %d", k.Len())
	}
	k.Allow("c", t0.Add(2*time.Minute))
	if k.Len() != 1 {
		t.Fatalf("idle buckets not evicted: len %d", k.Len())
	}
}
