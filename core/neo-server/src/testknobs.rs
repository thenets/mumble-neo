//! Test-only transport knobs: the settings the Go server's tests change
//! in-process (`transport.Options` and the classic gateway's connect rate)
//! and that have no command-line flag in Go, so none here either.
//!
//! The integration suite (`server/test/integration` with `NEO_SERVER_BIN`,
//! `server/internal/neotest/binary.go`) runs this binary as a child and needs
//! them: every test client dials from 127.0.0.1, so the per-IP connect rates
//! must be lifted, and some tests shorten the idle timeout or tighten the
//! rate and the unauthenticated cap.
//!
//! A production server must not weaken its limits by accident, through a
//! stray variable in its environment. So the `NEO_TEST_*` values are read
//! only when `NEO_TEST_KNOBS=1` is set as well; each one in effect is logged
//! at WARN at the start. Without `NEO_TEST_KNOBS=1` a set `NEO_TEST_*`
//! variable changes nothing and is named in a WARN line. A value that does
//! not parse stops the start (exit 1), like a bad flag value.

use std::time::Duration;

/// Must be `1` for any other variable here to be read.
pub const ENABLE: &str = "NEO_TEST_KNOBS";
/// New WebTransport and relay sessions per second per client IP (decimal).
pub const CONNECT_RATE: &str = "NEO_TEST_CONNECT_RATE";
/// Their burst.
pub const CONNECT_BURST: &str = "NEO_TEST_CONNECT_BURST";
/// Sessions still in their handshake, at most.
pub const MAX_UNAUTHENTICATED: &str = "NEO_TEST_MAX_UNAUTHENTICATED";
/// The QUIC and relay idle timeout (a Go duration: "2s", "500ms").
pub const IDLE_TIMEOUT: &str = "NEO_TEST_IDLE_TIMEOUT";
/// The QUIC keepalive and the relay PING interval (a Go duration).
pub const KEEP_ALIVE: &str = "NEO_TEST_KEEP_ALIVE";
/// New classic TLS connections per second per client IP.
pub const CLASSIC_CONNECT_RATE: &str = "NEO_TEST_CLASSIC_CONNECT_RATE";
/// Their burst.
pub const CLASSIC_CONNECT_BURST: &str = "NEO_TEST_CLASSIC_CONNECT_BURST";

const ALL: [&str; 7] = [
    CONNECT_RATE,
    CONNECT_BURST,
    MAX_UNAUTHENTICATED,
    IDLE_TIMEOUT,
    KEEP_ALIVE,
    CLASSIC_CONNECT_RATE,
    CLASSIC_CONNECT_BURST,
];

/// The knobs read from the environment. `None` keeps the production value.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Knobs {
    pub connect_rate: Option<f64>,
    pub connect_burst: Option<u32>,
    pub max_unauthenticated: Option<i64>,
    pub idle_timeout: Option<Duration>,
    pub keep_alive: Option<Duration>,
    pub classic_connect_rate: Option<f64>,
    pub classic_connect_burst: Option<u32>,
    /// `NEO_TEST_*` variables that are set but were not read, because
    /// `NEO_TEST_KNOBS=1` is not.
    pub ignored: Vec<&'static str>,
    /// `NAME=value` of each knob in effect, for the start's WARN line.
    pub applied: Vec<String>,
}

fn rate(name: &str, v: &str) -> Result<f64, String> {
    match v.trim().parse::<f64>() {
        Ok(r) if r.is_finite() && r > 0.0 => Ok(r),
        _ => Err(format!("{name}={v:?}: want a rate above 0")),
    }
}

fn count(name: &str, v: &str) -> Result<u32, String> {
    match v.trim().parse::<u32>() {
        Ok(n) if n > 0 => Ok(n),
        _ => Err(format!("{name}={v:?}: want a whole number above 0")),
    }
}

fn duration(name: &str, v: &str) -> Result<Duration, String> {
    match crate::config::parse_duration(v.trim()) {
        Ok(d) if !d.is_zero() => Ok(d),
        Ok(_) => Err(format!("{name}={v:?}: want a duration above 0")),
        Err(e) => Err(format!("{name}={v:?}: {e}")),
    }
}

/// Reads the knobs through `env` (`std::env::var`, or a map in tests).
pub fn read(env: &dyn Fn(&str) -> Option<String>) -> Result<Knobs, String> {
    let mut k = Knobs::default();
    if env(ENABLE).as_deref() != Some("1") {
        k.ignored = ALL.into_iter().filter(|n| env(n).is_some()).collect();
        return Ok(k);
    }
    let get = |name: &'static str, applied: &mut Vec<String>| {
        let v = env(name)?;
        applied.push(format!("{name}={v}"));
        Some(v)
    };
    let mut ap = Vec::new();
    if let Some(v) = get(CONNECT_RATE, &mut ap) {
        k.connect_rate = Some(rate(CONNECT_RATE, &v)?);
    }
    if let Some(v) = get(CONNECT_BURST, &mut ap) {
        k.connect_burst = Some(count(CONNECT_BURST, &v)?);
    }
    if let Some(v) = get(MAX_UNAUTHENTICATED, &mut ap) {
        k.max_unauthenticated = Some(i64::from(count(MAX_UNAUTHENTICATED, &v)?));
    }
    if let Some(v) = get(IDLE_TIMEOUT, &mut ap) {
        k.idle_timeout = Some(duration(IDLE_TIMEOUT, &v)?);
    }
    if let Some(v) = get(KEEP_ALIVE, &mut ap) {
        k.keep_alive = Some(duration(KEEP_ALIVE, &v)?);
    }
    if let Some(v) = get(CLASSIC_CONNECT_RATE, &mut ap) {
        k.classic_connect_rate = Some(rate(CLASSIC_CONNECT_RATE, &v)?);
    }
    if let Some(v) = get(CLASSIC_CONNECT_BURST, &mut ap) {
        k.classic_connect_burst = Some(count(CLASSIC_CONNECT_BURST, &v)?);
    }
    k.applied = ap;
    Ok(k)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn nothing_is_read_without_the_enable_variable() {
        for on in [None, Some("0"), Some("true"), Some("")] {
            let mut pairs = vec![(CONNECT_RATE, "1e6"), (IDLE_TIMEOUT, "1s")];
            if let Some(v) = on {
                pairs.push((ENABLE, v));
            }
            let k = read(&env(&pairs)).unwrap();
            assert_eq!(k.connect_rate, None, "{on:?}");
            assert_eq!(k.idle_timeout, None, "{on:?}");
            assert!(k.applied.is_empty());
            assert_eq!(k.ignored, vec![CONNECT_RATE, IDLE_TIMEOUT]);
        }
        // Not even a bad value is looked at.
        assert!(read(&env(&[(CONNECT_RATE, "fast")])).is_ok());
        assert_eq!(read(&env(&[])).unwrap(), Knobs::default());
    }

    #[test]
    fn every_knob_is_read_when_enabled() {
        let k = read(&env(&[
            (ENABLE, "1"),
            (CONNECT_RATE, "1e+06"),
            (CONNECT_BURST, "1000000"),
            (MAX_UNAUTHENTICATED, "1"),
            (IDLE_TIMEOUT, "2s"),
            (KEEP_ALIVE, "1s"),
            (CLASSIC_CONNECT_RATE, "0.001"),
            (CLASSIC_CONNECT_BURST, "2"),
        ]))
        .unwrap();
        assert_eq!(k.connect_rate, Some(1e6));
        assert_eq!(k.connect_burst, Some(1_000_000));
        assert_eq!(k.max_unauthenticated, Some(1));
        assert_eq!(k.idle_timeout, Some(Duration::from_secs(2)));
        assert_eq!(k.keep_alive, Some(Duration::from_secs(1)));
        assert_eq!(k.classic_connect_rate, Some(0.001));
        assert_eq!(k.classic_connect_burst, Some(2));
        assert!(k.ignored.is_empty());
        assert_eq!(k.applied.len(), 7);
        assert_eq!(k.applied[3], "NEO_TEST_IDLE_TIMEOUT=2s");
        // Enabled with nothing set: production values.
        let k = read(&env(&[(ENABLE, "1")])).unwrap();
        assert_eq!(k, Knobs::default());
    }

    #[test]
    fn a_bad_value_is_an_error() {
        for (name, v) in [
            (CONNECT_RATE, "0"),
            (CONNECT_RATE, "-1"),
            (CONNECT_RATE, "NaN"),
            (CONNECT_RATE, "inf"),
            (CONNECT_BURST, "0"),
            (CONNECT_BURST, "1.5"),
            (MAX_UNAUTHENTICATED, "-1"),
            (IDLE_TIMEOUT, "0"),
            (IDLE_TIMEOUT, "2"),
            (KEEP_ALIVE, "-1s"),
            (CLASSIC_CONNECT_BURST, "x"),
        ] {
            let e = read(&env(&[(ENABLE, "1"), (name, v)])).unwrap_err();
            assert!(e.starts_with(&format!("{name}=")), "{e}");
        }
    }
}
