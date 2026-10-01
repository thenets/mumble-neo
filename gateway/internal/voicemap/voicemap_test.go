package voicemap

import (
	"testing"
	"time"
)

func newTestMap(t *testing.T, slots int) (*Assignment, *time.Time) {
	t.Helper()
	now := time.Now()
	a := New(slots)
	a.now = func() time.Time { return now }
	return a, &now
}

func TestClaimIsStable(t *testing.T) {
	a, _ := newTestMap(t, 4)

	first := a.Claim(100)
	for i := 0; i < 20; i++ {
		if got := a.Claim(100); got != first {
			t.Fatalf("claim %d changed slot from %d to %d", i, first, got)
		}
	}
}

func TestDistinctSpeakersGetDistinctSlots(t *testing.T) {
	a, _ := newTestMap(t, 4)

	seen := map[int]uint32{}
	for _, session := range []uint32{10, 11, 12, 13} {
		slot := a.Claim(session)
		if other, dup := seen[slot]; dup {
			t.Fatalf("session %d and %d both got slot %d", session, other, slot)
		}
		seen[slot] = session
	}
}

func TestSlotIsReusedAfterHold(t *testing.T) {
	a, clock := newTestMap(t, 2)

	a.Claim(1)
	a.Claim(2)

	// Nobody has spoken for longer than the hold window.
	*clock = clock.Add(hold + time.Second)

	// The next speaker must land in a slot that was actually freed, rather than
	// evicting someone who is still mid-sentence.
	slot := a.Claim(3)
	if slot != 0 && slot != 1 {
		t.Fatalf("slot = %d, want one of the freed slots", slot)
	}
}

func TestEvictsQuietestWhenFull(t *testing.T) {
	a, clock := newTestMap(t, 2)

	a.Claim(1)
	*clock = clock.Add(100 * time.Millisecond)
	a.Claim(2)
	*clock = clock.Add(100 * time.Millisecond)

	// Slots are full and nobody is silent enough to expire, so the quietest
	// speaker is evicted. 1 spoke first, so 1 goes.
	slot := a.Claim(3)
	got := a.Active()
	if len(got) != 2 {
		t.Fatalf("active = %v, want two speakers", got)
	}
	if contains(got, 1) {
		t.Errorf("session 1 should have been evicted, active = %v", got)
	}
	if slot < 0 || slot > 1 {
		t.Errorf("slot = %d, out of range", slot)
	}
}

func TestReleaseFreesSlot(t *testing.T) {
	a, _ := newTestMap(t, 1)

	a.Claim(1)
	a.Release(1)
	if got := a.Active(); len(got) != 0 {
		t.Fatalf("active after release = %v, want empty", got)
	}
	// The freed slot must be reusable.
	if slot := a.Claim(2); slot != 0 {
		t.Errorf("slot after release = %d, want 0", slot)
	}
}

func TestDefaultSlotsWhenUnset(t *testing.T) {
	if got := New(0).Slots(); got != DefaultSlots {
		t.Errorf("Slots() = %d, want %d", got, DefaultSlots)
	}
	if got := New(-3).Slots(); got != DefaultSlots {
		t.Errorf("Slots() = %d, want %d for a negative request", got, DefaultSlots)
	}
}

func contains(list []uint32, want uint32) bool {
	for _, v := range list {
		if v == want {
			return true
		}
	}
	return false
}

func got33(v []uint32) []uint32 { return v }
