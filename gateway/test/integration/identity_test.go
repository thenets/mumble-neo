package integration

// These tests pin down what SSO relies on murmur for: that a per-user client
// certificate is a stable identity, and that access tokens derived from identity
// provider groups are honoured by channel ACLs.
//
// They use internal/mumble directly rather than going through the gateway,
// because the property under test is murmur's behaviour towards a certificate
// and a token, and the gateway only has to pass both through. If murmur did not
// behave this way, no wiring could make SSO identities stick.

import (
	"context"
	"crypto/sha1"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/certstore"
	"github.com/mumble-neo/gateway/internal/mumble"
	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
	"github.com/mumble-neo/gateway/internal/murmurtest"
)

const testIssuer = "https://id.example.test"

// identityClient is a Mumble session with its events drained into a log, so a
// test can wait on server state without the event buffer filling up and the
// client dropping the connection.
type identityClient struct {
	*mumble.Client
	name string

	mu      sync.Mutex
	denials []mumble.PermissionDenied
}

type dialOpts struct {
	cert     *tls.Certificate
	tokens   []string
	password string
}

// dialIdentity connects one client and returns murmur's verdict as an error, so
// a test can assert on a rejection.
func dialIdentity(t *testing.T, srv *murmurtest.Server, name string, o dialOpts) (*identityClient, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	client, err := mumble.Dial(ctx, mumble.Config{
		Address:            srv.Addr,
		Username:           name,
		Password:           o.password,
		Tokens:             o.tokens,
		ClientCertificate:  o.cert,
		InsecureSkipVerify: true,
		// Voice is irrelevant to identity, and leaving it off keeps each
		// connection cheap.
		DisableUDP:  true,
		DialTimeout: 5 * time.Second,
		Log:         quietLogger(t),
	})
	if err != nil {
		return nil, err
	}
	c := &identityClient{Client: client, name: name}
	go func() {
		for ev := range client.Events() {
			if d, ok := ev.(mumble.PermissionDenied); ok {
				c.mu.Lock()
				c.denials = append(c.denials, d)
				c.mu.Unlock()
			}
		}
	}()
	t.Cleanup(func() { _ = client.Close() })
	return c, nil
}

func mustDialIdentity(t *testing.T, srv *murmurtest.Server, name string, o dialOpts) *identityClient {
	t.Helper()
	c, err := dialIdentity(t, srv, name, o)
	if err != nil {
		t.Fatalf("%s: dial: %v", name, err)
	}
	return c
}

func (c *identityClient) Denials() []mumble.PermissionDenied {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]mumble.PermissionDenied(nil), c.denials...)
}

// awaitRegistered waits for murmur to confirm a registration.
func (c *identityClient) awaitRegistered(t *testing.T) mumble.User {
	t.Helper()
	deadline := time.Now().Add(settle)
	for time.Now().Before(deadline) {
		if u := c.Self(); u.Registered {
			return u
		}
		if d := c.Denials(); len(d) > 0 {
			t.Fatalf("%s: registration refused: %+v", c.name, d)
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("%s: murmur never confirmed the registration", c.name)
	return mumble.User{}
}

func certHash(c tls.Certificate) string {
	sum := sha1.Sum(c.Certificate[0])
	return hex.EncodeToString(sum[:])
}

// rejectType extracts murmur's reject reason from a Dial error.
func rejectType(err error) (mumble.RejectType, bool) {
	var r *mumble.RejectedError
	if errors.As(err, &r) {
		return r.Type, true
	}
	return 0, false
}

// TestACertificateKeepsItsRegistration covers the identity half of SSO: a user's
// stored certificate is, to murmur, that user, across reconnects and gateway
// restarts, and nobody else can take the registered name.
func TestACertificateKeepsItsRegistration(t *testing.T) {
	srv := murmurtest.Start(t)
	dir := t.TempDir()

	store, err := certstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := store.Get(testIssuer, "subject-alice", "alice")
	if err != nil {
		t.Fatal(err)
	}

	// An observer that never leaves, so the test can watch sessions come and go
	// from outside them.
	observer := mustDialIdentity(t, srv, "observer", dialOpts{})

	// First connection: murmur sees the certificate's hash, and the user
	// self-registers, which the stock root ACL allows anyone with a
	// certificate to do.
	first := mustDialIdentity(t, srv, "alice", dialOpts{cert: &cert})
	waitFor(t, "murmur to report alice's certificate hash", settle, func() bool {
		u, ok := observer.UserByName("alice")
		return ok && u.CertHash != ""
	})
	if u, _ := observer.UserByName("alice"); u.CertHash != certHash(cert) {
		t.Fatalf("murmur hashed alice's certificate as %s; the stored certificate hashes to %s", u.CertHash, certHash(cert))
	}
	if err := first.RegisterUser(ctxFor(t, 5*time.Second), first.Self().Session); err != nil {
		t.Fatal(err)
	}
	registered := first.awaitRegistered(t)
	if registered.UserID == 0 {
		t.Fatalf("alice registered as user id 0, which is SuperUser's")
	}
	t.Logf("alice registered as user id %d, certificate %s", registered.UserID, registered.CertHash)
	_ = first.Close()
	waitFor(t, "alice's first session to leave", settle, func() bool {
		_, ok := observer.UserByName("alice")
		return !ok
	})

	// Reconnect with the same certificate, read back through a fresh store as a
	// restarted gateway would. Murmur must recognise it as the same user.
	reopened, err := certstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	again, err := reopened.Get(testIssuer, "subject-alice", "alice")
	if err != nil {
		t.Fatal(err)
	}
	second := mustDialIdentity(t, srv, "alice", dialOpts{cert: &again})
	waitFor(t, "alice's second session to be reported as registered", settle, func() bool {
		return second.Self().Registered
	})
	if got := second.Self().UserID; got != registered.UserID {
		t.Fatalf("the same certificate came back as user id %d, was %d", got, registered.UserID)
	}
	t.Logf("the same certificate reconnected as the same registered user (id %d)", registered.UserID)

	// A second session with the same certificate while the first is still
	// connected: murmur treats this as the user reconnecting and drops the old
	// session in favour of the new one, rather than refusing the newcomer. That
	// is what lets a browser reload or a second tab take over cleanly, and it
	// means the gateway must not open two sessions for one user expecting both
	// to survive.
	third, err := dialIdentity(t, srv, "alice", dialOpts{cert: &again})
	if err != nil {
		t.Fatalf("a second session with the same certificate was refused: %v", err)
	}
	select {
	case <-second.Done():
		t.Log("murmur dropped the older session when the same certificate connected again")
	case <-time.After(settle):
		t.Fatalf("both sessions with one certificate stayed connected; roster: %v", observer.Users())
	}
	if got := third.Self(); !got.Registered || got.UserID != registered.UserID {
		t.Fatalf("the replacing session is %+v, want registered user %d", got, registered.UserID)
	}
	_ = third.Close()
	waitFor(t, "alice to leave", settle, func() bool {
		_, ok := observer.UserByName("alice")
		return !ok
	})

	// A different certificate claiming the registered name is refused, with
	// the reject type murmur uses for a wrong password: for a registered user,
	// the certificate is the password.
	impostor, err := store.Get(testIssuer, "subject-mallory", "alice")
	if err != nil {
		t.Fatal(err)
	}
	_, err = dialIdentity(t, srv, "alice", dialOpts{cert: &impostor})
	if typ, ok := rejectType(err); !ok || typ != mumble.RejectWrongUserPW {
		t.Fatalf("a different certificate claiming alice's name: err = %v, want a WrongUserPW reject", err)
	}
	t.Logf("a different certificate with the registered name was rejected: %v", err)

	// And so is a guest with no certificate at all.
	_, err = dialIdentity(t, srv, "alice", dialOpts{})
	if typ, ok := rejectType(err); !ok || typ != mumble.RejectWrongUserPW {
		t.Fatalf("a guest with no certificate claiming alice's name: err = %v, want a WrongUserPW reject", err)
	}

	// The registration follows the certificate, not the name: alice's
	// certificate under another name is still alice. Murmur logs her in under
	// her registered name, which is why the gateway locks a signed-in user's
	// name to the identity provider's rather than letting it drift.
	renamed, err := dialIdentity(t, srv, "alice-renamed", dialOpts{cert: &again})
	if err != nil {
		t.Fatalf("alice's certificate under another name was refused: %v", err)
	}
	waitFor(t, "the renamed session to be reported as registered", settle, func() bool {
		return renamed.Self().Registered
	})
	if got := renamed.Self(); got.UserID != registered.UserID {
		t.Fatalf("alice's certificate under another name is user %d, want %d", got.UserID, registered.UserID)
	} else {
		t.Logf("alice's certificate connecting as %q is registered user %d, presented as %q", "alice-renamed", got.UserID, got.Name)
	}
}

// TestRegistrationNeedsACertificate pins down why the gateway must present a
// certificate at all: without one, murmur has nothing to bind a registration to
// and refuses it.
func TestRegistrationNeedsACertificate(t *testing.T) {
	srv := murmurtest.Start(t)
	guest := mustDialIdentity(t, srv, "certless", dialOpts{})
	if err := guest.RegisterUser(ctxFor(t, 5*time.Second), guest.Self().Session); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "murmur to refuse registering a session with no certificate", settle, func() bool {
		return len(guest.Denials()) > 0
	})
	if guest.Self().Registered {
		t.Fatal("a session with no certificate was registered")
	}
	if d := guest.Denials()[0]; d.Kind != mumble.DenyType(MumbleProto.PermissionDenied_MissingCertificate) {
		t.Errorf("the refusal was %s, want MissingCertificate", d.Kind)
	}
	t.Logf("registration without a certificate was refused: %+v", guest.Denials())
}

// TestAGuestWithACertificateIsAnOrdinaryGuest covers the default for a signed-in
// user nobody registered: presenting a certificate changes nothing about what
// they can do, and two such guests do not interfere with each other.
func TestAGuestWithACertificateIsAnOrdinaryGuest(t *testing.T) {
	srv := murmurtest.Start(t)
	store, err := certstore.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cert, err := store.Get(testIssuer, "subject-bob", "bob")
	if err != nil {
		t.Fatal(err)
	}

	room := adminChannels(srv)(t, "lobby", 0)

	observer := mustDialIdentity(t, srv, "observer", dialOpts{})
	bob := mustDialIdentity(t, srv, "bob", dialOpts{cert: &cert})
	plain := mustDialIdentity(t, srv, "plain", dialOpts{})

	waitFor(t, "bob to appear with his certificate hash", settle, func() bool {
		u, ok := observer.UserByName("bob")
		return ok && u.CertHash == certHash(cert)
	})
	if u, _ := observer.UserByName("bob"); u.Registered {
		t.Fatalf("bob is reported registered (id %d) without having registered", u.UserID)
	}
	if u, _ := observer.UserByName("plain"); u.Registered || u.CertHash != "" {
		t.Fatalf("the certless guest is %+v; want unregistered with no hash", u)
	}

	// Both can do what any guest can.
	for _, c := range []*identityClient{bob, plain} {
		if err := c.JoinChannel(ctxFor(t, 5*time.Second), room); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, "both guests to be in the lobby", settle, func() bool {
		b, okB := observer.UserByName("bob")
		p, okP := observer.UserByName("plain")
		return okB && okP && b.ChannelID == room && p.ChannelID == room
	})
	if d := append(bob.Denials(), plain.Denials()...); len(d) > 0 {
		t.Fatalf("guests were refused: %+v", d)
	}
}

// TestTokensAdmitToAGroupChannel covers the group half of SSO: identity
// provider groups are sent as access tokens, and a channel whose ACL admits only
// "#mods" admits exactly the sessions that presented the token "mods".
func TestTokensAdmitToAGroupChannel(t *testing.T) {
	srv := murmurtest.Start(t)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	admin, err := mumble.Dial(ctx, mumble.Config{
		Address:            srv.Addr,
		Username:           "SuperUser",
		Password:           srv.SuperUser(t),
		InsecureSkipVerify: true,
		DisableUDP:         true,
		DialTimeout:        5 * time.Second,
		Log:                quietLogger(t),
	})
	if err != nil {
		t.Fatalf("dial as SuperUser: %v", err)
	}
	t.Cleanup(func() { _ = admin.Close() })
	go func() {
		for range admin.Events() {
		}
	}()

	room, err := admin.CreateChannel(ctx, "mods-only", 0)
	if err != nil {
		t.Fatal(err)
	}
	// Inherit the root's rules, then deny Enter to everyone and grant it back
	// to "#mods". Later entries win, which is the order Mumble's ACL editor
	// shows them in.
	if err := admin.SetACL(ctx, room, true, []mumble.ACLEntry{
		{Group: "all", ApplyHere: true, ApplySubs: true, Deny: mumble.PermEnter},
		{Group: "#mods", ApplyHere: true, ApplySubs: true, Grant: mumble.PermEnter},
	}); err != nil {
		t.Fatal(err)
	}

	// Murmur does not acknowledge an ACL write, so before trusting a refusal
	// below, the first probe is the negative one: if the ACL had not taken, the
	// token-less client would get in and the test fails there, saying so,
	// rather than passing on a refusal that had some other cause. (Murmur
	// handles one connection's messages in order and the write is sent before
	// any of these clients dials, so it takes effect first.)
	without := mustDialIdentity(t, srv, "no-token", dialOpts{})
	with := mustDialIdentity(t, srv, "has-token", dialOpts{tokens: []string{"mods"}})
	// Murmur compares tokens without regard to case. Pinned, because the
	// gateway passes identity-provider group names through as given, and an
	// operator writing "#mods" for a group called "Mods" relies on it.
	upper := mustDialIdentity(t, srv, "upper-token", dialOpts{tokens: []string{"MODS"}})
	other := mustDialIdentity(t, srv, "other-token", dialOpts{tokens: []string{"users", "mods-adjacent"}})

	tryEnter := func(c *identityClient) bool {
		if err := c.JoinChannel(ctxFor(t, 5*time.Second), room); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(quiet)
		for time.Now().Before(deadline) {
			if u, ok := admin.UserByName(c.name); ok && u.ChannelID == room {
				return true
			}
			time.Sleep(25 * time.Millisecond)
		}
		return false
	}

	if tryEnter(without) {
		t.Fatalf("a client with no token entered a channel only #mods may enter; the ACL did not take")
	}
	if len(without.Denials()) == 0 {
		t.Errorf("the refused client was not told why")
	} else {
		t.Logf("without the token: refused (%+v)", without.Denials()[0])
	}

	if !tryEnter(with) {
		t.Fatalf("a client presenting the token \"mods\" could not enter; denials: %+v", with.Denials())
	}
	t.Log("with the token \"mods\": admitted")

	if !tryEnter(upper) {
		t.Fatalf("the token \"MODS\" was refused by #mods; murmur 1.5 compares tokens case-insensitively, and the gateway relies on that")
	}
	t.Log("token comparison is case-insensitive: \"MODS\" was admitted by #mods")

	if tryEnter(other) {
		t.Fatalf("tokens that merely resemble \"mods\" were admitted")
	}
	t.Logf("other tokens: refused (%d denials)", len(other.Denials()))
}
