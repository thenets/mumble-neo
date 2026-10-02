package oidctest

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

// These tests exercise the provider directly, with go-oidc and oauth2 as the
// relying party, so that a bug in the fake cannot hide behind the same bug in
// internal/auth.

type rp struct {
	p        *Provider
	conf     oauth2.Config
	verifier *oidc.IDTokenVerifier
	ctx      context.Context
}

const redirect = "https://rp.example/auth/callback"

func newRP(t *testing.T, secret string) *rp {
	t.Helper()
	p := New(t)
	p.RegisterClient("c1", secret, redirect)
	ctx := oidc.ClientContext(context.Background(), p.Client())
	ctx = context.WithValue(ctx, oauth2.HTTPClient, p.Client())
	prov, err := oidc.NewProvider(ctx, p.Issuer())
	if err != nil {
		t.Fatal(err)
	}
	ep := prov.Endpoint()
	ep.AuthStyle = oauth2.AuthStyleInParams // no auto-detect retry muddying TokenErrors
	return &rp{
		p: p, ctx: ctx,
		conf: oauth2.Config{ClientID: "c1", ClientSecret: secret, Endpoint: ep,
			RedirectURL: redirect, Scopes: []string{"openid", "profile", "email", "groups"}},
		verifier: prov.Verifier(&oidc.Config{ClientID: "c1"}),
	}
}

// authorize visits the authorization endpoint and returns the redirect back.
func (r *rp) authorize(t *testing.T, authURL string) *url.URL {
	t.Helper()
	c := *r.p.Client()
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := c.Get(authURL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	loc, err := resp.Location()
	if err != nil {
		t.Fatalf("authorize answered %d, not a redirect", resp.StatusCode)
	}
	return loc
}

func TestCodeFlow(t *testing.T) {
	for _, secret := range []string{"sekrit", ""} {
		r := newRP(t, secret)
		v := oauth2.GenerateVerifier()
		loc := r.authorize(t, r.conf.AuthCodeURL("st", oidc.Nonce("nn"), oauth2.S256ChallengeOption(v)))
		if loc.Query().Get("state") != "st" || !strings.HasPrefix(loc.String(), redirect) {
			t.Fatalf("redirect %s", loc)
		}
		tok, err := r.conf.Exchange(r.ctx, loc.Query().Get("code"), oauth2.VerifierOption(v))
		if err != nil {
			t.Fatalf("secret %q: exchange: %v", secret, err)
		}
		idt, err := r.verifier.Verify(r.ctx, tok.Extra("id_token").(string))
		if err != nil {
			t.Fatal(err)
		}
		var c struct {
			Username string   `json:"preferred_username"`
			Groups   []string `json:"groups"`
		}
		idt.Claims(&c)
		if idt.Nonce != "nn" || idt.Subject != "u-alice" || c.Username != "alice" || len(c.Groups) != 1 {
			t.Errorf("token claims %+v nonce %q", c, idt.Nonce)
		}
		if err := idt.VerifyAccessToken(tok.AccessToken); err != nil {
			t.Error(err)
		}

		// The code is single use.
		if _, err := r.conf.Exchange(r.ctx, loc.Query().Get("code"), oauth2.VerifierOption(v)); err == nil {
			t.Error("a code was redeemed twice")
		}
	}
}

func TestPKCERequired(t *testing.T) {
	r := newRP(t, "sekrit")
	// No challenge at all: refused at authorize.
	loc := r.authorize(t, r.conf.AuthCodeURL("st"))
	if loc.Query().Get("error") != "invalid_request" {
		t.Errorf("authorize without PKCE: %s", loc)
	}
	// plain method: refused.
	loc = r.authorize(t, r.conf.AuthCodeURL("st",
		oauth2.SetAuthURLParam("code_challenge", "abc"), oauth2.SetAuthURLParam("code_challenge_method", "plain")))
	if loc.Query().Get("error") != "invalid_request" {
		t.Errorf("authorize with plain PKCE: %s", loc)
	}
	// Wrong and missing verifier: refused at token.
	v := oauth2.GenerateVerifier()
	for _, opts := range [][]oauth2.AuthCodeOption{{oauth2.VerifierOption(oauth2.GenerateVerifier())}, nil} {
		loc = r.authorize(t, r.conf.AuthCodeURL("st", oauth2.S256ChallengeOption(v)))
		if _, err := r.conf.Exchange(r.ctx, loc.Query().Get("code"), opts...); err == nil {
			t.Error("exchange succeeded without the right verifier")
		}
	}
	if errs := r.p.TokenErrors(); len(errs) != 2 || !strings.Contains(errs[0], "PKCE") {
		t.Errorf("token errors %v", errs)
	}
}

func TestClientAuthentication(t *testing.T) {
	r := newRP(t, "sekrit")
	v := oauth2.GenerateVerifier()
	loc := r.authorize(t, r.conf.AuthCodeURL("st", oauth2.S256ChallengeOption(v)))
	bad := r.conf
	bad.ClientSecret = "wrong"
	if _, err := bad.Exchange(r.ctx, loc.Query().Get("code"), oauth2.VerifierOption(v)); err == nil {
		t.Error("wrong secret accepted")
	}
	if r.p.LastToken().Get("client_secret") == "wrong" {
		t.Error("LastToken leaks the secret")
	}
}

func TestAuthorizeRejectsUnknownRedirect(t *testing.T) {
	r := newRP(t, "")
	c := r.conf
	c.RedirectURL = "https://evil.example/cb"
	resp, err := r.p.Client().Get(c.AuthCodeURL("st", oauth2.S256ChallengeOption("x")))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("unregistered redirect_uri: %d", resp.StatusCode)
	}
}

func TestUserinfoAndScopes(t *testing.T) {
	r := newRP(t, "")
	r.p.SetUser(User{Subject: "s", Username: "bob", Email: "b@x", Groups: []string{"g"}, UserinfoOnly: []string{"groups"}})
	r.conf.Scopes = []string{"openid", "profile", "groups"} // no email
	v := oauth2.GenerateVerifier()
	loc := r.authorize(t, r.conf.AuthCodeURL("st", oauth2.S256ChallengeOption(v)))
	tok, err := r.conf.Exchange(r.ctx, loc.Query().Get("code"), oauth2.VerifierOption(v))
	if err != nil {
		t.Fatal(err)
	}
	idt, _ := r.verifier.Verify(r.ctx, tok.Extra("id_token").(string))
	var claims map[string]any
	idt.Claims(&claims)
	if claims["groups"] != nil || claims["email"] != nil || claims["preferred_username"] != "bob" {
		t.Errorf("ID token claims %v", claims)
	}
	req, _ := http.NewRequest(http.MethodGet, r.p.Issuer()+"/userinfo", nil)
	req.Header.Set("Authorization", "Bearer "+tok.AccessToken)
	resp, err := r.p.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var ui map[string]any
	json.NewDecoder(resp.Body).Decode(&ui)
	if ui["sub"] != "s" || ui["groups"] == nil || ui["email"] != nil {
		t.Errorf("userinfo %v", ui)
	}
}

func TestFaultyTokensFailVerification(t *testing.T) {
	for name, f := range map[string]Faults{
		"expired":   {Expired: true},
		"signature": {BadSignature: true},
		"audience":  {WrongAudience: true},
		"issuer":    {WrongIssuer: true},
	} {
		r := newRP(t, "")
		r.p.SetFaults(f)
		v := oauth2.GenerateVerifier()
		loc := r.authorize(t, r.conf.AuthCodeURL("st", oauth2.S256ChallengeOption(v)))
		tok, err := r.conf.Exchange(r.ctx, loc.Query().Get("code"), oauth2.VerifierOption(v))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.verifier.Verify(r.ctx, tok.Extra("id_token").(string)); err == nil {
			t.Errorf("%s: token verified", name)
		}
	}
}

// Login against a minimal relying party: login redirects to the provider,
// callback sets a cookie.
func TestLoginHelper(t *testing.T) {
	p := New(t)
	mux := http.NewServeMux()
	gw := httptest.NewTLSServer(mux)
	defer gw.Close()
	p.RegisterClient("c1", "", gw.URL+"/auth/callback")
	v := oauth2.GenerateVerifier()
	conf := oauth2.Config{ClientID: "c1", RedirectURL: gw.URL + "/auth/callback",
		Endpoint: oauth2.Endpoint{AuthURL: p.Issuer() + "/authorize", TokenURL: p.Issuer() + "/token"}, Scopes: []string{"openid"}}
	mux.HandleFunc("/auth/login", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, conf.AuthCodeURL("st", oauth2.S256ChallengeOption(v)), http.StatusFound)
	})
	mux.HandleFunc("/auth/callback", func(w http.ResponseWriter, r *http.Request) {
		ctx := context.WithValue(r.Context(), oauth2.HTTPClient, p.Client())
		if _, err := conf.Exchange(ctx, r.URL.Query().Get("code"), oauth2.VerifierOption(v)); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		http.SetCookie(w, &http.Cookie{Name: "mn_session", Value: "ok", Path: "/"})
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})

	c := p.LoginClient(t, gw.URL, gw.Certificate())
	u, _ := url.Parse(gw.URL)
	if cks := c.Jar.Cookies(u); len(cks) != 1 || cks[0].Value != "ok" {
		t.Errorf("jar after login: %v", cks)
	}

	p.SetFaults(Faults{DenyConsent: true})
	_, err := Login(context.Background(), p.Browser(gw.Certificate()), gw.URL, "")
	if le, ok := err.(*LoginError); !ok || le.Status != http.StatusBadGateway {
		t.Errorf("denied login: %v", err)
	}
}
