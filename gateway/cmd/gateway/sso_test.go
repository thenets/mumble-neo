package main

import (
	"flag"
	"io"
	"strings"
	"testing"

	"github.com/mumble-neo/gateway/internal/auth"
)

func parseSSO(t *testing.T, args []string, env map[string]string) (*ssoOptions, error) {
	t.Helper()
	fs := flag.NewFlagSet("test", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	o := ssoFlags(fs)
	unknown, err := parseFlags(fs, args, lookupFrom(env), environFrom(env))
	if err != nil {
		return nil, err
	}
	if len(unknown) > 0 {
		t.Fatalf("SSO environment variables not recognised: %v", unknown)
	}
	return o, nil
}

var fullSSO = []string{
	"-oidc-issuer", "https://id.example.com",
	"-oidc-client-id", "mumble",
	"-oidc-redirect-url", "https://voice.example.com/auth/callback",
	"-data-dir", "/data",
}

func TestSSOModeDefaults(t *testing.T) {
	o, err := parseSSO(t, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg, _, err := o.config(false)
	if err != nil || cfg.Mode != auth.ModeOff {
		t.Fatalf("no flags: mode %q, err %v; want off", cfg.Mode, err)
	}

	// An issuer without -sso-mode means optional, never required.
	o, _ = parseSSO(t, fullSSO, nil)
	cfg, dir, err := o.config(false)
	if err != nil || cfg.Mode != auth.ModeOptional || dir != "/data" {
		t.Fatalf("issuer only: mode %q dir %q err %v; want optional, /data", cfg.Mode, dir, err)
	}
	// The redirect URL is https, so cookies are Secure even without TLS here
	// (a TLS-terminating proxy).
	if !cfg.SecureCookies {
		t.Error("https redirect URL did not make cookies Secure")
	}

	// An explicit off wins over a configured issuer.
	o, _ = parseSSO(t, append([]string{"-sso-mode", "off"}, fullSSO...), nil)
	if cfg, _, _ := o.config(false); cfg.Mode != auth.ModeOff {
		t.Fatalf("-sso-mode off with an issuer: mode %q", cfg.Mode)
	}
}

func TestSSOValidation(t *testing.T) {
	cases := map[string]struct {
		args []string
		want string
	}{
		"required without anything": {[]string{"-sso-mode", "required"},
			"-oidc-issuer, -oidc-client-id, -oidc-redirect-url, -data-dir"},
		"optional without data dir": {[]string{"-sso-mode", "optional",
			"-oidc-issuer", "https://id", "-oidc-client-id", "c", "-oidc-redirect-url", "https://v/auth/callback"},
			"-data-dir"},
		"bad mode":            {[]string{"-sso-mode", "sometimes"}, "unknown SSO mode"},
		"relative redirect":   {append(append([]string{}, fullSSO[:4]...), "-oidc-redirect-url", "/auth/callback", "-data-dir", "/d"), "absolute"},
		"wrong callback path": {append(append([]string{}, fullSSO[:4]...), "-oidc-redirect-url", "https://v/callback", "-data-dir", "/d"), "/auth/callback"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			o, err := parseSSO(t, tc.args, nil)
			if err == nil {
				_, _, err = o.config(false)
			}
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want it to mention %q", err, tc.want)
			}
		})
	}
}

// The client secret is the one SSO setting that must not be on a command line,
// so the environment form is pinned.
func TestSSOFromEnvironment(t *testing.T) {
	env := map[string]string{
		"MUMBLE_NEO_OIDC_ISSUER":        "https://id.example.com",
		"MUMBLE_NEO_OIDC_CLIENT_ID":     "mumble",
		"MUMBLE_NEO_OIDC_CLIENT_SECRET": "s3cret",
		"MUMBLE_NEO_OIDC_REDIRECT_URL":  "http://127.0.0.1:8080/auth/callback",
		"MUMBLE_NEO_DATA_DIR":           "/data",
		"MUMBLE_NEO_SSO_MODE":           "required",
		"MUMBLE_NEO_OIDC_SCOPES":        "openid,profile,groups",
		"MUMBLE_NEO_SESSION_TTL":        "2h",
	}
	o, err := parseSSO(t, nil, env)
	if err != nil {
		t.Fatal(err)
	}
	cfg, dir, err := o.config(false)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ClientSecret != "s3cret" || cfg.Mode != auth.ModeRequired || dir != "/data" ||
		len(cfg.Scopes) != 3 || cfg.SessionTTL.Hours() != 2 {
		t.Fatalf("environment not applied: %+v dir %q", cfg, dir)
	}
	if cfg.SecureCookies {
		t.Error("plain-http redirect without TLS marked cookies Secure; the browser would drop them")
	}
	if cfg, _, _ := o.config(true); !cfg.SecureCookies {
		t.Error("TLS on did not mark cookies Secure")
	}
}

func TestAllowAnyOriginIsRefusedWithSSO(t *testing.T) {
	if err := checkOriginPolicy(auth.ModeOff, true); err != nil {
		t.Errorf("mode off with -allow-any-origin must still start: %v", err)
	}
	for _, mode := range []auth.Mode{auth.ModeOptional, auth.ModeRequired} {
		if err := checkOriginPolicy(mode, true); err == nil {
			t.Errorf("mode %s with -allow-any-origin must refuse to start", mode)
		}
		if err := checkOriginPolicy(mode, false); err != nil {
			t.Errorf("mode %s without -allow-any-origin must start: %v", mode, err)
		}
	}
}
