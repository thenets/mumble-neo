// Package oidctest is an in-process OpenID Connect provider for tests.
//
// It plays Pocket ID's part well enough for the gateway's relying-party code
// to run unmodified against it: discovery, JWKS, an authorization endpoint, a
// token endpoint that checks PKCE and client authentication, userinfo, and
// end_session. It is not a general-purpose provider. There is no login page:
// the authorization endpoint approves whichever user SetUser last named and
// redirects straight back with a code, which is what makes a browser-less Go
// test able to sign in at all.
//
// It is deliberately strict where the gateway could get things wrong (PKCE is
// required and only S256 is accepted, codes are single use and bound to the
// client, redirect URI and verifier) and has switches (Faults) for the ways a
// real provider's answer can be bad, so tests can check the gateway refuses
// each one.
//
// It serves over TLS (httptest.NewTLSServer) because go-oidc and oauth2 are
// normally pointed at https issuers and because a test that only works over
// plain http would hide Secure-cookie mistakes. Client returns an http.Client
// that trusts it.
package oidctest

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// User is the person the provider signs in.
type User struct {
	Subject  string
	Username string // preferred_username
	Name     string
	Email    string
	Groups   []string
	// Extra claims, merged into both the ID token and userinfo. A value set
	// here overrides the standard claim of the same name, which is how a test
	// sends groups as a single string, or a claim of the wrong type.
	Extra map[string]any
	// UserinfoOnly names claims to leave out of the ID token but still serve
	// from userinfo, like providers that only put groups there.
	UserinfoOnly []string
}

// Faults make the provider misbehave. The zero value is a well-behaved
// provider.
type Faults struct {
	// DenyConsent makes authorize redirect back with error=access_denied, as
	// if the user pressed "Cancel".
	DenyConsent bool
	// WrongNonce issues an ID token whose nonce is not the one requested.
	WrongNonce bool
	// Expired issues an ID token that expired an hour ago.
	Expired bool
	// BadSignature signs the ID token with a key that is not in the JWKS
	// (under the published key's kid, so the verifier tries and fails).
	BadSignature bool
	// WrongAudience issues an ID token for another client.
	WrongAudience bool
	// WrongIssuer issues an ID token from another issuer.
	WrongIssuer bool
	// NoIDToken leaves id_token out of the token response.
	NoIDToken bool
	// UserinfoSubject, when set, is the sub userinfo reports instead of the
	// real one.
	UserinfoSubject string
	// UserinfoError makes userinfo answer 500.
	UserinfoError bool
	// SkipStateEcho drops the state parameter from the authorize redirect.
	SkipStateEcho bool
}

// Provider is a running fake OIDC provider.
type Provider struct {
	srv *httptest.Server
	key *rsa.PrivateKey
	bad *rsa.PrivateKey // for Faults.BadSignature

	requests atomic.Int64

	mu            sync.Mutex
	user          User
	faults        Faults
	clients       map[string]client
	codes         map[string]*grant
	access        map[string]*grant
	endSession    bool
	lastAuthorize url.Values
	lastToken     url.Values
	lastEnd       url.Values
	tokenErrors   []string
}

type client struct {
	secret   string // empty: public client
	redirect string
}

// grant is what an authorization code (and later its access token) stands for.
type grant struct {
	client    string
	redirect  string
	challenge string
	nonce     string
	scopes    []string
	user      User
	expires   time.Time
}

const kid = "oidctest-1"

// keys are generated once per test binary: RSA key generation is the slowest
// thing a provider does, and tests start dozens of providers. Sharing them is
// harmless because each provider has its own issuer URL, which the relying
// party checks.
var keys = sync.OnceValues(func() ([2]*rsa.PrivateKey, error) {
	var k [2]*rsa.PrivateKey
	for i := range k {
		var err error
		if k[i], err = rsa.GenerateKey(rand.Reader, 2048); err != nil {
			return k, err
		}
	}
	return k, nil
})

// New starts a provider and stops it when the test ends. The default user is
// alice in group "mods"; end_session is advertised.
func New(t testing.TB) *Provider {
	t.Helper()
	k, err := keys()
	key, bad := k[0], k[1]
	if err != nil {
		t.Fatal(err)
	}
	p := &Provider{
		key:        key,
		bad:        bad,
		clients:    map[string]client{},
		codes:      map[string]*grant{},
		access:     map[string]*grant{},
		endSession: true,
		user: User{Subject: "u-alice", Username: "alice", Name: "Alice Example",
			Email: "alice@example.com", Groups: []string{"mods"}},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", p.discovery)
	mux.HandleFunc("GET /jwks", p.jwks)
	mux.HandleFunc("GET /authorize", p.authorize)
	mux.HandleFunc("POST /token", p.token)
	mux.HandleFunc("GET /userinfo", p.userinfo)
	mux.HandleFunc("POST /userinfo", p.userinfo)
	mux.HandleFunc("GET /end-session", p.endSessionHandler)
	p.srv = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.requests.Add(1)
		mux.ServeHTTP(w, r)
	}))
	// Clients that do not trust the certificate (a test checking that an
	// unconfigured client fails) and connections cut at Cleanup log TLS
	// handshake errors that are noise in test output.
	p.srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	p.srv.StartTLS()
	t.Cleanup(p.srv.Close)
	return p
}

// Issuer is the issuer URL (and discovery base).
func (p *Provider) Issuer() string { return p.srv.URL }

// Certificate is the provider's TLS certificate, for building trust pools.
func (p *Provider) Certificate() *x509.Certificate { return p.srv.Certificate() }

// Client returns an http.Client that trusts the provider.
func (p *Provider) Client() *http.Client { return p.srv.Client() }

// Requests is how many HTTP requests the provider has served.
func (p *Provider) Requests() int64 { return p.requests.Load() }

// RegisterClient adds a client. An empty secret makes it a public client
// (token_endpoint_auth_method "none"); PKCE is required either way.
func (p *Provider) RegisterClient(id, secret, redirectURL string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.clients[id] = client{secret: secret, redirect: redirectURL}
}

// SetUser sets who the next authorization approves.
func (p *Provider) SetUser(u User) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.user = u
}

// SetFaults replaces the active faults.
func (p *Provider) SetFaults(f Faults) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.faults = f
}

// SetEndSession controls whether discovery advertises end_session_endpoint.
// It only affects relying parties that run discovery afterwards.
func (p *Provider) SetEndSession(on bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.endSession = on
}

// LastAuthorize returns the query of the most recent authorization request.
func (p *Provider) LastAuthorize() url.Values { return p.snapshot(&p.lastAuthorize) }

// LastToken returns the form of the most recent token request (client_secret
// redacted).
func (p *Provider) LastToken() url.Values { return p.snapshot(&p.lastToken) }

// LastEndSession returns the query of the most recent end_session request.
func (p *Provider) LastEndSession() url.Values { return p.snapshot(&p.lastEnd) }

// TokenErrors lists why token requests were refused, oldest first.
func (p *Provider) TokenErrors() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.tokenErrors)
}

func (p *Provider) snapshot(v *url.Values) url.Values {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := url.Values{}
	for k, vs := range *v {
		out[k] = slices.Clone(vs)
	}
	return out
}

func (p *Provider) discovery(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	end := p.endSession
	p.mu.Unlock()
	iss := p.Issuer()
	doc := map[string]any{
		"issuer":                                iss,
		"authorization_endpoint":                iss + "/authorize",
		"token_endpoint":                        iss + "/token",
		"userinfo_endpoint":                     iss + "/userinfo",
		"jwks_uri":                              iss + "/jwks",
		"response_types_supported":              []string{"code"},
		"subject_types_supported":               []string{"public"},
		"id_token_signing_alg_values_supported": []string{"RS256"},
		"scopes_supported":                      []string{"openid", "profile", "email", "groups"},
		"code_challenge_methods_supported":      []string{"S256"},
		"grant_types_supported":                 []string{"authorization_code"},
		"token_endpoint_auth_methods_supported": []string{"client_secret_basic", "client_secret_post", "none"},
	}
	if end {
		doc["end_session_endpoint"] = iss + "/end-session"
	}
	writeJSON(w, http.StatusOK, doc)
}

func (p *Provider) jwks(w http.ResponseWriter, r *http.Request) {
	pub := p.key.PublicKey
	writeJSON(w, http.StatusOK, map[string]any{"keys": []map[string]any{{
		"kty": "RSA", "use": "sig", "alg": "RS256", "kid": kid,
		"n": b64(pub.N.Bytes()),
		"e": b64(big.NewInt(int64(pub.E)).Bytes()),
	}}})
}

func (p *Provider) authorize(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	p.mu.Lock()
	p.lastAuthorize = q
	c, known := p.clients[q.Get("client_id")]
	faults, user := p.faults, p.user
	p.mu.Unlock()

	// Errors before the redirect URI is validated must not redirect, or the
	// provider becomes an open redirector; real providers show a page.
	if !known {
		http.Error(w, "unknown client_id", http.StatusBadRequest)
		return
	}
	if q.Get("redirect_uri") != c.redirect {
		http.Error(w, "redirect_uri not registered for this client", http.StatusBadRequest)
		return
	}
	back := func(v url.Values) {
		if !faults.SkipStateEcho {
			v.Set("state", q.Get("state"))
		}
		http.Redirect(w, r, c.redirect+"?"+v.Encode(), http.StatusFound)
	}
	scopes := strings.Fields(q.Get("scope"))
	switch {
	case q.Get("response_type") != "code":
		back(url.Values{"error": {"unsupported_response_type"}})
		return
	case !slices.Contains(scopes, "openid"):
		back(url.Values{"error": {"invalid_scope"}, "error_description": {"openid scope required"}})
		return
	case q.Get("code_challenge") == "" || q.Get("code_challenge_method") != "S256":
		back(url.Values{"error": {"invalid_request"}, "error_description": {"PKCE with S256 is required"}})
		return
	case faults.DenyConsent:
		back(url.Values{"error": {"access_denied"}, "error_description": {"the user declined"}})
		return
	}
	code := randomString()
	p.mu.Lock()
	p.codes[code] = &grant{
		client:    q.Get("client_id"),
		redirect:  c.redirect,
		challenge: q.Get("code_challenge"),
		nonce:     q.Get("nonce"),
		scopes:    scopes,
		user:      user,
		expires:   time.Now().Add(time.Minute),
	}
	p.mu.Unlock()
	back(url.Values{"code": {code}})
}

func (p *Provider) token(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		p.tokenError(w, http.StatusBadRequest, "invalid_request", "bad form")
		return
	}
	form := url.Values{}
	for k, v := range r.PostForm {
		form[k] = slices.Clone(v)
	}
	if form.Has("client_secret") {
		form.Set("client_secret", "REDACTED")
	}
	p.mu.Lock()
	p.lastToken = form
	p.mu.Unlock()

	// Client authentication: HTTP Basic or form parameters.
	id, secret, basic := r.BasicAuth()
	if basic {
		// RFC 6749 2.3.1: the Basic credentials are form-urlencoded.
		id, _ = url.QueryUnescape(id)
		secret, _ = url.QueryUnescape(secret)
	} else {
		id, secret = r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
	}
	p.mu.Lock()
	c, known := p.clients[id]
	p.mu.Unlock()
	if !known || subtle.ConstantTimeCompare([]byte(secret), []byte(c.secret)) != 1 {
		w.Header().Set("WWW-Authenticate", `Basic realm="oidctest"`)
		p.tokenError(w, http.StatusUnauthorized, "invalid_client", "client authentication failed")
		return
	}
	if r.PostForm.Get("grant_type") != "authorization_code" {
		p.tokenError(w, http.StatusBadRequest, "unsupported_grant_type", "")
		return
	}

	code := r.PostForm.Get("code")
	p.mu.Lock()
	g := p.codes[code]
	delete(p.codes, code) // single use, even when the request fails below
	faults := p.faults
	p.mu.Unlock()
	switch {
	case g == nil || time.Now().After(g.expires):
		p.tokenError(w, http.StatusBadRequest, "invalid_grant", "unknown, used or expired code")
		return
	case g.client != id:
		p.tokenError(w, http.StatusBadRequest, "invalid_grant", "code was issued to another client")
		return
	case r.PostForm.Get("redirect_uri") != g.redirect:
		p.tokenError(w, http.StatusBadRequest, "invalid_grant", "redirect_uri mismatch")
		return
	}
	verifier := r.PostForm.Get("code_verifier")
	sum := sha256.Sum256([]byte(verifier))
	if verifier == "" || b64(sum[:]) != g.challenge {
		p.tokenError(w, http.StatusBadRequest, "invalid_grant", "PKCE verification failed")
		return
	}

	accessToken := randomString()
	p.mu.Lock()
	p.access[accessToken] = g
	p.mu.Unlock()

	resp := map[string]any{
		"access_token": accessToken,
		"token_type":   "Bearer",
		"expires_in":   3600,
	}
	if !faults.NoIDToken {
		resp["id_token"] = p.idToken(g, faults, accessToken)
	}
	writeJSON(w, http.StatusOK, resp)
}

func (p *Provider) tokenError(w http.ResponseWriter, status int, code, desc string) {
	p.mu.Lock()
	p.tokenErrors = append(p.tokenErrors, code+": "+desc)
	p.mu.Unlock()
	writeJSON(w, status, map[string]string{"error": code, "error_description": desc})
}

// claims returns the user's claims for the granted scopes, the way Pocket ID
// gates them: profile claims need "profile", email needs "email", groups need
// "groups".
func claims(u User, scopes []string) map[string]any {
	c := map[string]any{"sub": u.Subject}
	if slices.Contains(scopes, "profile") {
		setNonEmpty(c, "preferred_username", u.Username)
		setNonEmpty(c, "name", u.Name)
	}
	if slices.Contains(scopes, "email") && u.Email != "" {
		c["email"] = u.Email
		c["email_verified"] = true
	}
	if slices.Contains(scopes, "groups") && u.Groups != nil {
		c["groups"] = u.Groups
	}
	for k, v := range u.Extra {
		c[k] = v
	}
	return c
}

func (p *Provider) idToken(g *grant, f Faults, accessToken string) string {
	now := time.Now()
	c := claims(g.user, g.scopes)
	for _, k := range g.user.UserinfoOnly {
		delete(c, k)
	}
	c["iss"] = p.Issuer()
	c["aud"] = g.client
	c["iat"] = now.Unix()
	c["exp"] = now.Add(time.Hour).Unix()
	c["nonce"] = g.nonce
	sum := sha256.Sum256([]byte(accessToken))
	c["at_hash"] = b64(sum[:16])
	if f.WrongNonce {
		c["nonce"] = "not-the-nonce-you-sent"
	}
	if f.Expired {
		c["iat"] = now.Add(-2 * time.Hour).Unix()
		c["exp"] = now.Add(-time.Hour).Unix()
	}
	if f.WrongAudience {
		c["aud"] = "someone-else"
	}
	if f.WrongIssuer {
		c["iss"] = "https://impostor.example"
	}
	key := p.key
	if f.BadSignature {
		key = p.bad
	}
	return sign(key, c)
}

// SignIDToken signs arbitrary claims with the provider's key, for tests that
// need a token the endpoints would not issue.
func (p *Provider) SignIDToken(claims map[string]any) string { return sign(p.key, claims) }

func sign(key *rsa.PrivateKey, claims map[string]any) string {
	header, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": kid})
	payload, err := json.Marshal(claims)
	if err != nil {
		panic(err)
	}
	signing := b64(header) + "." + b64(payload)
	sum := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		panic(err)
	}
	return signing + "." + b64(sig)
}

func (p *Provider) userinfo(w http.ResponseWriter, r *http.Request) {
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	p.mu.Lock()
	g := p.access[tok]
	faults := p.faults
	p.mu.Unlock()
	if !ok || g == nil {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		http.Error(w, "invalid token", http.StatusUnauthorized)
		return
	}
	if faults.UserinfoError {
		http.Error(w, "userinfo is broken today", http.StatusInternalServerError)
		return
	}
	c := claims(g.user, g.scopes)
	if faults.UserinfoSubject != "" {
		c["sub"] = faults.UserinfoSubject
	}
	writeJSON(w, http.StatusOK, c)
}

func (p *Provider) endSessionHandler(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	p.mu.Lock()
	p.lastEnd = q
	p.mu.Unlock()
	if u := q.Get("post_logout_redirect_uri"); u != "" {
		http.Redirect(w, r, u, http.StatusFound)
		return
	}
	fmt.Fprintln(w, "signed out")
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func setNonEmpty(m map[string]any, k, v string) {
	if v != "" {
		m[k] = v
	}
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func randomString() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return b64(b)
}
