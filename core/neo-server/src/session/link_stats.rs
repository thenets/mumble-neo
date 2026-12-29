//! One session's inbound voice counters (Go: `session/voicestats.go` and the
//! `dgRecv` counter of `conn`): datagrams received, frames lost to sequence
//! gaps and the byte rate, read by the state for `Pong` and `UserStats`.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

/// How far seq advances per voice frame: every frame is 20 ms and seq counts
/// 10 ms units (docs/protocol.md section 5).
const SEQ_PER_FRAME: i16 = 2;

/// The largest forward seq jump counted as loss (5 s of frames). A bigger
/// jump is a new talk spurt whose terminator was lost.
const MAX_SEQ_GAP: i16 = 500;

/// The time constant of the inbound byte-rate EWMA.
const RATE_TAU: Duration = Duration::from_secs(1);

#[derive(Default)]
struct Voice {
    /// `last` is valid (inside a talk spurt).
    have: bool,
    last: u16,
    lost: u32,
    /// Bytes per second, EWMA with the time constant `RATE_TAU`.
    rate: f64,
    at: Option<Instant>,
}

impl Voice {
    fn decay(&mut self, now: Instant) {
        if let Some(at) = self.at {
            match now.checked_duration_since(at) {
                Some(dt) if !dt.is_zero() => {
                    self.rate *= (-dt.as_secs_f64() / RATE_TAU.as_secs_f64()).exp();
                }
                _ => return, // never move the clock back
            }
        }
        self.at = Some(now);
    }

    fn add(&mut self, n: usize, now: Instant) {
        self.decay(now);
        self.rate += n as f64 / RATE_TAU.as_secs_f64();
    }
}

/// The counters; shared by the datagram reader, the fallback stream reader
/// and the state's `Conn::stats`.
#[derive(Default)]
pub struct LinkStats {
    datagrams: AtomicU32,
    voice: Mutex<Voice>,
}

impl LinkStats {
    /// Accounts one c->s voice datagram: the count, its bytes, and any
    /// frames missing between it and the previous one of the same talk
    /// spurt (u16 serial arithmetic). Late or duplicate datagrams are not
    /// counted either way; a terminator ends the spurt.
    pub fn datagram(&self, b: &[u8], now: Instant) {
        self.datagrams.fetch_add(1, Ordering::Relaxed);
        let mut v = self.voice.lock().unwrap();
        v.add(b.len(), now);
        if b.len() < 4 {
            return;
        }
        let seq = u16::from_be_bytes([b[2], b[3]]);
        if v.have {
            let d = seq.wrapping_sub(v.last) as i16;
            if d > SEQ_PER_FRAME && d <= MAX_SEQ_GAP {
                v.lost += ((d - 1) / SEQ_PER_FRAME) as u32;
                v.last = seq;
            } else if !(-MAX_SEQ_GAP..=0).contains(&d) {
                v.last = seq;
            }
        } else {
            v.last = seq;
        }
        v.have = b[0] & neo_wire::FLAG_TERMINATOR == 0;
    }

    /// Accounts a voice body that did not come as a datagram (fallback
    /// stream): the byte rate only, streams do not lose frames.
    pub fn bytes(&self, n: usize, now: Instant) {
        self.voice.lock().unwrap().add(n, now);
    }

    /// Datagrams received, frames lost so far and the current byte rate.
    pub fn snapshot(&self, now: Instant) -> (u32, u32, u32) {
        let mut v = self.voice.lock().unwrap();
        v.decay(now);
        let rate = v.rate.round().min(f64::from(u32::MAX)) as u32;
        (self.datagrams.load(Ordering::Relaxed), v.lost, rate)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dgram(seq: u16, end: bool) -> Vec<u8> {
        let flags = if end { neo_wire::FLAG_TERMINATOR } else { 0 };
        let mut b = vec![flags, 0];
        b.extend_from_slice(&seq.to_be_bytes());
        b.extend_from_slice(&[0; 46]);
        b
    }

    #[test]
    fn gaps_count_as_lost_frames_like_go() {
        let s = LinkStats::default();
        let t = Instant::now();
        for seq in [10u16, 12, 18, 16, 20] {
            s.datagram(&dgram(seq, false), t);
        }
        // 12 -> 18 misses 14 and 16; the late 16 is not counted again.
        assert_eq!(s.snapshot(t).1, 2);
        // A terminator ends the spurt: a jump after it is no loss.
        s.datagram(&dgram(22, true), t);
        s.datagram(&dgram(400, false), t);
        assert_eq!(s.snapshot(t).1, 2);
        // A jump beyond 5 s is a new spurt, not loss; seq wraps.
        s.datagram(&dgram(1500, false), t);
        s.datagram(&dgram(65534, false), t);
        s.datagram(&dgram(2, false), t);
        let (n, lost, _) = s.snapshot(t);
        assert_eq!((n, lost), (10, 3));
    }

    #[test]
    fn the_rate_decays_with_a_one_second_constant() {
        let s = LinkStats::default();
        let t = Instant::now();
        s.bytes(1000, t);
        assert_eq!(s.snapshot(t).2, 1000);
        let r = s.snapshot(t + Duration::from_secs(1)).2;
        assert_eq!(r, (1000.0 * (-1f64).exp()).round() as u32);
        // The clock never moves back.
        assert_eq!(s.snapshot(t).2, r);
    }
}
