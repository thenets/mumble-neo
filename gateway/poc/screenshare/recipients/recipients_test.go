package recipients

import "testing"

// Selecting recipients is easy to get subtly wrong, and every mistake fails
// silently: Mumble forwards a plugin message only to the sessions named in
// receiverSessions, so a wrong list simply delivers nothing, with no error
// anywhere. These tests exist because "nothing happened" is the only symptom.
func TestSelectsEveryoneElseInTheChannel(t *testing.T) {
	peers := []Peer{
		{Session: 1, Channel: 10, Connected: true},
		{Session: 2, Channel: 10, Connected: true},
		{Session: 3, Channel: 10, Connected: true},
		{Session: 4, Channel: 20, Connected: true},
	}

	got := Select(peers, 1, 10)
	want := []uint32{2, 3}

	if len(got) != len(want) {
		t.Fatalf("Select = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("Select[%d] = %d, want %d", i, got[i], want[i])
		}
	}
}

func TestExcludesSelf(t *testing.T) {
	peers := []Peer{
		{Session: 7, Channel: 1, Connected: true},
		{Session: 8, Channel: 1, Connected: true},
	}
	for _, s := range Select(peers, 7, 1) {
		if s == 7 {
			t.Error("Select included the sender; it would receive its own screen")
		}
	}
}

func TestExcludesOtherChannels(t *testing.T) {
	peers := []Peer{
		{Session: 1, Channel: 10, Connected: true},
		{Session: 2, Channel: 10, Connected: true},
		{Session: 3, Channel: 11, Connected: true},
	}
	for _, s := range Select(peers, 1, 10) {
		if s == 3 {
			t.Error("Select included a user in another channel")
		}
	}
}

// A disconnected session must not be named. murmur looks the receiver up and only
// forwards if it exists and is authenticated, so a stale id is harmless to the
// server but wasteful, and it hides the fact that the viewer has gone.
func TestExcludesDisconnectedSessions(t *testing.T) {
	peers := []Peer{
		{Session: 1, Channel: 10, Connected: true},
		{Session: 2, Channel: 10, Connected: false},
		{Session: 3, Channel: 10, Connected: true},
	}
	got := Select(peers, 1, 10)
	for _, s := range got {
		if s == 2 {
			t.Error("Select included a disconnected session")
		}
	}
	if len(got) != 1 || got[0] != 3 {
		t.Errorf("Select = %v, want [3]", got)
	}
}

func TestEmptyRosterYieldsEmptyList(t *testing.T) {
	if got := Select(nil, 1, 10); len(got) != 0 {
		t.Errorf("Select with no peers = %v, want empty", got)
	}
}

// Selecting nobody is not an error. It is the documented trap: the server drops
// the message, so the sender must be told that there is no one to send to rather
// than assuming the frame was delivered.
func TestEmptyResultMeansNobodyToSendTo(t *testing.T) {
	peers := []Peer{{Session: 1, Channel: 10, Connected: true}}
	got := Select(peers, 1, 10)
	if len(got) != 0 {
		t.Fatalf("expected no recipients, got %v", got)
	}
	if HasRecipients(got) {
		t.Error("HasRecipients reported true for an empty list")
	}
}

func TestHasRecipients(t *testing.T) {
	if !HasRecipients([]uint32{1}) {
		t.Error("HasRecipients([]uint32{1}) = false")
	}
	if HasRecipients(nil) {
		t.Error("HasRecipients(nil) = true")
	}
	if HasRecipients([]uint32{}) {
		t.Error("HasRecipients(empty) = true")
	}
}

// Selection must not depend on input order, and must not return duplicates even
// if the caller passes a roster with repeats. A duplicated receiver is deduped by
// murmur, but relying on that would hide a bug in our own roster handling.
func TestSelectionIsStableAndDeduplicated(t *testing.T) {
	peers := []Peer{
		{Session: 3, Channel: 10, Connected: true},
		{Session: 2, Channel: 10, Connected: true},
		{Session: 3, Channel: 10, Connected: true},
		{Session: 4, Channel: 10, Connected: true},
	}
	got := Select(peers, 1, 10)
	seen := map[uint32]int{}
	for _, s := range got {
		seen[s]++
	}
	for s, n := range seen {
		if n > 1 {
			t.Errorf("session %d appears %d times", s, n)
		}
	}
	// Ascending order, so the output is deterministic.
	for i := 1; i < len(got); i++ {
		if got[i-1] > got[i] {
			t.Errorf("Select returned %v, want ascending order", got)
			break
		}
	}
}

func TestSelectHandlesZeroSessions(t *testing.T) {
	// Session 0 is not a real session; naming it would be nonsense.
	peers := []Peer{
		{Session: 0, Channel: 10, Connected: true},
		{Session: 5, Channel: 10, Connected: true},
	}
	got := Select(peers, 1, 10)
	for _, s := range got {
		if s == 0 {
			t.Error("Select returned session 0")
		}
	}
}
