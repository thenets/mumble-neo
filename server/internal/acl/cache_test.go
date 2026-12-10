package acl

import (
	"testing"

	"github.com/thenets/mumble-neo/server/internal/model"
)

func TestCache(t *testing.T) {
	tr := layout()
	a := subj{session: 1, user: 5, channel: chA}
	b := subj{session: 2, user: 7, channel: chA}
	c := NewCache()

	if got := c.Get(tr, a, chA); got != def {
		t.Fatalf("first Get %v", got)
	}
	if p, ok := c.Peek(1, chA); !ok || p != def {
		t.Fatalf("Peek %v %v", p, ok)
	}
	if _, ok := c.Peek(1, chB); ok {
		t.Fatal("Peek hit on unevaluated channel")
	}
	c.Get(tr, b, chA)

	// A change without invalidation is not seen: the value is memoised.
	tr.entries(chA, here("in", 0, speak))
	if got := c.Get(tr, a, chA); got != def {
		t.Fatalf("stale Get expected, got %v", got)
	}

	// A move invalidates only the mover.
	a.channel = chB
	c.InvalidateSession(a.session)
	if got := c.Get(tr, a, chA); got != def { // not "in" A any more
		t.Fatalf("after move %v", got)
	}
	if got := c.Get(tr, b, chA); got != def {
		t.Fatalf("other session should still be cached, got %v", got)
	}

	// A global invalidation is a generation bump.
	g := c.Generation()
	c.Invalidate()
	if c.Generation() != g+1 {
		t.Fatalf("generation %d -> %d", g, c.Generation())
	}
	if _, ok := c.Peek(2, chA); ok {
		t.Fatal("Peek hit after Invalidate")
	}
	if got := c.Get(tr, b, chA); got != def&^speak {
		t.Fatalf("after Invalidate %v", got)
	}

	c.Forget(b.session)
	if _, ok := c.Peek(2, chA); ok {
		t.Fatal("Peek hit after Forget")
	}

	if got := c.Get(tr, subj{session: 3, super: true}, chA); got != model.PermAll {
		t.Fatalf("superuser %v", got)
	}
	if !c.Has(tr, subj{session: 3, super: true}, chB, model.PermKick) {
		t.Fatal("superuser Has")
	}
}
