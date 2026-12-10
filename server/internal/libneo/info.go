package libneo

import (
	"context"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
)

// GET /api/v1/info (docs/protocol.md section 1), fetched before every
// attempt because the development QUIC certificate rotates. The checks are
// web/src/net/info.ts's parseInfo.

// InfoProtocol is the info layer's major version this client speaks.
const InfoProtocol = 1

// DefaultPort is the port of an address given without one: 443, as a
// browser and the desktop shells (desktop-tauri/src/address.rs) read
// "voice.example.org". A public server sits behind a reverse proxy on
// 443; a server on its own default port 8443 is given as "host:8443".
// (8443 here timed out joining voice.example.com, which serves only 443.)
const DefaultPort = "443"

// serverInfo is a validated /api/v1/info.
type serverInfo struct {
	name, version    string
	protocol         int
	url              string // the WebTransport session URL (https://host:port/neo/v1)
	certHashes       [][32]byte
	relayURL         string // wss://…/neo/v1/ws, empty without a relay
	passwordRequired bool
	maxUsers         uint32
	certNotAfter     time.Time // zero when the info does not say
}

func (i *serverInfo) proto() *lnpb.ServerInfo {
	p := &lnpb.ServerInfo{
		Name:             i.name,
		Version:          i.version,
		InfoProtocol:     uint32(i.protocol),
		PasswordRequired: i.passwordRequired,
		MaxUsers:         i.maxUsers,
		WebtransportUrl:  i.url,
		HasRelay:         i.relayURL != "",
	}
	for _, h := range i.certHashes {
		p.CertHashes = append(p.CertHashes, h[:])
	}
	if !i.certNotAfter.IsZero() {
		p.CertNotAfterUnix = i.certNotAfter.Unix()
	}
	return p
}

// baseURL turns an address into the server's https:// origin: "host",
// "host:port" (the port defaults to DefaultPort, 443) or a full https://
// URL (whose port defaults to 443 too).
func baseURL(address string) (*url.URL, error) {
	a := strings.TrimRight(strings.TrimSpace(address), "/")
	if a == "" {
		return nil, errors.New("no address")
	}
	if strings.Contains(a, "://") {
		u, err := url.Parse(a)
		if err != nil || u.Scheme != "https" || u.Host == "" {
			return nil, fmt.Errorf("address %q is not an https:// URL", address)
		}
		return &url.URL{Scheme: "https", Host: u.Host}, nil
	}
	host := a
	if _, _, err := net.SplitHostPort(a); err != nil {
		host = net.JoinHostPort(strings.Trim(a, "[]"), DefaultPort)
	}
	if _, _, err := net.SplitHostPort(host); err != nil {
		return nil, fmt.Errorf("address %q: %w", address, err)
	}
	return &url.URL{Scheme: "https", Host: host}, nil
}

// infoError is a failed info fetch: unreachable (retriable) unless fatal.
type infoError struct {
	msg   string
	code  string // ClientError code
	fatal bool
	err   error
}

func (e *infoError) Error() string { return e.msg }
func (e *infoError) Unwrap() error { return e.err }

func malformedInfo(why string) error {
	return &infoError{msg: fmt.Sprintf("the server sent invalid connection info (%s)", why), code: "protocol-error"}
}

// fetchInfo GETs and validates base/api/v1/info, trusting the HTTPS
// certificate as httpsTLS does. An untrusted certificate comes back as an
// *UntrustedCertError.
func fetchInfo(ctx context.Context, base *url.URL, roots *x509.CertPool, pins [][]byte, timeout time.Duration) (*serverInfo, error) {
	infoURL := base.String() + "/api/v1/info"
	tr := &http.Transport{
		TLSClientConfig:     httpsTLS(hostOf(base.Host), roots, pins),
		TLSHandshakeTimeout: timeout,
		DisableKeepAlives:   true,
		Proxy:               nil,
	}
	defer tr.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, infoURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Cache-Control", "no-store")
	res, err := (&http.Client{Transport: tr}).Do(req)
	if err != nil {
		var uc *UntrustedCertError
		if errors.As(err, &uc) {
			return nil, uc
		}
		if ctx.Err() != nil && errors.Is(err, context.DeadlineExceeded) {
			return nil, &infoError{msg: "could not reach the server (timed out)", code: "unreachable", err: err}
		}
		return nil, &infoError{msg: fmt.Sprintf("could not reach the server (%v)", unwrapURLError(err)), code: "unreachable", err: err}
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, &infoError{msg: fmt.Sprintf("could not reach the server (HTTP %d)", res.StatusCode), code: "unreachable"}
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return nil, &infoError{msg: fmt.Sprintf("could not reach the server (%v)", err), code: "unreachable", err: err}
	}
	return parseInfo(body, infoURL)
}

func unwrapURLError(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return ue.Err
	}
	return err
}

// parseInfo validates an /api/v1/info body fetched from infoURL.
func parseInfo(body []byte, infoURL string) (*serverInfo, error) {
	var raw struct {
		Name         *string `json:"name"`
		Version      *string `json:"version"`
		Protocol     *int    `json:"protocol"`
		WebTransport *struct {
			URL          *string  `json:"url"`
			CertHashes   []string `json:"certHashes"`
			CertNotAfter string   `json:"certNotAfter"`
		} `json:"webtransport"`
		Relay *struct {
			URL string `json:"url"`
		} `json:"relay"`
		PasswordRequired bool    `json:"passwordRequired"`
		MaxUsers         float64 `json:"maxUsers"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, malformedInfo("not JSON")
	}
	if raw.Protocol == nil {
		return nil, malformedInfo("protocol")
	}
	if *raw.Protocol != InfoProtocol {
		return nil, &infoError{
			msg:   fmt.Sprintf("the server speaks protocol %d; this client speaks %d", *raw.Protocol, InfoProtocol),
			code:  "protocol-mismatch",
			fatal: true,
		}
	}
	if raw.Name == nil {
		return nil, malformedInfo("name")
	}
	if raw.Version == nil {
		return nil, malformedInfo("version")
	}
	if raw.WebTransport == nil || raw.WebTransport.URL == nil {
		return nil, malformedInfo("webtransport.url")
	}
	wt, err := url.Parse(*raw.WebTransport.URL)
	if err != nil || wt.Scheme != "https" || wt.Host == "" {
		return nil, malformedInfo("webtransport.url must be https")
	}
	if raw.MaxUsers < 0 {
		return nil, malformedInfo("maxUsers")
	}
	info := &serverInfo{
		name:             *raw.Name,
		version:          *raw.Version,
		protocol:         *raw.Protocol,
		url:              *raw.WebTransport.URL,
		passwordRequired: raw.PasswordRequired,
		maxUsers:         uint32(raw.MaxUsers),
	}
	for _, h := range raw.WebTransport.CertHashes {
		b, err := base64.StdEncoding.Strict().DecodeString(h)
		if err != nil || len(b) != 32 {
			return nil, malformedInfo("webtransport.certHashes")
		}
		info.certHashes = append(info.certHashes, [32]byte(b))
	}
	// Informational only (the hashes pin QUIC): an unparsable date is ignored.
	if t, err := time.Parse(time.RFC3339, raw.WebTransport.CertNotAfter); err == nil {
		info.certNotAfter = t
	}
	if raw.Relay != nil {
		info.relayURL = resolveRelayURL(raw.Relay.URL, infoURL)
	}
	return info, nil
}

// resolveRelayURL resolves relay.url against the info URL, https→wss; ""
// when unusable (the client then dials QUIC alone, as against a server
// without a relay).
func resolveRelayURL(relay, infoURL string) string {
	if relay == "" {
		return ""
	}
	base, err := url.Parse(infoURL)
	if err != nil {
		return ""
	}
	u, err := base.Parse(relay)
	if err != nil {
		return ""
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	}
	if u.Scheme != "wss" || u.Host == "" {
		return ""
	}
	u.Fragment = ""
	return u.String()
}
