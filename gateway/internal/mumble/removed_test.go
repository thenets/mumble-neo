package mumble

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

// TestReplacedSessionSaysWhy pins what murmur 1.5 does when the same user
// connects twice, and that the client surfaces it: before closing the older
// connection it sends that session a UserRemove for itself with the reason
// DuplicateSessionReason, and Disconnected carries it as a *RemovedError
// instead of a bare EOF. The gateway turns this into "signed in from another
// tab or device"; if a murmur upgrade changes the text, this fails first.
//
// Same name from the same address is enough for murmur to treat it as the same
// user, which is also what happens for a certificate.
func TestReplacedSessionSaysWhy(t *testing.T) {
	addr := testMurmur(t)
	name := fmt.Sprintf("twice-%d", time.Now().UnixNano()%100000)
	dial := func() *Client {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		c, err := Dial(ctx, Config{Address: addr, Username: name, InsecureSkipVerify: true, DisableUDP: true})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		return c
	}

	first := dial()
	_ = dial()

	deadline := time.After(10 * time.Second)
	for {
		select {
		case ev, ok := <-first.Events():
			if !ok {
				t.Fatal("event stream closed without a Disconnected event")
			}
			d, isDisc := ev.(Disconnected)
			if !isDisc {
				continue
			}
			var removed *RemovedError
			if !errors.As(d.Err, &removed) {
				t.Fatalf("Disconnected.Err = %v (%T), want a *RemovedError", d.Err, d.Err)
			}
			if !removed.Duplicate() {
				t.Fatalf("removed with %+v; want murmur's duplicate-session reason %q", removed, DuplicateSessionReason)
			}
			t.Logf("older session ended with: %v", d.Err)
			return
		case <-deadline:
			t.Fatal("the older session was not dropped")
		}
	}
}

func TestRemovedErrorText(t *testing.T) {
	cases := []struct {
		err  RemovedError
		want string
	}{
		{RemovedError{Reason: DuplicateSessionReason}, "removed from the server: " + DuplicateSessionReason},
		{RemovedError{Actor: 3, Reason: "spam"}, "kicked from the server: spam"},
		{RemovedError{Actor: 3, Ban: true}, "banned from the server"},
	}
	for _, tc := range cases {
		if got := tc.err.Error(); got != tc.want {
			t.Errorf("%+v: %q, want %q", tc.err, got, tc.want)
		}
	}
	if (&RemovedError{Actor: 2, Reason: DuplicateSessionReason}).Duplicate() {
		t.Error("a kick by a user quoting the duplicate reason counted as a duplicate session")
	}
}
