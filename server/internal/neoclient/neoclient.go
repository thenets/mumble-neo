package neoclient

// Wave 1 (agent 4) owns this file.

import (
	"context"
	"crypto/ecdsa"
	"errors"
	"testing"
)

// ErrUnimplemented is returned until Wave 1 lands.
var ErrUnimplemented = errors.New("neoclient: unimplemented (Wave 1)")

// Options configures a client.
type Options struct {
	Name     string
	Password string
	// Key is the identity; nil generates a fresh P-256 key.
	Key *ecdsa.PrivateKey
	// CertHashes pin the server's QUIC certificate (from /api/v1/info).
	CertHashes [][32]byte
	Tokens     []string
	AdminToken string
	LinkCode   string
	Origin     string
	// NoDatagrams advertises max_datagram_size 0 so voice uses the fallback streams.
	NoDatagrams bool
}

// Client is one connected test client.
type Client struct {
	t    testing.TB
	opts Options
}

// Dial connects and completes the handshake and initial sync.
func Dial(ctx context.Context, t testing.TB, url string, opts Options) (*Client, error) {
	return nil, ErrUnimplemented
}
