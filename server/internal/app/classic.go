package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"time"

	"github.com/thenets/mumble-neo/server/internal/certs"
	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/mumble/bridge"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// newClassicGateway builds the classic Mumble gateway (docs/mumble-classic.md)
// over the session backend. It serves TLS with the HTTPS listener's
// certificate source: the long-lived development certificate, the
// -tls-cert files or ACME, never the rotating QUIC certificate, which a
// Mumble client would have to accept again every few days.
// -mumble-classic-tls-cert replaces it on the classic port alone.
func newClassicGateway(ctx context.Context, cfg config.Config, live func() *config.Config, backend Backend, tcpCerts certs.Source, users func() int, log *slog.Logger, ro RunOptions) (*bridge.Gateway, error) {
	getCert := tcpCerts.GetCertificate
	if cfg.ClassicTLSCert != "" {
		fsrc, err := certs.NewFileSource(cfg.ClassicTLSCert, cfg.ClassicTLSKey)
		if err != nil {
			return nil, fmt.Errorf("-mumble-classic-tls-cert: %w", err)
		}
		go fsrc.Watch(ctx, 10*time.Second, log)
		getCert = fsrc.GetCertificate
		log.Info("tls: classic Mumble certificate files", "cert", cfg.ClassicTLSCert, "not_after", fsrc.NotAfter())
	}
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
		GetCertificate:    getCert,
		DefaultServerName: host,
		Authority:         net.JoinHostPort(authority, port),
		Version:           ro.Version,
		Users:             users,
		MaxUsers:          cfg.MaxUsers,
		MaxBandwidth:      cfg.MaxBandwidth,
		Limits: func() (uint32, uint32) {
			c := live()
			return c.MaxUsers, c.MaxBandwidth
		},
		Logger: log,
	}
	if ro.Classic != nil {
		ro.Classic(&opts)
	}
	return bridge.New(opts), nil
}
