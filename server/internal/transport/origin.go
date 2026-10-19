package transport

import (
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"
)

// OriginPolicy returns an Options.CheckOrigin function. An Origin is accepted
// when:
//   - allowAny is set (development only; logged as a warning once here), or
//   - it is https://<authority>, the same host and port the client dialled
//     (default ports normalised, case-insensitive), or
//   - it equals one of allowed (scheme://host[:port], compared the same way).
//
// A request without an Origin header is accepted: browsers always send one on
// a WebTransport CONNECT, so its absence means a non-browser client, which
// cross-site request forgery does not concern.
func OriginPolicy(allowed []string, allowAny bool, log *slog.Logger) func(origin string, r *http.Request) bool {
	if allowAny {
		if log == nil {
			log = slog.Default()
		}
		log.Warn("-allow-any-origin: any web page may open WebTransport sessions to this server; use only for development")
		return func(string, *http.Request) bool { return true }
	}
	set := make(map[string]bool, len(allowed))
	for _, a := range allowed {
		if n, ok := normalizeOrigin(a); ok {
			set[n] = true
		}
	}
	return func(origin string, r *http.Request) bool {
		if origin == "" {
			return true
		}
		n, ok := normalizeOrigin(origin)
		if !ok {
			return false
		}
		if set[n] {
			return true
		}
		return n == "https://"+normalizeHostPort(r.Host, "https")
	}
}

// normalizeOrigin lower-cases an origin and drops a default port, so
// "HTTPS://Example.com:443" and "https://example.com" compare equal.
func normalizeOrigin(o string) (string, bool) {
	u, err := url.Parse(strings.TrimRight(o, "/"))
	if err != nil || u.Scheme == "" || u.Host == "" || u.Path != "" {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	return scheme + "://" + normalizeHostPort(u.Host, scheme), true
}

func normalizeHostPort(hostport, scheme string) string {
	hostport = strings.ToLower(hostport)
	host, port, err := net.SplitHostPort(hostport)
	if err != nil {
		return hostport // no port
	}
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		if strings.Contains(host, ":") {
			return "[" + host + "]"
		}
		return host
	}
	return hostport
}

// ipLimiter is a per-IP token bucket for CONNECT requests, with its own idle
// sweep. It predates internal/ratelimit (whose Keyed limiter does the same
// job) and is kept local to avoid a dependency from transport on ratelimit.
type ipLimiter struct {
	rate  float64
	burst float64

	mu        sync.Mutex
	buckets   map[netip.Addr]*ipBucket
	lastSweep time.Time
}

type ipBucket struct {
	tokens float64
	last   time.Time
}

func newIPLimiter(rate float64, burst int) *ipLimiter {
	return &ipLimiter{rate: rate, burst: float64(burst), buckets: map[netip.Addr]*ipBucket{}}
}

func (l *ipLimiter) allow(ip netip.Addr, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	// Evict full buckets now and then; a full bucket carries no state.
	if now.Sub(l.lastSweep) > time.Minute {
		l.lastSweep = now
		for k, b := range l.buckets {
			if b.tokens+now.Sub(b.last).Seconds()*l.rate >= l.burst {
				delete(l.buckets, k)
			}
		}
	}
	b := l.buckets[ip]
	if b == nil {
		b = &ipBucket{tokens: l.burst, last: now}
		l.buckets[ip] = b
	}
	b.tokens = min(l.burst, b.tokens+now.Sub(b.last).Seconds()*l.rate)
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}
