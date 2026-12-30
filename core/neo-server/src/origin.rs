//! The admission checks that come before a WebTransport CONNECT is accepted
//! (Go: `server/internal/transport/origin.go`): the Origin policy and the
//! per-IP connection rate.

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Which `Origin` a CONNECT may carry. Accepted when
///   - `allow_any` is set (development only), or
///   - there is none: browsers always send one on a WebTransport CONNECT, so
///     its absence means a non-browser client, which cross-site request
///     forgery does not concern, or
///   - it is `https://<authority>`, the host and port the client dialled
///     (default ports dropped, case-insensitive), or
///   - it equals one of `allowed` (`scheme://host[:port]`, compared the same
///     way).
#[derive(Debug, Clone, Default)]
pub struct OriginPolicy {
    allowed: HashSet<String>,
    allow_any: bool,
}

impl OriginPolicy {
    pub fn new(allowed: &[String], allow_any: bool) -> OriginPolicy {
        OriginPolicy {
            allowed: allowed.iter().filter_map(|a| normalize_origin(a)).collect(),
            allow_any,
        }
    }

    pub fn allow_any(&self) -> bool {
        self.allow_any
    }

    /// `origin` is the Origin header ("" when absent), `authority` the
    /// CONNECT's `:authority`.
    pub fn check(&self, origin: &str, authority: &str) -> bool {
        if self.allow_any || origin.is_empty() {
            return true;
        }
        let Some(n) = normalize_origin(origin) else {
            return false;
        };
        self.allowed.contains(&n)
            || n == format!("https://{}", normalize_host_port(authority, "https"))
    }
}

/// Lower-cases an origin and drops a default port, so `HTTPS://Example.com:443`
/// and `https://example.com` compare equal. `None` for anything that is not
/// `scheme://host[:port]`.
pub fn normalize_origin(o: &str) -> Option<String> {
    let o = o.trim_end_matches('/');
    let (scheme, rest) = o.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        || rest.is_empty()
        || rest.contains(['/', '?', '#', '@', ' '])
    {
        return None;
    }
    let scheme = scheme.to_ascii_lowercase();
    let hp = normalize_host_port(rest, &scheme);
    Some(format!("{scheme}://{hp}"))
}

/// Lower-cases `host[:port]` and drops the port when it is the scheme's
/// default (443 for https, 80 for http). IPv6 hosts keep their brackets.
pub fn normalize_host_port(hostport: &str, scheme: &str) -> String {
    let hp = hostport.to_ascii_lowercase();
    let (host, port) = if let Some(rest) = hp.strip_prefix('[') {
        match rest.split_once("]:") {
            Some((h, p)) => (format!("[{h}]"), p.to_string()),
            None => return hp,
        }
    } else {
        match hp.rsplit_once(':') {
            Some((h, p)) if !h.contains(':') => (h.to_string(), p.to_string()),
            _ => return hp,
        }
    };
    if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
        host
    } else {
        format!("{host}:{port}")
    }
}

/// The checks a CONNECT passes before a session is accepted, with the state
/// they share: WebTransport and the WebSocket relay take one `Admission`, so
/// the per-IP rate and the cap on sessions still in their handshake count both
/// kinds together (docs/protocol.md section 2).
pub struct Admission {
    origin: OriginPolicy,
    limiter: IpLimiter,
    max_unauth: i64,
    unauth: std::sync::atomic::AtomicI64,
}

impl Admission {
    pub fn new(origin: OriginPolicy, rate: f64, burst: u32, max_unauthenticated: i64) -> Admission {
        Admission {
            origin,
            limiter: IpLimiter::new(rate, burst),
            max_unauth: max_unauthenticated,
            unauth: std::sync::atomic::AtomicI64::new(0),
        }
    }

    pub fn check_origin(&self, origin: &str, authority: &str) -> bool {
        self.origin.check(origin, authority)
    }

    pub fn allow_any_origin(&self) -> bool {
        self.origin.allow_any()
    }

    /// Takes a token from the client address's bucket.
    pub fn allow(&self, ip: IpAddr) -> bool {
        self.limiter.allow(ip, Instant::now())
    }

    /// Takes a slot for a session that has not finished its handshake.
    pub fn reserve(&self) -> bool {
        use std::sync::atomic::Ordering::SeqCst;
        let mut n = self.unauth.load(SeqCst);
        loop {
            if n >= self.max_unauth {
                return false;
            }
            match self.unauth.compare_exchange(n, n + 1, SeqCst, SeqCst) {
                Ok(_) => return true,
                Err(cur) => n = cur,
            }
        }
    }

    /// Gives a slot back (each reserved one exactly once).
    pub fn release(&self) {
        self.unauth
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn unauthenticated(&self) -> usize {
        self.unauth.load(std::sync::atomic::Ordering::SeqCst).max(0) as usize
    }

    pub fn max_unauthenticated(&self) -> i64 {
        self.max_unauth
    }
}

/// A per-IP token bucket for CONNECT requests, with its own idle sweep.
pub struct IpLimiter {
    rate: f64,
    burst: f64,
    inner: Mutex<LimiterState>,
}

struct LimiterState {
    buckets: HashMap<IpAddr, (f64, Instant)>,
    last_sweep: Option<Instant>,
}

impl IpLimiter {
    pub fn new(rate: f64, burst: u32) -> IpLimiter {
        IpLimiter {
            rate,
            burst: f64::from(burst),
            inner: Mutex::new(LimiterState {
                buckets: HashMap::new(),
                last_sweep: None,
            }),
        }
    }

    pub fn allow(&self, ip: IpAddr, now: Instant) -> bool {
        let mut st = self.inner.lock().unwrap();
        // Evict full buckets now and then: a full bucket carries no state.
        if st
            .last_sweep
            .is_none_or(|t| now.duration_since(t) > Duration::from_secs(60))
        {
            st.last_sweep = Some(now);
            let (rate, burst) = (self.rate, self.burst);
            st.buckets.retain(|_, (tokens, last)| {
                *tokens + now.duration_since(*last).as_secs_f64() * rate < burst
            });
        }
        let b = st.buckets.entry(ip).or_insert((self.burst, now));
        // Callers read the clock before taking the lock, so a call can arrive
        // with an instant older than the bucket's: it refills nothing and
        // leaves the bucket's time alone. Moving the time back would refill
        // the same interval twice on the next call and admit too many.
        let now = now.max(b.1);
        b.0 = (b.0 + now.duration_since(b.1).as_secs_f64() * self.rate).min(self.burst);
        b.1 = now;
        if b.0 < 1.0 {
            return false;
        }
        b.0 -= 1.0;
        true
    }

    #[cfg(test)]
    fn tracked(&self) -> usize {
        self.inner.lock().unwrap().buckets.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(allowed: &[&str], any: bool) -> OriginPolicy {
        OriginPolicy::new(
            &allowed.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            any,
        )
    }

    #[test]
    fn same_host_origin_is_accepted_default_ports_and_case_normalised() {
        let pol = p(&[], false);
        assert!(pol.check("https://voice.example.com", "voice.example.com:443"));
        assert!(pol.check("HTTPS://Voice.Example.com:443", "voice.example.com"));
        assert!(pol.check("https://voice.example.com:8443", "VOICE.example.com:8443"));
        assert!(pol.check("https://[::1]:8443", "[::1]:8443"));
        assert!(pol.check("https://[::1]", "[::1]:443"));
    }

    #[test]
    fn other_origins_are_refused() {
        let pol = p(&[], false);
        assert!(!pol.check("https://evil.example", "voice.example.com:443"));
        assert!(!pol.check("https://voice.example.com:8443", "voice.example.com:443"));
        // Only https is the same origin of a secure context; http is not.
        assert!(!pol.check("http://voice.example.com", "voice.example.com:80"));
        assert!(!pol.check("null", "voice.example.com"));
        assert!(!pol.check("https://voice.example.com/path", "voice.example.com"));
        assert!(!pol.check("https://user@voice.example.com", "voice.example.com"));
        assert!(!pol.check("garbage", "voice.example.com"));
    }

    #[test]
    fn no_origin_header_is_accepted() {
        assert!(p(&[], false).check("", "voice.example.com"));
    }

    #[test]
    fn the_allow_list_and_allow_any() {
        let pol = p(
            &["https://app.example.org", "HTTP://Dev.Example.org:80/"],
            false,
        );
        assert!(pol.check("https://app.example.org:443", "voice.example.com"));
        assert!(pol.check("http://dev.example.org", "voice.example.com"));
        assert!(!pol.check("https://other.example.org", "voice.example.com"));
        let any = p(&[], true);
        assert!(any.allow_any() && any.check("https://evil.example", "voice.example.com"));
        // An unusable list entry is dropped, not turned into a wildcard.
        assert!(!p(&["*", ""], false).check("https://evil.example", "x"));
    }

    #[test]
    fn limiter_burst_refill_and_sweep() {
        let l = IpLimiter::new(2.0, 3);
        let a: IpAddr = "192.0.2.1".parse().unwrap();
        let b: IpAddr = "192.0.2.2".parse().unwrap();
        let t0 = Instant::now();
        assert!([(); 3].iter().all(|_| l.allow(a, t0)));
        assert!(!l.allow(a, t0), "the burst is spent");
        assert!(l.allow(b, t0), "another address has its own bucket");
        assert!(!l.allow(a, t0 + Duration::from_millis(400)));
        assert!(
            l.allow(a, t0 + Duration::from_millis(600)),
            "0.5 s per token"
        );
        assert_eq!(l.tracked(), 2);
        // After a quiet minute both are full again and are dropped.
        assert!(l.allow(b, t0 + Duration::from_secs(120)));
        assert_eq!(l.tracked(), 1);
    }

    /// Concurrent callers read the clock before the lock, so the instants can
    /// reach the bucket out of order. A late, older instant must not refill
    /// an interval twice.
    #[test]
    fn an_older_instant_does_not_refill_twice() {
        let l = IpLimiter::new(2.0, 3);
        let a: IpAddr = "192.0.2.1".parse().unwrap();
        let t0 = Instant::now();
        let at = |ms| t0 + Duration::from_millis(ms);
        assert!([(); 3].iter().all(|_| l.allow(a, t0)));
        assert!(l.allow(a, at(500)), "one token after 0.5 s");
        // A caller that read the clock at 100 ms gets the lock now.
        assert!(!l.allow(a, at(100)), "the bucket is empty");
        // 700 ms: 0.2 s since the last refill, 0.4 of a token.
        assert!(
            !l.allow(a, at(700)),
            "the 100..500 ms interval refilled twice"
        );
        assert!(l.allow(a, at(1000)), "a full token at 1 s");
    }
}
