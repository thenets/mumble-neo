//! Token buckets (Go: `server/internal/ratelimit`): `rate` events per second
//! with bursts of `burst`, refilled by the clock the caller passes in.

use std::time::Instant;

/// One session's limit for one kind of request. Not shared between threads.
#[derive(Debug)]
pub struct Bucket {
    rate: f64,
    burst: f64,
    tokens: f64,
    last: Option<Instant>,
}

impl Bucket {
    /// A full bucket.
    pub fn new(rate: f64, burst: u32) -> Bucket {
        Bucket {
            rate,
            burst: f64::from(burst),
            tokens: f64::from(burst),
            last: None,
        }
    }

    /// Takes one token at `now` when there is one.
    pub fn allow(&mut self, now: Instant) -> bool {
        self.allow_n(now, 1)
    }

    /// Takes `n` tokens at `now` when there are that many.
    pub fn allow_n(&mut self, now: Instant, n: u32) -> bool {
        self.refill(now);
        let n = f64::from(n);
        if self.tokens < n {
            return false;
        }
        self.tokens -= n;
        true
    }

    /// Changes the rate and burst; the tokens stay (capped at the new burst).
    pub fn set_limit(&mut self, now: Instant, rate: f64, burst: u32) {
        self.refill(now);
        self.rate = rate;
        self.burst = f64::from(burst);
        self.tokens = self.tokens.min(self.burst);
    }

    /// The rate and burst now in force.
    pub fn limit(&self) -> (f64, u32) {
        (self.rate, self.burst as u32)
    }

    fn refill(&mut self, now: Instant) {
        let Some(last) = self.last else {
            self.last = Some(now);
            return;
        };
        if now > last {
            let dt = now.duration_since(last).as_secs_f64();
            self.tokens = (self.tokens + dt * self.rate).min(self.burst);
            self.last = Some(now);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_bucket_allows_its_burst_then_refills_at_its_rate() {
        let t0 = Instant::now();
        let mut b = Bucket::new(1.0, 3);
        assert!((0..3).all(|_| b.allow(t0)));
        assert!(!b.allow(t0));
        assert!(!b.allow(t0 + Duration::from_millis(900)));
        assert!(b.allow(t0 + Duration::from_millis(1100)));
        assert!(!b.allow(t0 + Duration::from_millis(1200)));
        // Never above the burst.
        let later = t0 + Duration::from_secs(100);
        assert!((0..3).all(|_| b.allow(later)));
        assert!(!b.allow(later));
    }

    #[test]
    fn a_new_limit_keeps_the_tokens_up_to_the_new_burst() {
        let t0 = Instant::now();
        let mut b = Bucket::new(1.0, 5);
        b.set_limit(t0, 2.0, 2);
        assert!(b.allow(t0) && b.allow(t0) && !b.allow(t0));
        assert_eq!(b.limit(), (2.0, 2));
    }
}
