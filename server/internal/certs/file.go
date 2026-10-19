package certs

import (
	"context"
	"crypto/tls"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"time"
)

// FileSource serves a PEM certificate/key pair from disk and reloads it on
// Reload (wired to SIGHUP) or, with Watch, when either file's modification
// time or size changes. A failed reload keeps the previous certificate.
type FileSource struct {
	certFile, keyFile string

	mu       sync.RWMutex
	cert     *tls.Certificate
	notAfter time.Time
	stamp    fileStamp
}

type fileStamp struct {
	certMod, keyMod   int64 // UnixNano
	certSize, keySize int64
}

var _ Source = (*FileSource)(nil)

// NewFileSource loads a PEM pair.
func NewFileSource(certFile, keyFile string) (*FileSource, error) {
	f := &FileSource{certFile: certFile, keyFile: keyFile}
	if err := f.Reload(); err != nil {
		return nil, err
	}
	return f, nil
}

// Reload reads both files again.
func (f *FileSource) Reload() error {
	stamp, err := f.statFiles()
	if err != nil {
		return err
	}
	pair, err := tls.LoadX509KeyPair(f.certFile, f.keyFile)
	if err != nil {
		return fmt.Errorf("certs: load %s / %s: %w", f.certFile, f.keyFile, err)
	}
	leaf, err := leafOf(&pair)
	if err != nil {
		return fmt.Errorf("certs: parse %s: %w", f.certFile, err)
	}
	pair.Leaf = leaf
	f.mu.Lock()
	f.cert, f.notAfter, f.stamp = &pair, leaf.NotAfter, stamp
	f.mu.Unlock()
	return nil
}

// Changed reports whether either file differs from what was last loaded.
func (f *FileSource) Changed() bool {
	stamp, err := f.statFiles()
	if err != nil {
		return false // mid-replacement; try again on the next poll
	}
	f.mu.RLock()
	defer f.mu.RUnlock()
	return stamp != f.stamp
}

// Watch polls the files every interval until ctx ends and reloads them when
// they change. Errors are logged; the old certificate stays in use.
func (f *FileSource) Watch(ctx context.Context, interval time.Duration, log *slog.Logger) {
	if log == nil {
		log = slog.Default()
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if !f.Changed() {
			continue
		}
		if err := f.Reload(); err != nil {
			log.Warn("tls certificate reload failed; keeping the previous one", "err", err)
			continue
		}
		log.Info("tls certificate reloaded", "cert", f.certFile, "not_after", f.NotAfter())
	}
}

// GetCertificate serves the loaded pair.
func (f *FileSource) GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.cert, nil
}

// Hashes is nil: a file certificate is assumed to be CA-issued.
func (f *FileSource) Hashes() [][32]byte { return nil }

// NotAfter is the loaded certificate's expiry.
func (f *FileSource) NotAfter() time.Time {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.notAfter
}

func (f *FileSource) statFiles() (fileStamp, error) {
	c, err := os.Stat(f.certFile)
	if err != nil {
		return fileStamp{}, fmt.Errorf("certs: %w", err)
	}
	k, err := os.Stat(f.keyFile)
	if err != nil {
		return fileStamp{}, fmt.Errorf("certs: %w", err)
	}
	return fileStamp{certMod: c.ModTime().UnixNano(), keyMod: k.ModTime().UnixNano(), certSize: c.Size(), keySize: k.Size()}, nil
}
