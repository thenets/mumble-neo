package neoclient

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/pb"
)

// Every ServerMessage is logged from the first byte on, so a test may await
// something that arrived during setup. The alternative is every test
// re-implementing its own buffer and getting the race wrong.
//
// The log index (Mark) matters: a session that already got one message of a
// kind must not satisfy a wait for the next one, so the *Since variants only
// look at messages at or after a mark taken before the action.

// Mark returns the current log length, for the *Since waits.
func (c *Client) Mark() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.log)
}

// Seen lists the type of every logged message in order, for failure
// messages.
func (c *Client) Seen() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]string, len(c.log))
	for i, l := range c.log {
		out[i] = TypeName(l.msg)
	}
	return out
}

// Messages returns the logged envelopes from index since on.
func (c *Client) Messages(since int) []*pb.ServerMessage {
	c.mu.Lock()
	defer c.mu.Unlock()
	if since < 0 {
		since = 0
	}
	if since > len(c.log) {
		return nil
	}
	out := make([]*pb.ServerMessage, 0, len(c.log)-since)
	for _, l := range c.log[since:] {
		out = append(out, l.msg)
	}
	return out
}

// find returns the newest (newest=true) or oldest logged T at or after since
// that satisfies pred. Callers hold c.mu.
func find[T proto.Message](c *Client, since int, newest bool, pred func(T) bool) (T, bool) {
	var zero T
	if since < 0 {
		since = 0
	}
	n := len(c.log)
	for k := since; k < n; k++ {
		i := k
		if newest {
			i = n - 1 - (k - since)
		}
		if v, ok := as[T](c.log[i].msg); ok && (pred == nil || pred(v)) {
			return v, true
		}
	}
	return zero, false
}

// Latest returns the newest logged T matching pred (nil = any).
func Latest[T proto.Message](c *Client, pred func(T) bool) (T, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return find(c, 0, true, pred)
}

// All returns every logged T matching pred, oldest first.
func All[T proto.Message](c *Client, pred func(T) bool) []T {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []T
	for _, l := range c.log {
		if v, ok := as[T](l.msg); ok && (pred == nil || pred(v)) {
			out = append(out, v)
		}
	}
	return out
}

// Count is len(All(c, pred)).
func Count[T proto.Message](c *Client, pred func(T) bool) int { return len(All(c, pred)) }

// Wait returns the newest logged T matching pred (nil = any), waiting up to
// within for one to arrive.
func Wait[T proto.Message](c *Client, within time.Duration, pred func(T) bool) (T, error) {
	return waitLog(c, 0, true, within, pred)
}

// WaitSince is Wait restricted to messages at or after mark; it returns the
// oldest such match, i.e. the first one caused by what happened after mark.
func WaitSince[T proto.Message](c *Client, mark int, within time.Duration, pred func(T) bool) (T, error) {
	return waitLog(c, mark, false, within, pred)
}

func waitLog[T proto.Message](c *Client, mark int, newest bool, within time.Duration, pred func(T) bool) (T, error) {
	var got T
	err := c.waitFor(within, func() bool {
		v, ok := find(c, mark, newest, pred)
		got = v
		return ok
	})
	if err != nil {
		var zero T
		return zero, fmt.Errorf("neoclient: waiting %s for %T: %w (seen: %s)", within, zero, err, strings.Join(c.Seen(), ", "))
	}
	return got, nil
}

// Await is Wait that fails the test.
func Await[T proto.Message](t testing.TB, c *Client, within time.Duration, pred func(T) bool) T {
	t.Helper()
	v, err := Wait(c, within, pred)
	if err != nil {
		t.Fatalf("%s: %v", c.opts.Name, err)
	}
	return v
}

// AwaitSince is WaitSince that fails the test.
func AwaitSince[T proto.Message](t testing.TB, c *Client, mark int, within time.Duration, pred func(T) bool) T {
	t.Helper()
	v, err := WaitSince(c, mark, within, pred)
	if err != nil {
		t.Fatalf("%s: %v", c.opts.Name, err)
	}
	return v
}

// ExpectNone fails the test if a T matching pred is already logged or
// arrives within the window. Checking the buffer too matters: a test must
// not pass by simply not having looked yet.
func ExpectNone[T proto.Message](t testing.TB, c *Client, within time.Duration, pred func(T) bool) {
	t.Helper()
	ExpectNoneSince(t, c, 0, within, pred)
}

// ExpectNoneSince is ExpectNone for messages at or after mark.
func ExpectNoneSince[T proto.Message](t testing.TB, c *Client, mark int, within time.Duration, pred func(T) bool) {
	t.Helper()
	v, err := WaitSince(c, mark, within, pred)
	if err == nil {
		t.Fatalf("%s: unexpected %T: %v", c.opts.Name, v, v)
	}
	if !errors.Is(err, errTimeout) && !errors.Is(err, ErrClosed) {
		t.Fatalf("%s: %v", c.opts.Name, err)
	}
}

// Join dials and fails the test if the handshake does not succeed. The
// client closes at test cleanup, which also fails the test if the server
// violated the protocol contract (unless Options.AllowViolations).
func Join(t testing.TB, url string, opts Options) *Client {
	t.Helper()
	if opts.Logf == nil {
		opts.Logf = t.Logf
	}
	c, err := Dial(context.Background(), url, opts)
	if err != nil {
		t.Fatalf("neoclient: join %q: %v", opts.Name, err)
	}
	t.Cleanup(func() {
		c.Close()
		if v := c.Violations(); len(v) > 0 && !opts.AllowViolations {
			t.Errorf("neoclient %q: protocol violations:\n  %s", opts.Name, strings.Join(v, "\n  "))
		}
	})
	return c
}

// JoinRejected dials expecting the handshake to be refused and returns the
// rejection; a successful join fails the test.
func JoinRejected(t testing.TB, url string, opts Options) *RejectError {
	t.Helper()
	if opts.Logf == nil {
		opts.Logf = t.Logf
	}
	c, err := Dial(context.Background(), url, opts)
	if err == nil {
		c.Close()
		t.Fatalf("neoclient: join %q succeeded, expected a rejection", opts.Name)
	}
	var re *RejectError
	if !errors.As(err, &re) {
		t.Fatalf("neoclient: join %q: want a rejection, got %v", opts.Name, err)
	}
	return re
}

// AwaitState is WaitState that fails the test.
func (c *Client) AwaitState(t testing.TB, within time.Duration, what string, pred func(*State) bool) {
	t.Helper()
	if err := c.WaitState(within, pred); err != nil {
		t.Fatalf("%s: waiting %s for %s: %v", c.opts.Name, within, what, err)
	}
}

// WaitUser waits until a user with that name is online and returns a copy.
func (c *Client) WaitUser(name string, within time.Duration) (*pb.UserState, error) {
	err := c.WaitState(within, func(s *State) bool { return s.UserNamed(name) != nil })
	if err != nil {
		return nil, fmt.Errorf("neoclient: user %q never appeared: %w", name, err)
	}
	return c.UserNamed(name), nil
}

// WaitGone waits until no user has that name.
func (c *Client) WaitGone(name string, within time.Duration) error {
	err := c.WaitState(within, func(s *State) bool { return s.UserNamed(name) == nil })
	if err != nil {
		return fmt.Errorf("neoclient: user %q still online: %w", name, err)
	}
	return nil
}

// JoinChannel moves us into a channel and waits for the Result.
func (c *Client) JoinChannel(ctx context.Context, channel uint32) error {
	_, err := c.Request(ctx, &pb.UserStateChange{Session: c.Session(), ChannelId: proto.Uint32(channel)})
	return err
}

// SetSelf changes our self-mute / self-deaf.
func (c *Client) SetSelf(ctx context.Context, selfMute, selfDeaf bool) error {
	_, err := c.Request(ctx, &pb.UserStateChange{
		Session: c.Session(), SelfMute: proto.Bool(selfMute), SelfDeaf: proto.Bool(selfDeaf),
	})
	return err
}

// Chat sends a text message to channels (none = our current channel).
func (c *Client) Chat(ctx context.Context, text string, channels ...uint32) error {
	if len(channels) == 0 {
		channels = []uint32{c.Self().GetChannelId()}
	}
	_, err := c.Request(ctx, &pb.TextMessageSend{ChannelIds: channels, Message: text})
	return err
}

// AwaitChat waits for a TextMessage containing substr.
func (c *Client) AwaitChat(t testing.TB, substr string, within time.Duration) *pb.TextMessage {
	t.Helper()
	return Await(t, c, within, func(m *pb.TextMessage) bool { return strings.Contains(m.Message, substr) })
}
