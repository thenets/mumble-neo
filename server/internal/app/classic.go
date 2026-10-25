package app

import (
	"errors"
	"log/slog"
	"net"
	"net/url"

	"github.com/mumble-neo/server/internal/certs"
	"github.com/mumble-neo/server/internal/config"
	"github.com/mumble-neo/server/internal/mumble/bridge"
	"github.com/mumble-neo/server/internal/store"
)

// newClassicGateway builds the classic Mumble gateway (docs/mumble-classic.md)
// over the session backend. It serves TLS with the HTTPS listener's
// certificate source: the long-lived development certificate, the
// -tls-cert files or ACME, never the rotating QUIC certificate, which a
// Mumble client would have to accept again every few days.
func newClassicGateway(cfg config.Config, backend Backend, tcpCerts certs.Source, users func() int, log *slog.Logger, ro RunOptions) (*bridge.Gateway, error) {
	st, ok := backend.(interface{ Store() store.Store })
	if !ok {
		return nil, errors.New("-mumble-classic: the backend has no store for classic identities")
	}
	_, port, _ := net.SplitHostPort(cfg.ClassicListen)
	host := ""
	if len(cfg.ACMEDomains) > 0 {
		host = cfg.ACMEDomains[0]
	} else if u, err := url.Parse(cfg.PublicURL); err == nil && u.Hostname() != "" {
		host = u.Hostname()
	}
	authority := "mumble-classic.invalid"
	if host != "" {
		authority = host
	}
	opts := bridge.Options{
		Handler:           backend,
		Identities:        st.Store(),
		GetCertificate:    tcpCerts.GetCertificate,
		DefaultServerName: host,
		Authority:         net.JoinHostPort(authority, port),
		Version:           ro.Version,
		Users:             users,
		MaxUsers:          cfg.MaxUsers,
		MaxBandwidth:      cfg.MaxBandwidth,
		Logger:            log,
	}
	if ro.Classic != nil {
		ro.Classic(&opts)
	}
	return bridge.New(opts), nil
}
