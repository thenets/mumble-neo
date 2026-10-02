package oidctest

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"testing"
	"time"
)

// Browser returns an http.Client with an empty cookie jar that trusts the
// provider's certificate and any others given (an httptest TLS gateway's,
// say). It is the stand-in for a browser: Login fills its jar, and the same
// jar then authenticates /ws (gorilla's websocket.Dialer takes a Jar) and
// /api requests.
func (p *Provider) Browser(trust ...*x509.Certificate) *http.Client {
	pool := x509.NewCertPool()
	pool.AddCert(p.Certificate())
	for _, c := range trust {
		pool.AddCert(c)
	}
	jar, _ := cookiejar.New(nil)
	return &http.Client{
		Jar:     jar,
		Timeout: 30 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: pool},
		},
	}
}

// LoginError is a sign-in that ended somewhere other than a successful
// callback. Status and Body are of the response that ended it, so a test can
// assert which page the gateway showed.
type LoginError struct {
	URL    string
	Status int
	Body   string
}

func (e *LoginError) Error() string {
	return fmt.Sprintf("oidctest: sign-in stopped at %s with status %d: %.300s", e.URL, e.Status, e.Body)
}

// Login signs c in at the gateway whose base URL is gateway (e.g.
// "https://127.0.0.1:1234"), walking GET /auth/login → the provider's
// authorize endpoint → GET /auth/callback the way a browser would, one
// redirect at a time. returnPath is passed as /auth/login's return parameter
// ("" for none).
//
// It returns the callback's response (body already read and closed); on
// success that is the gateway's 303 to the return path, and c's jar holds the
// session cookie. If the dance stops anywhere else (an error page from the
// gateway or the provider, a redirect loop) the error is a *LoginError.
//
// c must have a cookie jar. Its own redirect policy is left alone: Login
// follows redirects itself on a shallow copy.
func Login(ctx context.Context, c *http.Client, gateway, returnPath string) (*http.Response, error) {
	if c.Jar == nil {
		return nil, fmt.Errorf("oidctest: Login needs a client with a cookie jar")
	}
	manual := *c
	manual.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

	next := strings.TrimSuffix(gateway, "/") + "/auth/login"
	if returnPath != "" {
		next += "?return=" + url.QueryEscape(returnPath)
	}
	for hop := 0; hop < 10; hop++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, next, nil)
		if err != nil {
			return nil, err
		}
		resp, err := manual.Do(req)
		if err != nil {
			return nil, err
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()

		if req.URL.Path == "/auth/callback" || strings.HasSuffix(req.URL.Path, "/auth/callback") {
			if resp.StatusCode != http.StatusSeeOther {
				return resp, &LoginError{URL: next, Status: resp.StatusCode, Body: string(body)}
			}
			return resp, nil
		}
		loc, err := resp.Location()
		if err != nil || resp.StatusCode < 300 || resp.StatusCode > 399 {
			return resp, &LoginError{URL: next, Status: resp.StatusCode, Body: string(body)}
		}
		next = loc.String()
	}
	return nil, fmt.Errorf("oidctest: sign-in did not reach /auth/callback within 10 redirects")
}

// LoginClient is Browser followed by Login, failing the test if sign-in does
// not succeed. It returns the signed-in client.
func (p *Provider) LoginClient(t testing.TB, gateway string, trust ...*x509.Certificate) *http.Client {
	t.Helper()
	c := p.Browser(trust...)
	if _, err := Login(context.Background(), c, gateway, ""); err != nil {
		t.Fatalf("signing in: %v", err)
	}
	return c
}
