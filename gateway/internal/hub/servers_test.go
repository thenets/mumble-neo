package hub

import "testing"

func TestNormaliseAddress(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		// The common case: people type a hostname.
		{"hostname only", "mumble.example.com", "mumble.example.com:64738"},
		{"host and port", "mumble.example.com:6474", "mumble.example.com:6474"},
		{"ipv4", "192.168.1.10", "192.168.1.10:64738"},
		{"ipv4 with port", "10.0.0.5:1234", "10.0.0.5:1234"},
		{"localhost", "localhost", "localhost:64738"},
		// Pasted out of habit.
		{"mumble scheme", "mumble://example.org", "example.org:64738"},
		{"https scheme", "https://example.org", "example.org:64738"},
		{"double slash", "//example.org", "example.org:64738"},
		// IPv6 literals need brackets once a port is involved, and JoinHostPort
		// adds them.
		{"ipv6 loopback", "::1", "[::1]:64738"},
		{"ipv6 bracketed", "[::1]:64738", "[::1]:64738"},
		{"ipv6 bracketed other port", "[fe80::1]:9000", "[fe80::1]:9000"},
		{"ipv6 bracketed no port", "[fe80::1]", "[fe80::1]:64738"},
		// Surrounding whitespace is a paste artefact, not an error, so it is
		// trimmed rather than rejected.
		{"padded", "  example.org  ", "example.org:64738"},
		{"trailing newline", "example.org\n", "example.org:64738"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := NormaliseAddress(tc.in)
			if err != nil {
				t.Fatalf("NormaliseAddress(%q): %v", tc.in, err)
			}
			if got != tc.want {
				t.Errorf("NormaliseAddress(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestNormaliseAddressRejects(t *testing.T) {
	bad := []string{
		"",
		"   ",
		"example.org:99999", // port out of range
		"example.org:http",  // non-numeric port
		"example.org:-1",    // negative port
		"example.org/path",  // path is not part of an address
		"example.org:64738/x",
		":64738",        // no host
		"exa mple.org",  // whitespace inside
		"exam\nple.org", // newline inside
	}
	for _, in := range bad {
		if got, err := NormaliseAddress(in); err == nil {
			t.Errorf("NormaliseAddress(%q) = %q, want an error", in, got)
		}
	}
}

func TestResolvePrefersConfiguredServerByID(t *testing.T) {
	h := New(Config{
		Servers: []Server{
			{ID: "local", Name: "Local dev", Address: "127.0.0.1:64738", Password: "secret"},
			{ID: "public", Name: "Public", Address: "mumble.example.com:64738"},
		},
		AllowAnyServer: true,
	})

	// A matching ID must use the stored password, so a page cannot substitute
	// its own credential for a known server.
	got, err := h.Resolve(Choice{ID: "local", Password: "attacker-chosen"})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if got.Address != "127.0.0.1:64738" {
		t.Errorf("address = %q, want the configured one", got.Address)
	}
	if got.Password != "secret" {
		t.Errorf("password = %q, want the stored one to win", got.Password)
	}

	// Matching by name works too, since that is what a link from the UI carries.
	byName, err := h.Resolve(Choice{ID: "Public"})
	if err != nil {
		t.Fatalf("Resolve by name: %v", err)
	}
	if byName.Address != "mumble.example.com:64738" {
		t.Errorf("address = %q, want the public server", byName.Address)
	}
}

func TestResolveUsesBrowserPasswordWhenNoneIsStored(t *testing.T) {
	// A public gateway in front of a password-protected server: the gateway
	// does not hold the password, so each person supplies it. Holding it would
	// let anyone who can load the page in.
	h := New(Config{
		Servers:        []Server{{ID: "voice", Address: "127.0.0.1:64738"}},
		AllowAnyServer: false,
	})

	byID, err := h.Resolve(Choice{ID: "voice", Password: "typed-by-user"})
	if err != nil {
		t.Fatalf("Resolve by id: %v", err)
	}
	if byID.Password != "typed-by-user" {
		t.Errorf("password = %q, want the browser's", byID.Password)
	}

	byDefault, err := h.Resolve(Choice{Password: "typed-by-user"})
	if err != nil {
		t.Fatalf("Resolve default: %v", err)
	}
	if byDefault.Password != "typed-by-user" {
		t.Errorf("default server password = %q, want the browser's", byDefault.Password)
	}

	// The configured entry itself must not be mutated by a browser's choice.
	if h.cfg.Servers[0].Password != "" {
		t.Errorf("configured server now stores %q", h.cfg.Servers[0].Password)
	}
}

func TestResolveAllowsArbitraryAddressWhenEnabled(t *testing.T) {
	h := New(Config{
		Servers:        []Server{{ID: "local", Address: "127.0.0.1:64738"}},
		AllowAnyServer: true,
	})

	got, err := h.Resolve(Choice{Address: "somewhere.example", Password: "hunter2"})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if got.Address != "somewhere.example:64738" {
		t.Errorf("address = %q, want the port to be filled in", got.Address)
	}
	if got.Password != "hunter2" {
		t.Errorf("password = %q, want the user's", got.Password)
	}
}

func TestResolveRefusesArbitraryAddressWhenDisabled(t *testing.T) {
	h := New(Config{
		Servers:        []Server{{ID: "local", Address: "127.0.0.1:64738"}},
		AllowAnyServer: false,
	})

	if _, err := h.Resolve(Choice{Address: "elsewhere.example"}); err == nil {
		t.Fatal("expected an error when arbitrary servers are disabled")
	}
}

func TestResolveDefaultsToFirstServer(t *testing.T) {
	h := New(Config{Servers: []Server{
		{ID: "first", Address: "a.example:64738"},
		{ID: "second", Address: "b.example:64738"},
	}})

	got, err := h.Resolve(Choice{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if got.ID != "first" {
		t.Errorf("id = %q, want the first configured server", got.ID)
	}
}

func TestResolveFallsBackWhenIDIsStale(t *testing.T) {
	// A bookmark pointing at a server that has since been removed from the
	// gateway's config should land somewhere usable rather than dead-ending.
	h := New(Config{Servers: []Server{{ID: "current", Address: "a.example:64738"}}})

	got, err := h.Resolve(Choice{ID: "removed-long-ago"})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if got.ID != "current" {
		t.Errorf("id = %q, want the fallback", got.ID)
	}
}

func TestResolveWithNoServersConfigured(t *testing.T) {
	h := New(Config{})
	if _, err := h.Resolve(Choice{}); err == nil {
		t.Fatal("expected an error when nothing is configured")
	}
}

func TestPublicServersHidePasswords(t *testing.T) {
	h := New(Config{Servers: []Server{
		{ID: "a", Name: "A", Address: "a.example:64738", Password: "do-not-leak"},
	}})

	for _, s := range h.PublicServers() {
		if s.Password != "" {
			t.Errorf("server %q leaked its password to the browser", s.ID)
		}
	}
}

func TestLegacyConfigBecomesSingleServer(t *testing.T) {
	// Backwards compatibility: the original single-server flags must keep
	// working, so nothing that used them silently loses its only server.
	h := New(Config{MumbleAddr: "10.0.0.9:64738", ServerPassword: "pw"})

	if len(h.cfg.Servers) != 1 {
		t.Fatalf("got %d servers, want the legacy address promoted to one", len(h.cfg.Servers))
	}
	if h.cfg.Servers[0].Address != "10.0.0.9:64738" {
		t.Errorf("address = %q", h.cfg.Servers[0].Address)
	}
	if h.cfg.Servers[0].Password != "pw" {
		t.Errorf("password = %q, want it carried over", h.cfg.Servers[0].Password)
	}

	got, err := h.Resolve(Choice{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if got.Address != "10.0.0.9:64738" {
		t.Errorf("resolved to %q, want the legacy address", got.Address)
	}
}
