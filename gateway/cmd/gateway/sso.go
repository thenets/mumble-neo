package main

import (
	"errors"
	"flag"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/mumble-neo/gateway/internal/auth"
)

// ssoOptions are the single sign-on flags. They live in their own file so the
// flag block in main.go stays the gateway's own, and every one of them also
// reads MUMBLE_NEO_<NAME> from the environment like any other flag (env.go).
// The client secret in particular belongs in the environment
// (MUMBLE_NEO_OIDC_CLIENT_SECRET), not on a command line every user of the
// machine can read.
type ssoOptions struct {
	mode           *string
	issuer         *string
	clientID       *string
	clientSecret   *string
	redirectURL    *string
	scopes         *string
	usernameClaim  *string
	groupsClaim    *string
	providerName   *string
	providerLogout *bool
	sessionTTL     *time.Duration
	dataDir        *string
}

func ssoFlags(fs *flag.FlagSet) *ssoOptions {
	return &ssoOptions{
		mode: fs.String("sso-mode", "",
			"single sign-on: off, optional or required (default off, or optional when -oidc-issuer is set)"),
		issuer:       fs.String("oidc-issuer", "", "OIDC issuer URL, e.g. https://id.example.com (Pocket ID's base URL)"),
		clientID:     fs.String("oidc-client-id", "", "OIDC client ID"),
		clientSecret: fs.String("oidc-client-secret", "", "OIDC client secret; empty for a public client (prefer MUMBLE_NEO_OIDC_CLIENT_SECRET)"),
		redirectURL: fs.String("oidc-redirect-url", "",
			"this gateway's public callback URL, <public URL>/auth/callback"),
		scopes: fs.String("oidc-scopes", strings.Join(auth.DefaultScopes, ","),
			"comma separated scopes to request"),
		usernameClaim: fs.String("oidc-username-claim", auth.DefaultUsernameClaim,
			"claim that becomes the (locked) Mumble username"),
		groupsClaim: fs.String("oidc-groups-claim", auth.DefaultGroupsClaim,
			"claim holding the groups sent to Mumble as access tokens"),
		providerName: fs.String("oidc-provider-name", auth.DefaultProviderName,
			"name on the sign-in button (\"Sign in with <name>\")"),
		providerLogout: fs.Bool("oidc-provider-logout", false,
			"signing out also ends the session at the provider (RP-initiated logout)"),
		sessionTTL: fs.Duration("session-ttl", auth.DefaultSessionTTL,
			fmt.Sprintf("how long a sign-in lasts (at most %s)", auth.MaxSessionTTL)),
		dataDir: fs.String("data-dir", "",
			"directory for persistent state: the session key and per-user Mumble certificates (required with SSO; back it up)"),
	}
}

// config validates the SSO flags and turns them into the gateway's settings.
// tlsOn says whether the gateway itself serves HTTPS.
func (o *ssoOptions) config(tlsOn bool) (auth.Config, string, error) {
	modeFlag := strings.TrimSpace(*o.mode)
	issuer := strings.TrimSpace(*o.issuer)
	if modeFlag == "" && issuer != "" {
		// Configuring a provider without saying more means "offer sign-in",
		// not "require it": requiring it locks out every existing user, and
		// that should be a decision, not a side effect.
		modeFlag = string(auth.ModeOptional)
	}
	mode, err := auth.ParseMode(modeFlag)
	if err != nil {
		return auth.Config{}, "", fmt.Errorf("-sso-mode: %w", err)
	}
	if mode == auth.ModeOff {
		return auth.Config{Mode: auth.ModeOff}, strings.TrimSpace(*o.dataDir), nil
	}

	var missing []string
	if issuer == "" {
		missing = append(missing, "-oidc-issuer")
	}
	if strings.TrimSpace(*o.clientID) == "" {
		missing = append(missing, "-oidc-client-id")
	}
	if strings.TrimSpace(*o.redirectURL) == "" {
		missing = append(missing, "-oidc-redirect-url")
	}
	if strings.TrimSpace(*o.dataDir) == "" {
		missing = append(missing, "-data-dir")
	}
	if len(missing) > 0 {
		return auth.Config{}, "", fmt.Errorf("-sso-mode %s needs %s", mode, strings.Join(missing, ", "))
	}

	redirect, err := url.Parse(strings.TrimSpace(*o.redirectURL))
	if err != nil || (redirect.Scheme != "https" && redirect.Scheme != "http") || redirect.Host == "" {
		return auth.Config{}, "", fmt.Errorf("-oidc-redirect-url %q must be an absolute http(s) URL", *o.redirectURL)
	}
	if redirect.Path != "/auth/callback" {
		return auth.Config{}, "", fmt.Errorf("-oidc-redirect-url %q must end in /auth/callback, the gateway's callback route", *o.redirectURL)
	}
	if *o.sessionTTL <= 0 {
		return auth.Config{}, "", errors.New("-session-ttl must be positive")
	}

	return auth.Config{
		Mode:           mode,
		Issuer:         issuer,
		ClientID:       strings.TrimSpace(*o.clientID),
		ClientSecret:   *o.clientSecret,
		RedirectURL:    redirect.String(),
		Scopes:         splitAndTrim(*o.scopes),
		UsernameClaim:  strings.TrimSpace(*o.usernameClaim),
		GroupsClaim:    strings.TrimSpace(*o.groupsClaim),
		ProviderName:   strings.TrimSpace(*o.providerName),
		ProviderLogout: *o.providerLogout,
		SessionTTL:     *o.sessionTTL,
		// Secure cookies when the browser reaches us over HTTPS: either we
		// terminate TLS, or a reverse proxy does and the public (redirect)
		// URL says https.
		SecureCookies: tlsOn || redirect.Scheme == "https",
	}, strings.TrimSpace(*o.dataDir), nil
}

// checkOriginPolicy refuses -allow-any-origin once sign-in is on.
//
// The session cookie is SameSite=Lax, which keeps it off a websocket opened by a
// page on another *site* -- but a sibling subdomain is the same site. With the
// origin check disabled, a page on evil.example.com could open /ws on
// voice.example.com carrying a signed-in user's cookie, and join Mumble as them:
// their name, their certificate, their group tokens, and the channel's audio in
// the attacker's page. The origin check is the only thing standing between a
// cookie and that, and it does not need relaxing behind a reverse proxy that
// forwards Host, so there is no configuration in which this pairing is needed.
func checkOriginPolicy(mode auth.Mode, allowAnyOrigin bool) error {
	if mode != auth.ModeOff && allowAnyOrigin {
		return errors.New("-allow-any-origin cannot be combined with -sso-mode " + string(mode) +
			": it would let any page on a sibling subdomain act as a signed-in user. " +
			"Behind a reverse proxy, forward the Host header instead (see docs/deployment.md)")
	}
	return nil
}
