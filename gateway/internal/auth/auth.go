// Package auth signs browsers in through an OpenID Connect provider (Pocket ID
// is the one we target) and remembers who they are in a session cookie.
//
// The gateway is the OIDC relying party, not the browser. The browser never
// sees a token: it is sent to the provider by /auth/login, comes back to
// /auth/callback with an authorization code, and the gateway exchanges that
// code server to server, verifies the ID token, and hands the browser one
// encrypted, authenticated cookie. Everything downstream (the hub deciding a
// Mumble username, which certificate to present, which access tokens to send)
// asks Identify, which trusts that cookie and nothing else: no header, no query
// parameter, nothing the websocket greeting says.
//
// Why a cookie rather than a bearer token the frontend stores: /ws is opened by
// the browser's WebSocket constructor, which cannot set headers, so a cookie is
// the only credential that reaches the upgrade request without inventing a
// ticket protocol. HttpOnly keeps it out of reach of any script on the page.
//
// The flow is the authorization code flow with PKCE (S256) always, plus state
// and nonce. PKCE is used even with a confidential client: it costs nothing and
// it is what protects a public client (no secret) at all, so having one code
// path means the public-client configuration is not the untested one.
//
// With Mode off the package is inert. New contacts nobody, Identify answers
// "nobody", and /api/me says so, so a frontend can ask unconditionally.
package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

// Mode is how the gateway treats sign-in.
type Mode string

const (
	// ModeOff disables SSO. The gateway behaves exactly as it did before this
	// package existed.
	ModeOff Mode = "off"
	// ModeOptional lets guests in and gives signed-in users their identity.
	ModeOptional Mode = "optional"
	// ModeRequired refuses anyone who has not signed in.
	ModeRequired Mode = "required"
)

// ParseMode parses a -sso-mode value. It is case-insensitive and treats the
// empty string as off, so an unset environment variable means "no SSO".
func ParseMode(s string) (Mode, error) {
	switch m := Mode(strings.ToLower(strings.TrimSpace(s))); m {
	case "":
		return ModeOff, nil
	case ModeOff, ModeOptional, ModeRequired:
		return m, nil
	default:
		return "", fmt.Errorf("auth: unknown SSO mode %q (want off, optional or required)", s)
	}
}

// Identity is a signed-in user, as recorded in the session cookie.
type Identity struct {
	Issuer      string    `json:"iss"`
	Subject     string    `json:"sub"`
	Username    string    `json:"username"` // from UsernameClaim; fallback: email local part, then sub
	DisplayName string    `json:"name,omitempty"`
	Email       string    `json:"email,omitempty"`
	Groups      []string  `json:"groups,omitempty"`
	Expires     time.Time `json:"exp"`
}

// Defaults and limits. They are exported so the gateway's flag help can quote
// them rather than repeat them.
const (
	DefaultUsernameClaim = "preferred_username"
	DefaultGroupsClaim   = "groups"
	DefaultProviderName  = "SSO"
	DefaultSessionTTL    = 24 * time.Hour

	// MaxSessionTTL caps SessionTTL. The session is not tied to the provider
	// after login: we keep no refresh token and never re-ask the provider, so
	// a user disabled in Pocket ID, or removed from a group, keeps the access
	// the cookie describes until it expires. A week bounds how long that can
	// last while still not making people sign in every morning. Anyone who
	// wants tighter revocation sets a shorter TTL; nobody gets a longer one.
	MaxSessionTTL = 7 * 24 * time.Hour

	// MinSessionKeyLen is the shortest acceptable SessionKey.
	MinSessionKeyLen = 32

	// SessionCookie and loginCookie are the cookie names (see the contract).
	SessionCookie = "mn_session"
	loginCookie   = "mn_oidc"

	// loginTTL bounds the round trip through the provider. Long enough for a
	// password manager and a passkey prompt, short enough that a stale
	// mn_oidc cookie does not linger.
	loginTTL = 10 * time.Minute
)

// DefaultScopes is what we ask for when Config.Scopes is empty. Pocket ID only
// puts groups in tokens when the "groups" scope is requested.
var DefaultScopes = []string{oidc.ScopeOpenID, "profile", "email", "groups"}

// Config configures an Authenticator. Only Mode matters when it is ModeOff.
type Config struct {
	Mode         Mode
	Issuer       string // OIDC discovery URL base, e.g. https://id.example.com
	ClientID     string
	ClientSecret string // may be empty for a public client; PKCE is ALWAYS used
	RedirectURL  string // e.g. https://voice.example.com/auth/callback
	Scopes       []string
	// UsernameClaim names the claim that becomes the Mumble username.
	UsernameClaim string
	// GroupsClaim names the claim holding the user's groups.
	GroupsClaim string
	// ProviderName is shown on the sign-in button ("Sign in with <name>").
	ProviderName string
	// SessionKey keys the session and login cookies. At least 32 bytes; see
	// LoadOrCreateKey. Changing it signs everybody out.
	SessionKey []byte
	// SessionTTL is how long a sign-in lasts. Default DefaultSessionTTL,
	// clamped to MaxSessionTTL.
	SessionTTL time.Duration
	// SecureCookies marks cookies Secure. Set it whenever the browser reaches
	// the gateway over HTTPS (including through a TLS-terminating proxy).
	SecureCookies bool
	// ProviderLogout makes /auth/logout also end the session at the provider
	// when its discovery document advertises an end_session_endpoint. Off by
	// default: signing out of voice chat should not normally sign someone out
	// of every other application behind the same Pocket ID.
	ProviderLogout bool
	// HTTPClient talks to the provider. Optional; tests inject one that
	// trusts the fake provider's certificate.
	HTTPClient *http.Client
	Log        *slog.Logger
}

// Authenticator implements sign-in for one provider. A nil *Authenticator is
// not valid; use New with Mode off for "no SSO".
type Authenticator struct {
	cfg  Config
	log  *slog.Logger
	http *http.Client

	// Only set when the mode is not off.
	provider    *oidc.Provider
	verifier    *oidc.IDTokenVerifier
	oauth       oauth2.Config
	userinfo    bool   // the provider has a userinfo endpoint
	issuer      string // the issuer as discovery states it (what tokens carry)
	endSession  string // the provider's end_session_endpoint, if any
	origin      string // scheme://host of RedirectURL, for post-logout redirects
	sessionSeal *sealer
	loginSeal   *sealer

	// now is the clock. Tests move it to expire sessions.
	now func() time.Time
}

// New performs OIDC discovery against cfg.Issuer. With Mode off it returns an
// Authenticator that identifies nobody and whose routes still serve /api/me;
// it does not touch the network.
//
// Discovery happens here, at startup, rather than lazily: a typo in the issuer
// or a client the provider does not know should stop the gateway with a clear
// message, not surface as a 502 on the first person's sign-in.
func New(ctx context.Context, cfg Config) (*Authenticator, error) {
	a := &Authenticator{cfg: cfg, log: cfg.Log, now: time.Now}
	if a.log == nil {
		a.log = slog.Default()
	}
	if cfg.Mode == "" {
		a.cfg.Mode = ModeOff
	}
	if a.cfg.Mode == ModeOff {
		return a, nil
	}
	if _, err := ParseMode(string(cfg.Mode)); err != nil {
		return nil, err
	}

	if cfg.Issuer == "" || cfg.ClientID == "" || cfg.RedirectURL == "" {
		return nil, errors.New("auth: SSO needs an issuer, a client ID and a redirect URL")
	}
	if len(cfg.SessionKey) < MinSessionKeyLen {
		return nil, fmt.Errorf("auth: session key is %d bytes, need at least %d", len(cfg.SessionKey), MinSessionKeyLen)
	}
	ru, err := url.Parse(cfg.RedirectURL)
	if err != nil || (ru.Scheme != "https" && ru.Scheme != "http") || ru.Host == "" {
		return nil, fmt.Errorf("auth: redirect URL %q is not an absolute http(s) URL", cfg.RedirectURL)
	}
	a.origin = ru.Scheme + "://" + ru.Host
	if ru.Scheme == "https" && !cfg.SecureCookies {
		a.log.Warn("auth: redirect URL is https but cookies are not marked Secure")
	}

	if a.cfg.UsernameClaim == "" {
		a.cfg.UsernameClaim = DefaultUsernameClaim
	}
	if a.cfg.GroupsClaim == "" {
		a.cfg.GroupsClaim = DefaultGroupsClaim
	}
	if a.cfg.ProviderName == "" {
		a.cfg.ProviderName = DefaultProviderName
	}
	if len(a.cfg.Scopes) == 0 {
		a.cfg.Scopes = DefaultScopes
	}
	switch {
	case a.cfg.SessionTTL <= 0:
		a.cfg.SessionTTL = DefaultSessionTTL
	case a.cfg.SessionTTL > MaxSessionTTL:
		a.log.Warn("auth: session TTL clamped", "requested", a.cfg.SessionTTL, "max", MaxSessionTTL)
		a.cfg.SessionTTL = MaxSessionTTL
	}

	a.http = cfg.HTTPClient
	if a.http == nil {
		a.http = &http.Client{Timeout: 15 * time.Second}
	}

	if a.sessionSeal, err = newSealer(cfg.SessionKey, SessionCookie); err != nil {
		return nil, err
	}
	if a.loginSeal, err = newSealer(cfg.SessionKey, loginCookie); err != nil {
		return nil, err
	}

	a.provider, err = oidc.NewProvider(a.clientCtx(ctx), cfg.Issuer)
	if err != nil {
		return nil, fmt.Errorf("auth: OIDC discovery at %s: %w", cfg.Issuer, err)
	}
	var disco struct {
		Issuer     string   `json:"issuer"`
		EndSession string   `json:"end_session_endpoint"`
		PKCE       []string `json:"code_challenge_methods_supported"`
	}
	if err := a.provider.Claims(&disco); err != nil {
		return nil, fmt.Errorf("auth: reading discovery document: %w", err)
	}
	a.issuer = disco.Issuer
	a.endSession = disco.EndSession
	a.userinfo = a.provider.UserInfoEndpoint() != ""
	// Not fatal: a provider may support S256 without advertising it, and if
	// it does not the code exchange will fail loudly anyway.
	if len(disco.PKCE) > 0 && !contains(disco.PKCE, "S256") {
		a.log.Warn("auth: provider does not advertise PKCE S256", "methods", disco.PKCE)
	}

	a.verifier = a.provider.Verifier(&oidc.Config{
		ClientID: cfg.ClientID,
		Now:      func() time.Time { return a.now() },
	})
	// The client authentication style is fixed rather than auto-detected.
	// oauth2's auto-detection retries a failed exchange with the other style,
	// and since the first attempt already spent the single-use code, every
	// genuine failure (a stale code, a PKCE mismatch) is then reported as
	// "invalid code" and the real reason is lost. client_secret_basic is the
	// method OIDC says providers must support; a public client has no secret
	// and identifies itself with client_id in the form ("none").
	endpoint := a.provider.Endpoint()
	endpoint.AuthStyle = oauth2.AuthStyleInHeader
	if cfg.ClientSecret == "" {
		endpoint.AuthStyle = oauth2.AuthStyleInParams
	}
	a.oauth = oauth2.Config{
		ClientID:     cfg.ClientID,
		ClientSecret: cfg.ClientSecret,
		Endpoint:     endpoint,
		RedirectURL:  cfg.RedirectURL,
		Scopes:       a.cfg.Scopes,
	}
	a.log.Info("auth: SSO enabled", "mode", a.cfg.Mode, "issuer", cfg.Issuer,
		"client", cfg.ClientID, "public_client", cfg.ClientSecret == "")
	return a, nil
}

// clientCtx carries our HTTP client into go-oidc and oauth2, which both look
// for it in the context rather than taking it as a parameter.
func (a *Authenticator) clientCtx(ctx context.Context) context.Context {
	ctx = oidc.ClientContext(ctx, a.http)
	return context.WithValue(ctx, oauth2.HTTPClient, a.http)
}

// Mode reports the configured mode.
func (a *Authenticator) Mode() Mode { return a.cfg.Mode }

// Register adds GET /auth/login?return=<relative path>, GET /auth/callback,
// POST+GET /auth/logout and GET /api/me. The /auth routes exist in mode off
// too, answering 404, so they never fall through to the SPA's index.html.
func (a *Authenticator) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /auth/login", a.handleLogin)
	mux.HandleFunc("GET /auth/callback", a.handleCallback)
	mux.HandleFunc("GET /auth/logout", a.handleLogout)
	mux.HandleFunc("POST /auth/logout", a.handleLogout)
	mux.HandleFunc("GET /api/me", a.handleMe)
}

// Identify reads and verifies the session cookie. Never trusts anything else.
func (a *Authenticator) Identify(r *http.Request) (*Identity, bool) {
	if a.cfg.Mode == ModeOff {
		return nil, false
	}
	c, err := r.Cookie(SessionCookie)
	if err != nil {
		return nil, false
	}
	plain, err := a.sessionSeal.open(c.Value)
	if err != nil {
		return nil, false
	}
	var id Identity
	if err := json.Unmarshal(plain, &id); err != nil {
		return nil, false
	}
	// The issuer check makes a cookie minted for another provider (the same
	// key reused after an issuer change) worthless rather than a login as
	// whoever shares that subject identifier.
	if !a.now().Before(id.Expires) || id.Issuer != a.issuer || id.Subject == "" || id.Username == "" {
		return nil, false
	}
	return &id, true
}

// loginState is the mn_oidc cookie: what the callback needs to check that the
// response answers the request this browser made.
type loginState struct {
	State    string    `json:"s"`
	Nonce    string    `json:"n"`
	Verifier string    `json:"v"`
	Return   string    `json:"r"`
	Expires  time.Time `json:"e"`
}

func (a *Authenticator) handleLogin(w http.ResponseWriter, r *http.Request) {
	if a.cfg.Mode == ModeOff {
		http.NotFound(w, r)
		return
	}
	st := loginState{
		State:    randomString(),
		Nonce:    randomString(),
		Verifier: oauth2.GenerateVerifier(),
		Return:   SafeReturn(r.URL.Query().Get("return")),
		Expires:  a.now().Add(loginTTL),
	}
	plain, _ := json.Marshal(st)
	// One login cookie per browser: a second tab starting a sign-in replaces
	// the first tab's, and the first tab's callback then fails its state
	// check and offers to start over. That is the safe failure.
	a.setCookie(w, loginCookie, a.loginSeal.seal(plain), loginTTL)
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, a.oauth.AuthCodeURL(st.State,
		oidc.Nonce(st.Nonce), oauth2.S256ChallengeOption(st.Verifier)), http.StatusFound)
}

func (a *Authenticator) handleCallback(w http.ResponseWriter, r *http.Request) {
	if a.cfg.Mode == ModeOff {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	// The login cookie is single use whatever happens next.
	a.clearCookie(w, loginCookie)

	st, ok := a.readLoginState(r)
	if !ok {
		a.fail(w, http.StatusBadRequest, "Your sign-in expired or was started in another tab.", "/", nil)
		return
	}
	q := r.URL.Query()
	if subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(st.State)) != 1 {
		a.fail(w, http.StatusBadRequest, "This sign-in response does not match the sign-in this browser started.", st.Return, nil)
		return
	}
	if e := q.Get("error"); e != "" {
		status, msg := http.StatusBadGateway, "The identity provider refused the sign-in."
		if e == "access_denied" {
			status, msg = http.StatusForbidden, "Sign-in was cancelled."
		}
		a.fail(w, status, msg, st.Return, fmt.Errorf("provider error %q: %s", e, q.Get("error_description")))
		return
	}
	code := q.Get("code")
	if code == "" {
		a.fail(w, http.StatusBadRequest, "The sign-in response carried no authorization code.", st.Return, nil)
		return
	}

	ctx := a.clientCtx(r.Context())
	tok, err := a.oauth.Exchange(ctx, code, oauth2.VerifierOption(st.Verifier))
	if err != nil {
		a.fail(w, http.StatusBadGateway, "The identity provider would not complete the sign-in.", st.Return, err)
		return
	}
	id, err := a.identityFromToken(ctx, tok, st.Nonce)
	if err != nil {
		a.fail(w, http.StatusBadGateway, "The identity provider's answer could not be verified.", st.Return, err)
		return
	}
	plain, err := a.encodeIdentity(id)
	if err != nil {
		a.fail(w, http.StatusBadGateway, "Your account's details are too large to keep in a session.", st.Return, err)
		return
	}
	a.setCookie(w, SessionCookie, a.sessionSeal.seal(plain), id.Expires.Sub(a.now()))
	a.log.Info("auth: signed in", "user", id.Username, "sub", id.Subject, "groups", len(id.Groups))
	http.Redirect(w, r, st.Return, http.StatusSeeOther)
}

func (a *Authenticator) readLoginState(r *http.Request) (loginState, bool) {
	var st loginState
	c, err := r.Cookie(loginCookie)
	if err != nil {
		return st, false
	}
	plain, err := a.loginSeal.open(c.Value)
	if err != nil || json.Unmarshal(plain, &st) != nil {
		return st, false
	}
	if !a.now().Before(st.Expires) || st.State == "" || st.Nonce == "" || st.Verifier == "" {
		return st, false
	}
	st.Return = SafeReturn(st.Return)
	return st, true
}

// identityFromToken verifies the ID token in tok and turns its claims (and,
// when they are incomplete, the userinfo endpoint's) into an Identity.
func (a *Authenticator) identityFromToken(ctx context.Context, tok *oauth2.Token, nonce string) (*Identity, error) {
	raw, _ := tok.Extra("id_token").(string)
	if raw == "" {
		return nil, errors.New("token response has no id_token")
	}
	// Verify checks signature (against the provider's JWKS), issuer, audience
	// and expiry. The nonce is ours to check.
	idt, err := a.verifier.Verify(ctx, raw)
	if err != nil {
		return nil, fmt.Errorf("verifying ID token: %w", err)
	}
	if subtle.ConstantTimeCompare([]byte(idt.Nonce), []byte(nonce)) != 1 {
		return nil, errors.New("ID token nonce does not match the login request")
	}
	if idt.AccessTokenHash != "" {
		if err := idt.VerifyAccessToken(tok.AccessToken); err != nil {
			return nil, fmt.Errorf("ID token at_hash: %w", err)
		}
	}
	claims := map[string]any{}
	if err := idt.Claims(&claims); err != nil {
		return nil, fmt.Errorf("decoding ID token claims: %w", err)
	}

	// Some providers put groups (or the username) only in the userinfo
	// response, not in the ID token. When a claim we care about is missing
	// we ask userinfo and fill the gaps, the ID token winning where both
	// speak. A userinfo failure is not fatal: the identity is still valid,
	// just less detailed (and the fallbacks below still yield a username).
	if a.userinfo && (claims[a.cfg.UsernameClaim] == nil || claims[a.cfg.GroupsClaim] == nil) {
		if err := a.mergeUserinfo(ctx, tok, idt.Subject, claims); err != nil {
			if errors.Is(err, errSubjectMismatch) {
				return nil, err
			}
			a.log.Warn("auth: userinfo request failed; using the ID token's claims alone", "err", err)
		}
	}
	return &Identity{
		Issuer:      idt.Issuer,
		Subject:     idt.Subject,
		Username:    usernameFrom(claims, a.cfg.UsernameClaim, idt.Subject),
		DisplayName: stringClaim(claims, "name"),
		Email:       stringClaim(claims, "email"),
		Groups:      groupsFrom(claims[a.cfg.GroupsClaim]),
		Expires:     a.now().Add(a.cfg.SessionTTL).Truncate(time.Second),
	}, nil
}

var errSubjectMismatch = errors.New("userinfo subject does not match the ID token")

func (a *Authenticator) mergeUserinfo(ctx context.Context, tok *oauth2.Token, sub string, claims map[string]any) error {
	ui, err := a.provider.UserInfo(ctx, oauth2.StaticTokenSource(tok))
	if err != nil {
		return err
	}
	// OIDC Core 5.3.2: the userinfo sub MUST be checked against the ID token's.
	if ui.Subject != sub {
		return errSubjectMismatch
	}
	extra := map[string]any{}
	if err := ui.Claims(&extra); err != nil {
		return err
	}
	for k, v := range extra {
		if _, have := claims[k]; !have {
			claims[k] = v
		}
	}
	return nil
}

func (a *Authenticator) handleLogout(w http.ResponseWriter, r *http.Request) {
	if a.cfg.Mode == ModeOff {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	a.clearCookie(w, SessionCookie)
	a.clearCookie(w, loginCookie)
	target := SafeReturn(r.FormValue("return"))
	if a.cfg.ProviderLogout && a.endSession != "" {
		// RP-initiated logout. We do not keep the ID token, so there is no
		// id_token_hint; client_id tells the provider who is asking, which is
		// what the spec offers for exactly this case. The provider decides
		// whether to honour post_logout_redirect_uri (it usually must be
		// registered for the client); if it does not, the user simply stays
		// on the provider's signed-out page.
		u, err := url.Parse(a.endSession)
		if err == nil {
			v := u.Query()
			v.Set("client_id", a.cfg.ClientID)
			v.Set("post_logout_redirect_uri", a.origin+"/")
			u.RawQuery = v.Encode()
			target = u.String()
		}
	}
	// 303 for both methods: after a form POST the browser follows with a GET.
	// A frontend should navigate here (a form or location.href), not fetch():
	// a fetch cannot follow a redirect to the provider's origin.
	http.Redirect(w, r, target, http.StatusSeeOther)
}

// meUser and meResponse are /api/me's JSON. Groups is always an array so a
// frontend can iterate it without a null check.
type meUser struct {
	Username    string   `json:"username"`
	DisplayName string   `json:"displayName,omitempty"`
	Email       string   `json:"email,omitempty"`
	Groups      []string `json:"groups"`
}

type meResponse struct {
	Mode          Mode    `json:"mode"`
	Authenticated bool    `json:"authenticated"`
	User          *meUser `json:"user,omitempty"`
	LoginURL      string  `json:"loginUrl,omitempty"`
	LogoutURL     string  `json:"logoutUrl,omitempty"`
	ProviderName  string  `json:"providerName,omitempty"`
}

func (a *Authenticator) handleMe(w http.ResponseWriter, r *http.Request) {
	resp := meResponse{Mode: a.cfg.Mode}
	if a.cfg.Mode != ModeOff {
		resp.LoginURL, resp.LogoutURL, resp.ProviderName = "/auth/login", "/auth/logout", a.cfg.ProviderName
		if id, ok := a.Identify(r); ok {
			resp.Authenticated = true
			groups := id.Groups
			if groups == nil {
				groups = []string{}
			}
			resp.User = &meUser{Username: id.Username, DisplayName: id.DisplayName, Email: id.Email, Groups: groups}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(resp)
}

func (a *Authenticator) setCookie(w http.ResponseWriter, name, value string, ttl time.Duration) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		MaxAge:   max(1, int(ttl/time.Second)),
		HttpOnly: true,
		Secure:   a.cfg.SecureCookies,
		// Lax, not Strict: the provider's redirect to /auth/callback is a
		// cross-site top-level navigation, and Strict would withhold
		// mn_oidc from exactly that request.
		SameSite: http.SameSiteLaxMode,
	})
}

func (a *Authenticator) clearCookie(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: "", Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: a.cfg.SecureCookies, SameSite: http.SameSiteLaxMode,
	})
}

var failPage = template.Must(template.New("fail").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign-in failed</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>Sign-in failed</h1><p>{{.Message}}</p>
<p><a href="/auth/login?return={{.Return}}">Try again</a> &middot; <a href="/">Back to mumble-neo</a></p>
</body></html>`))

// fail renders a small human-readable error page. The callback is a top-level
// navigation, so a JSON error would just be shown raw to the user. The detail
// (which may name the provider's internals) goes to the log, not the page.
func (a *Authenticator) fail(w http.ResponseWriter, status int, msg, ret string, err error) {
	a.log.Warn("auth: sign-in failed", "status", status, "reason", msg, "err", err)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_ = failPage.Execute(w, struct{ Message, Return string }{msg, ret})
}

// SafeReturn reduces a post-login return value to a same-origin path. Anything
// that is not plainly "/something" becomes "/". Browsers are lenient in ways
// that turn innocent-looking strings into another origin: "//evil" and "/\evil"
// are both protocol-relative, and tabs and newlines are stripped before
// parsing, so "/\t/evil" is "//evil" too. Rather than enumerate tricks we
// accept a narrow shape and refuse the rest.
func SafeReturn(s string) string {
	if s == "" || len(s) > 2048 || s[0] != '/' {
		return "/"
	}
	if len(s) > 1 && (s[1] == '/' || s[1] == '\\') {
		return "/"
	}
	for _, c := range s {
		if c < 0x20 || c == 0x7f || c == '\\' {
			return "/"
		}
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil || !strings.HasPrefix(u.Path, "/") {
		return "/"
	}
	return s
}

func randomString() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic("auth: no randomness: " + err.Error())
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
