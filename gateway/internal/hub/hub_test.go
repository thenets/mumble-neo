package hub

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/mumble-neo/gateway/internal/mumble"
)

// These tests exercise the hub against a real murmur. They are skipped when no
// server is listening, so `go test ./...` still works on a machine without one.
const testMumbleAddr = "127.0.0.1:64738"

func mumbleAvailable(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := mumble.Dial(ctx, mumble.Config{
		Address:            testMumbleAddr,
		Username:           "probe",
		InsecureSkipVerify: true,
		DialTimeout:        time.Second,
	}); err != nil {
		t.Skipf("no Mumble server at %s (%v); skipping integration test", testMumbleAddr, err)
	}
}

func newTestServer(t *testing.T) (*httptest.Server, *Hub) {
	t.Helper()
	h := New(Config{
		MumbleAddr:  testMumbleAddr,
		DefaultName: "guest",
		Transport:   "webrtc",
	})
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, h
}

// testClient wraps a websocket connection with typed helpers.
type testClient struct {
	t    *testing.T
	conn *websocket.Conn
}

func dialTest(t *testing.T, srv *httptest.Server, name string) *testClient {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", wsURL, err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	c := &testClient{t: t, conn: conn}
	c.send(clientMessage{Type: "hello", Name: name})
	return c
}

func (c *testClient) send(msg clientMessage) {
	c.t.Helper()
	data, err := json.Marshal(msg)
	if err != nil {
		c.t.Fatalf("marshal: %v", err)
	}
	if err := c.conn.WriteMessage(websocket.TextMessage, data); err != nil {
		c.t.Fatalf("write: %v", err)
	}
}

// await reads until a message of the given type arrives or the deadline passes.
func (c *testClient) await(typ string, timeout time.Duration) serverMessage {
	c.t.Helper()
	deadline := time.Now().Add(timeout)

	// The websocket read deadline has to move with ours, since ReadMessage
	// blocks.
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			c.t.Fatalf("timed out waiting for %q", typ)
		}
		_ = c.conn.SetReadDeadline(time.Now().Add(remaining))

		_, data, err := c.conn.ReadMessage()
		if err != nil {
			c.t.Fatalf("waiting for %q: %v", typ, err)
		}
		var msg serverMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			c.t.Fatalf("decode %q: %v", data, err)
		}
		// Errors are returned like any other message: several tests are
		// specifically waiting for one.
		if msg.Type == typ {
			return msg
		}
	}
}

func TestSessionGetsRosterOnHello(t *testing.T) {
	mumbleAvailable(t)
	srv, _ := newTestServer(t)

	c := dialTest(t, srv, "roster-test")

	// The server sends a welcome from ServerSync, and possibly a second one when
	// the channel tree arrives; either is acceptable as long as it is populated.
	var last serverMessage
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		msg := c.await("welcome", time.Until(deadline))
		last = msg
		if msg.Self != nil && msg.Self.Session != 0 && len(msg.Channels) > 0 {
			break
		}
	}

	if last.Self == nil {
		t.Fatal("welcome carried no self")
	}
	if last.Self.Name != "roster-test" {
		t.Errorf("self name = %q, want roster-test", last.Self.Name)
	}
	if !last.Self.Local {
		t.Error("self is not flagged as local")
	}
	if last.Self.Session == 0 {
		t.Error("self has no Mumble session")
	}

	// Every server has a root channel, so an empty tree means the snapshot was
	// taken too early rather than that there is no root.
	var foundRoot bool
	for _, ch := range last.Channels {
		if ch.ID == 0 {
			foundRoot = true
		}
	}
	if !foundRoot {
		t.Errorf("no root channel in %d channels", len(last.Channels))
	}

	// Our own user must appear in the roster.
	var foundSelf bool
	for _, u := range last.Users {
		if u.Session == last.Self.Session {
			foundSelf = true
			if !u.Local {
				t.Error("own user is not flagged local")
			}
		}
	}
	if !foundSelf {
		t.Error("own user missing from roster")
	}
}

func TestRosterUpdatesWhenAnotherUserJoins(t *testing.T) {
	mumbleAvailable(t)
	srv, _ := newTestServer(t)

	alice := dialTest(t, srv, "alice-updates")
	alice.await("welcome", 10*time.Second)

	bob := dialTest(t, srv, "bob-updates")
	welcome := bob.await("welcome", 10*time.Second)

	// Alice must be told about Bob. Roster updates are coalesced, so allow a
	// couple of ticks.
	deadline := time.Now().Add(10 * time.Second)
	var sawBob bool
	for time.Now().Before(deadline) && !sawBob {
		msg := alice.await("roster", time.Until(deadline))
		for _, u := range msg.Roster.Users {
			if u.Name == "bob-updates" {
				sawBob = true
			}
		}
	}
	if !sawBob {
		t.Fatal("alice never saw bob join")
	}
	_ = welcome
}

func TestChatIsDeliveredBetweenSessions(t *testing.T) {
	mumbleAvailable(t)
	srv, _ := newTestServer(t)

	alice := dialTest(t, srv, "chat-alice")
	alice.await("welcome", 10*time.Second)

	bob := dialTest(t, srv, "chat-bob")
	bob.await("welcome", 10*time.Second)

	// Give the server a moment to tell alice about bob, so the message is
	// addressed to a channel both are in and not dropped for lack of listeners.
	time.Sleep(500 * time.Millisecond)

	alice.send(clientMessage{Type: "chat", Message: "hello from alice"})

	msg := bob.await("chat", 10*time.Second)
	if msg.Text != "hello from alice" {
		t.Errorf("chat text = %q, want %q", msg.Text, "hello from alice")
	}
	if msg.From != "chat-alice" {
		t.Errorf("chat sender = %q, want chat-alice", msg.From)
	}
}

func TestUnknownMessageTypeIsReported(t *testing.T) {
	mumbleAvailable(t)
	srv, _ := newTestServer(t)

	c := dialTest(t, srv, "bad-type")
	c.await("welcome", 10*time.Second)

	c.send(clientMessage{Type: "nonsense"})
	msg := c.await("error", 5*time.Second)
	if !strings.Contains(msg.Message, "unknown message type") {
		t.Errorf("error = %q, want it to mention the unknown type", msg.Message)
	}
}

func TestOfferBeforeHelloIsRejected(t *testing.T) {
	mumbleAvailable(t)
	srv, _ := newTestServer(t)

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	data, _ := json.Marshal(clientMessage{Type: "offer", SDP: "v=0"})
	if err := conn.WriteMessage(websocket.TextMessage, data); err != nil {
		t.Fatalf("write: %v", err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, data, err = conn.ReadMessage()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var msg serverMessage
	if err := json.Unmarshal(data, &msg); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if msg.Type != "error" {
		t.Fatalf("got %q, want an error for an offer with no mumble session", msg.Type)
	}
}

func TestSanitiseName(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", "guest"},
		{"   ", "guest"},
		{"alice", "alice"},
		{"  alice  ", "alice"},
		{"al\x00ice", "alice"},
		{"al\nice", "alice"},
		{"tab\there", "tabhere"},
	}
	for _, tc := range cases {
		if got := sanitiseName(tc.in, "guest", 32); got != tc.want {
			t.Errorf("sanitiseName(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	long := strings.Repeat("x", 100)
	if got := sanitiseName(long, "guest", 8); len([]rune(got)) != 8 {
		t.Errorf("name not truncated to 8 runes: %q (%d)", got, len([]rune(got)))
	}
	// Truncation must respect rune boundaries, not split a multi-byte rune.
	multi := sanitiseName("héllo wörld", "guest", 4)
	if multi != "héll" {
		t.Errorf("truncation = %q, want %q", multi, "héll")
	}
}

func TestSameHostOriginCheck(t *testing.T) {
	cases := []struct {
		origin string
		host   string
		want   bool
	}{
		// The ordinary case: a page served by this very gateway.
		{"https://192.168.5.15:8080", "192.168.5.15:8080", true},
		{"http://localhost:8080", "localhost:8080", true},
		// A different port on the same host is a different origin.
		{"https://evil.example:8080", "192.168.5.15:8080", false},
		{"https://192.168.5.15:9999", "192.168.5.15:8080", false},
		{"https://192.168.5.16:8080", "192.168.5.15:8080", false},
		// Garbage is rejected rather than passed through.
		{"://nonsense", "192.168.5.15:8080", false},
		{"", "192.168.5.15:8080", false},
	}
	for _, tc := range cases {
		if got := sameHost(tc.origin, tc.host); got != tc.want {
			t.Errorf("sameHost(%q, %q) = %v, want %v", tc.origin, tc.host, got, tc.want)
		}
	}
}
