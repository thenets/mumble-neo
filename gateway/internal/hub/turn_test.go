package hub

import (
	"testing"
	"time"
)

// Vector computed outside Go:
//
//	printf '%s' "1700003600:s7" | openssl dgst -sha1 -hmac "not-a-real-secret" -binary | base64
func TestTurnCredentialsMatchCoturnRESTScheme(t *testing.T) {
	user, cred := turnCredentials("not-a-real-secret", "s7", time.Hour, time.Unix(1700000000, 0))
	if user != "1700003600:s7" {
		t.Errorf("username = %q, want expiry:user", user)
	}
	if cred != "0DS/qZQrvQxEolIKGTz1w5c9nZg=" {
		t.Errorf("credential = %q, want the openssl vector", cred)
	}
}

func TestBrowserICEServers(t *testing.T) {
	now := time.Unix(1700000000, 0)

	off := New(Config{TURNURLs: []string{"turn:relay.example:3478?transport=tcp"}})
	if got := off.browserICEServers("s1", now); got != nil {
		t.Errorf("no secret configured, got %+v; want none rather than a credential that cannot work", got)
	}

	on := New(Config{
		TURNURLs:   []string{"turn:relay.example:3478?transport=tcp", "turn:relay.example:3478"},
		TURNSecret: "not-a-real-secret",
	})
	got := on.browserICEServers("s1", now)
	if len(got) != 1 || len(got[0].URLs) != 2 {
		t.Fatalf("got %+v, want one server carrying both URLs", got)
	}
	if got[0].Username != "1700086400:s1" {
		t.Errorf("username = %q, want a 24h default expiry", got[0].Username)
	}
	if got[0].Credential == "" {
		t.Error("credential is empty")
	}
}
