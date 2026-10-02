package mumble

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

// These tests need a real murmur: the behaviour they pin down is the server's,
// not ours. They skip rather than fail when no server is listening.
func requireServer(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	c, err := Dial(ctx, Config{
		Address:            pluginTestAddr,
		Username:           "plugin-probe-" + fmt.Sprint(time.Now().UnixNano()%100000),
		InsecureSkipVerify: true,
		DialTimeout:        2 * time.Second,
	})
	if err != nil {
		t.Skipf("no Mumble server at %s (%v)", pluginTestAddr, err)
	}
	_ = c.Close()
}

const pluginTestAddr = "127.0.0.1:64738"

// twoClients dials a receiver and a sender on the same server.
func twoClients(t *testing.T) (receiver, sender *Client) {
	t.Helper()
	tag := fmt.Sprint(time.Now().UnixNano() % 1000000)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	receiver, err := Dial(ctx, Config{
		Address: pluginTestAddr, Username: "rx-" + tag,
		InsecureSkipVerify: true, DialTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("dial receiver: %v", err)
	}
	t.Cleanup(func() { _ = receiver.Close() })

	sender, err = Dial(ctx, Config{
		Address: pluginTestAddr, Username: "tx-" + tag,
		InsecureSkipVerify: true, DialTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("dial sender: %v", err)
	}
	t.Cleanup(func() { _ = sender.Close() })

	// Both sessions must be known to each other before we address one, otherwise
	// the recipient list is empty and the message legitimately reaches nobody.
	if err := waitForSessions(t, receiver, sender.Self().Session); err != nil {
		t.Fatal(err)
	}
	if err := waitForSessions(t, sender, receiver.Self().Session); err != nil {
		t.Fatal(err)
	}
	return receiver, sender
}

func waitForSessions(t *testing.T, c *Client, want uint32) error {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := c.UserBySession(want); ok {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("session %d never appeared in the roster", want)
}

// awaitPlugin waits for a plugin message from the given sender.
func awaitPlugin(t *testing.T, c *Client, wantSender uint32, timeout time.Duration) (PluginMessage, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	for {
		select {
		case ev, ok := <-c.Events():
			if !ok {
				return PluginMessage{}, errors.New("connection closed")
			}
			if pm, isPlugin := ev.(PluginMessage); isPlugin && pm.Sender == wantSender {
				return pm, nil
			}
		case <-ctx.Done():
			return PluginMessage{}, fmt.Errorf("no plugin message from session %d within %s", wantSender, timeout)
		}
	}
}

func TestPluginMessageRoundTrip(t *testing.T) {
	requireServer(t)
	receiver, sender := twoClients(t)

	body := []byte("hello over the plugin channel")
	if err := sender.SendPluginMessage([]uint32{receiver.Self().Session}, "poc/1", body); err != nil {
		t.Fatalf("SendPluginMessage: %v", err)
	}

	got, err := awaitPlugin(t, receiver, sender.Self().Session, 8*time.Second)
	if err != nil {
		t.Fatalf("receiver: %v", err)
	}
	if got.DataID != "poc/1" {
		t.Errorf("dataID = %q, want poc/1", got.DataID)
	}
	if string(got.Data) != string(body) {
		t.Errorf("data = %q, want %q", got.Data, body)
	}
}

// The byte ceiling is Mumble's, not ours, and it has two halves worth testing
// separately:
//
//   - the client refuses to build a message the server would discard, so the
//     failure is a clear error rather than silence
//   - the server really does discard it, verified by bypassing our own guard so
//     the assertion is about murmur and not about our arithmetic
func TestClientRejectsOversizedPayload(t *testing.T) {
	requireServer(t)
	_, sender := twoClients(t)

	limit := make([]byte, MaxPluginDataLength)
	over := make([]byte, MaxPluginDataLength+1)

	if err := sender.SendPluginMessage(nil, "poc/size", limit); err != nil {
		t.Errorf("a payload of exactly %d bytes should be allowed: %v", MaxPluginDataLength, err)
	}
	err := sender.SendPluginMessage(nil, "poc/size", over)
	if !errors.Is(err, ErrPluginDataTooLarge) {
		t.Errorf("a payload of %d bytes returned %v, want ErrPluginDataTooLarge", len(over), err)
	}
}

func TestClientRejectsOversizedDataID(t *testing.T) {
	requireServer(t)
	_, sender := twoClients(t)

	ok := make([]byte, MaxPluginDataIDLength)
	tooLong := make([]byte, MaxPluginDataIDLength+1)

	if err := sender.SendPluginMessage(nil, string(ok), []byte("x")); err != nil {
		t.Errorf("a dataID of exactly %d bytes should be allowed: %v", MaxPluginDataIDLength, err)
	}
	err := sender.SendPluginMessage(nil, string(tooLong), []byte("x"))
	if !errors.Is(err, ErrPluginDataIDTooLarge) {
		t.Errorf("a dataID of %d bytes returned %v, want ErrPluginDataIDTooLarge", len(tooLong), err)
	}
}

// TestServerDropsOversizedPayload sends past our own guard on purpose, so this
// tests murmur rather than our validation.
func TestServerDropsOversizedPayload(t *testing.T) {
	requireServer(t)
	receiver, sender := twoClients(t)

	atLimit := make([]byte, MaxPluginDataLength)
	for i := range atLimit {
		atLimit[i] = byte('A' + i%26)
	}
	// Bypass SendPluginMessage's guard: this is a statement about the server.
	if err := sender.sendPluginMessageUnchecked([]uint32{receiver.Self().Session}, ptr("poc/size"), atLimit); err != nil {
		t.Fatalf("raw send at limit: %v", err)
	}
	got, err := awaitPlugin(t, receiver, sender.Self().Session, 8*time.Second)
	if err != nil {
		t.Fatalf("a payload of exactly %d bytes was not delivered: %v", MaxPluginDataLength, err)
	}
	if len(got.Data) != MaxPluginDataLength {
		t.Errorf("delivered %d bytes, sent %d", len(got.Data), MaxPluginDataLength)
	}

	overLimit := make([]byte, MaxPluginDataLength+1)
	for i := range overLimit {
		overLimit[i] = byte('a' + i%26)
	}
	if err := sender.sendPluginMessageUnchecked([]uint32{receiver.Self().Session}, ptr("poc/size"), overLimit); err != nil {
		t.Fatalf("raw send over limit: %v", err)
	}
	if short, err := awaitPlugin(t, receiver, sender.Self().Session, 2*time.Second); err == nil {
		t.Errorf("the server relayed a %d byte payload but caps at %d: got %d bytes",
			MaxPluginDataLength+1, MaxPluginDataLength, len(short.Data))
	}
}

// A message with no dataID is unusable to a client, so murmur discards it before
// it costs anyone bandwidth. Checked at both layers for the same reason.
func TestEmptyDataIDIsRejectedLocally(t *testing.T) {
	requireServer(t)
	_, sender := twoClients(t)

	err := sender.SendPluginMessage(nil, "", []byte("no discriminator"))
	if !errors.Is(err, ErrNoPluginDataID) {
		t.Errorf("an empty dataID returned %v, want ErrNoPluginDataID", err)
	}
}

func TestServerDropsAbsentDataID(t *testing.T) {
	requireServer(t)
	receiver, sender := twoClients(t)

	// A nil dataID omits the field entirely, which is not the same as setting it
	// to the empty string: Mumble.proto is proto2, so presence is tracked, and
	// murmur drops the message only when has_dataid() is false. An empty-but-present
	// dataID is relayed. Getting that wrong makes this test pass for the wrong
	// reason, so both shapes are checked.
	if err := sender.sendPluginMessageUnchecked([]uint32{receiver.Self().Session}, nil, []byte("no discriminator")); err != nil {
		t.Fatalf("raw send with the field absent: %v", err)
	}
	if _, err := awaitPlugin(t, receiver, sender.Self().Session, 2*time.Second); err == nil {
		t.Error("the server relayed a message with the dataID field absent")
	}
}

// TestServerRelaysEmptyButPresentDataID is the presence-semantics counterpart: an
// empty dataID is still "set" in proto2, so murmur forwards it. Worth pinning
// because the natural assumption is the opposite.
func TestServerRelaysEmptyButPresentDataID(t *testing.T) {
	requireServer(t)
	receiver, sender := twoClients(t)

	if err := sender.sendPluginMessageUnchecked([]uint32{receiver.Self().Session}, ptr(""), []byte("present but empty")); err != nil {
		t.Fatalf("raw send: %v", err)
	}
	if _, err := awaitPlugin(t, receiver, sender.Self().Session, 3*time.Second); err != nil {
		t.Errorf("a present-but-empty dataID should be relayed, got: %v", err)
	}
}

// The server writes senderSession itself and ignores whatever the client put
// there. If it did not, any client could impersonate any other in a plugin
// conversation.
func TestPluginSenderSessionIsServerAuthoritative(t *testing.T) {
	requireServer(t)
	receiver, sender := twoClients(t)

	spoofed := receiver.Self().Session
	if err := sender.SendPluginMessageAs(spoofed, []uint32{receiver.Self().Session}, "poc/spoof", []byte("spoofed")); err != nil {
		t.Fatalf("SendPluginMessageAs: %v", err)
	}

	_, err := awaitPlugin(t, receiver, spoofed, 3*time.Second)
	if err == nil {
		t.Fatalf("the receiver accepted a message claiming to be from session %d (its own)", spoofed)
	}

	// The real sender must still work.
	if err := sender.SendPluginMessage([]uint32{receiver.Self().Session}, "poc/real", []byte("genuine")); err != nil {
		t.Fatalf("genuine send: %v", err)
	}
	if _, err := awaitPlugin(t, receiver, sender.Self().Session, 8*time.Second); err != nil {
		t.Fatalf("the real sender stopped working: %v", err)
	}
}

// murmur forwards only to explicitly named sessions; there is no broadcast form.
// This is the trap most likely to waste an afternoon, so it is pinned.
func TestEmptyRecipientListReachesNobody(t *testing.T) {
	requireServer(t)
	receiver, sender := twoClients(t)

	if err := sender.SendPluginMessage(nil, "poc/nobody", []byte("into the void")); err != nil {
		t.Fatalf("send with no recipients: %v", err)
	}
	if _, err := awaitPlugin(t, receiver, sender.Self().Session, 2*time.Second); err == nil {
		t.Fatal("a message with no recipients was delivered; the protocol has no broadcast form")
	}
}

// Sending to a session that no longer exists must not wedge the sender.
func TestSendToUnknownSessionDoesNotBlock(t *testing.T) {
	requireServer(t)
	_, sender := twoClients(t)

	done := make(chan error, 1)
	go func() {
		done <- sender.SendPluginMessage([]uint32{999999}, "poc/ghost", []byte("nobody home"))
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("sending to an unknown session returned %v, want no error", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("sending to an unknown session blocked")
	}
}
