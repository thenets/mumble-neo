//! Go: normaliser_test.go and helpers_test.go. The tests make real Opus with
//! the same libopus: a 440 Hz tone encoded the way classic clients send it
//! (10, 20, 40, 60 ms; SILK at low bitrates, hybrid or CELT at high ones;
//! single and multi-frame packets).
//!
//! Not ported: TestStackHeadroom (it measures the WebAssembly module's
//! stack; native libopus runs on the thread's stack) and the benchmarks.

use std::time::Duration;

use super::libopus::*;
use super::packet::{Parsed, frame_samples, parse};
use super::*;
use crate::opus;

const TEST_RATE: usize = 48000;

/// `n` samples per channel of a sine at `freq` Hz, starting at sample
/// `offset`, interleaved over `channels`.
fn tone(freq: f64, offset: usize, n: usize, channels: usize) -> Vec<i16> {
    let mut pcm = Vec::with_capacity(n * channels);
    for i in 0..n {
        let v = (0.3
            * 32767.0
            * (2.0 * std::f64::consts::PI * freq * (offset + i) as f64 / TEST_RATE as f64).sin())
            as i16;
        for _ in 0..channels {
            pcm.push(v);
        }
    }
    pcm
}

#[derive(Clone, Copy)]
struct EncConfig {
    channels: usize,
    bitrate: i32,
    application: i32,
    vbr: bool,
    /// 0: libopus decides.
    bandwidth: i32,
    fec: bool,
}

impl Default for EncConfig {
    fn default() -> EncConfig {
        EncConfig {
            channels: 1,
            bitrate: 0,
            application: APP_VOIP,
            vbr: false,
            bandwidth: 0,
            fec: false,
        }
    }
}

fn cfg(bitrate: i32) -> EncConfig {
    EncConfig {
        bitrate,
        ..Default::default()
    }
}

/// A test encoder and a mono decoder.
struct TestCodec {
    enc: Encoder,
    dec: Decoder,
    channels: usize,
}

impl TestCodec {
    fn new(c: EncConfig) -> TestCodec {
        let mut enc = Encoder::new(c.channels, c.application).unwrap();
        enc.ctl(CTL_SET_BITRATE, c.bitrate).unwrap();
        enc.ctl(CTL_SET_VBR, i32::from(c.vbr)).unwrap();
        if c.bandwidth != 0 {
            enc.ctl(CTL_SET_BANDWIDTH, c.bandwidth).unwrap();
        }
        if c.fec {
            enc.ctl(CTL_SET_INBAND_FEC, 1).unwrap();
            enc.ctl(CTL_SET_PACKET_LOSS_PERC, 20).unwrap();
        }
        TestCodec {
            enc,
            dec: Decoder::new(1).unwrap(),
            channels: c.channels,
        }
    }

    fn encode(&mut self, pcm: &[i16]) -> Vec<u8> {
        let mut p = Vec::new();
        self.enc.encode(pcm, &mut p).unwrap();
        p
    }

    /// `ms`-long packets of a 440 Hz tone, `total` samples per channel.
    fn stream(&mut self, ms: usize, total: usize) -> Vec<Vec<u8>> {
        let n = ms * TEST_RATE / 1000;
        let mut out = Vec::new();
        let mut off = 0;
        while off + n <= total {
            let pcm = tone(440.0, off, n, self.channels);
            out.push(self.encode(&pcm));
            off += n;
        }
        out
    }

    /// Decodes a packet to mono with the codec's decoder (which follows the
    /// stream it is given).
    fn decode(&mut self, p: &[u8]) -> Vec<i16> {
        let mut pcm = Vec::new();
        self.dec
            .decode(&mut pcm, Some(p), MAX_FRAME_SAMPLES, false)
            .unwrap_or_else(|e| panic!("decode {} bytes (toc {:#x}): {e}", p.len(), p[0]));
        pcm
    }
}

/// What a neo receiver checks about a packet: one 20 ms Opus packet of at
/// most 1275 bytes (crate::opus::duration, the rule web/src/audio/opusToc.ts
/// applies), mono, which libopus decodes to exactly 960 samples. Returns
/// the decoded audio.
fn check_voice(c: &mut TestCodec, p: &[u8]) -> Vec<i16> {
    assert_eq!(
        opus::duration(p),
        Ok(Duration::from_millis(20)),
        "output packet duration (toc {:#x}, {} bytes)",
        p[0],
        p.len()
    );
    assert!(
        p.len() <= opus::MAX_PACKET_BYTES,
        "output packet of {} bytes",
        p.len()
    );
    assert_eq!(p[0] & 0x4, 0, "stereo output packet (toc {:#x})", p[0]);
    let pcm = c.decode(p);
    assert_eq!(
        pcm.len(),
        FRAME_SAMPLES_20,
        "output packet decodes to {} samples",
        pcm.len()
    );
    pcm
}

/// Fits a sine at `freq` to `pcm` (by least squares over the middle, away
/// from codec start-up and padding) and returns the signal to residual
/// ratio in dB, and the dominant frequency in 10 Hz steps from 100 to 4000.
fn tone_quality(pcm: &[i16], freq: f64) -> (f64, f64) {
    let (lo, hi) = (pcm.len() / 5, pcm.len() * 4 / 5);
    let x: Vec<f64> = pcm[lo..hi].iter().map(|&v| f64::from(v)).collect();
    let rate = TEST_RATE as f64;
    // Goertzel: the power at f without a sine per sample.
    let power = |f: f64| {
        let k = 2.0 * (2.0 * std::f64::consts::PI * f / rate).cos();
        let (mut s1, mut s2) = (0.0, 0.0);
        for &v in &x {
            (s1, s2) = (v + k * s1 - s2, s1);
        }
        s1 * s1 + s2 * s2 - k * s1 * s2
    };
    let (mut best, mut dominant) = (0.0, 0.0);
    let mut f = 100.0;
    while f <= 4000.0 {
        let p = power(f);
        if p > best {
            (best, dominant) = (p, f);
        }
        f += 10.0;
    }
    let phase = |i: usize| 2.0 * std::f64::consts::PI * freq * (lo + i) as f64 / rate;
    let (mut a, mut b) = (0.0, 0.0);
    for (i, &v) in x.iter().enumerate() {
        a += v * phase(i).sin();
        b += v * phase(i).cos();
    }
    let n = x.len() as f64;
    (a, b) = (2.0 * a / n, 2.0 * b / n);
    let (mut sig, mut res) = (0.0, 0.0);
    for (i, &v) in x.iter().enumerate() {
        let fit = a * phase(i).sin() + b * phase(i).cos();
        sig += fit * fit;
        res += (v - fit) * (v - fit);
    }
    (10.0 * (sig / f64::max(res, 1e-9)).log10(), dominant)
}

// Multi-frame packets (RFC 6716 section 3.2), built from code-0 packets of
// one configuration.

/// The one frame of a single-frame packet (code 0, or code 3 with one frame
/// and padding, as libopus's constant bitrate SILK makes).
fn frame_of(p: &[u8]) -> Vec<u8> {
    let mut pp = Parsed::default();
    assert!(
        parse(p, &mut pp).is_ok() && pp.frames.len() == 1,
        "not a single-frame packet"
    );
    p[pp.frames[0].clone()].to_vec()
}

/// Panics unless every packet has the same TOC configuration and channel
/// count, as frames of one packet must.
fn same_config(ps: &[&[u8]]) {
    for p in ps {
        assert_eq!(
            p[0] & !3,
            ps[0][0] & !3,
            "frames of different configurations"
        );
    }
}

fn code1(a: &[u8], b: &[u8]) -> Vec<u8> {
    same_config(&[a, b]);
    let (fa, fb) = (frame_of(a), frame_of(b));
    assert_eq!(fa.len(), fb.len(), "code 1 needs equal frames");
    let mut p = vec![a[0] & !0x3 | 1];
    p.extend_from_slice(&fa);
    p.extend_from_slice(&fb);
    p
}

fn append_length(p: &mut Vec<u8>, n: usize) {
    if n < 252 {
        p.push(n as u8);
    } else {
        p.push((252 + (n - 252) % 4) as u8);
        p.push(((n - 252 - (n - 252) % 4) / 4) as u8);
    }
}

fn code2(a: &[u8], b: &[u8]) -> Vec<u8> {
    same_config(&[a, b]);
    let (fa, fb) = (frame_of(a), frame_of(b));
    let mut p = vec![a[0] & !0x3 | 2];
    append_length(&mut p, fa.len());
    p.extend_from_slice(&fa);
    p.extend_from_slice(&fb);
    p
}

/// Packs `frames` (single-frame packets) with VBR lengths when `vbr`, and
/// `pad` bytes of padding.
fn code3(frames: &[Vec<u8>], vbr: bool, pad: usize) -> Vec<u8> {
    let mut ch = frames.len() as u8;
    if vbr {
        ch |= 0x80;
    }
    if pad > 0 {
        ch |= 0x40;
    }
    let refs: Vec<&[u8]> = frames.iter().map(|f| &f[..]).collect();
    same_config(&refs);
    let mut p = vec![frames[0][0] & !0x3 | 3, ch];
    if pad > 0 {
        let mut left = pad;
        while left >= 255 {
            p.push(255);
            left -= 254;
        }
        p.push(left as u8);
    }
    if vbr {
        for f in &frames[..frames.len() - 1] {
            append_length(&mut p, frame_of(f).len());
        }
    }
    for f in frames {
        p.extend_from_slice(&frame_of(f));
    }
    p.extend(std::iter::repeat_n(0, pad));
    p
}

/// Pushes packets with Mumble sequence numbers and collects the output.
struct Feeder {
    n: Normaliser,
    seq: u64,
    out: Vec<Vec<u8>>,
}

impl Feeder {
    fn new(bitrate: i32) -> Feeder {
        Feeder {
            n: Normaliser::new(bitrate).unwrap(),
            seq: 0,
            out: Vec::new(),
        }
    }

    /// Sends `p` at the current sequence number, then advances it by
    /// `units`.
    fn push(&mut self, p: &[u8], units: u64) {
        let seq = self.seq;
        self.n
            .push(p, seq, &mut self.out)
            .unwrap_or_else(|e| panic!("push at {seq}: {e}"));
        self.seq += units;
    }

    fn end(&mut self) {
        self.n.end(&mut self.out);
    }

    /// Checks every output packet and decodes the whole stream.
    fn decode_all(&self) -> Vec<i16> {
        let mut r = TestCodec::new(cfg(16000));
        self.out
            .iter()
            .flat_map(|p| check_voice(&mut r, p))
            .collect()
    }
}

fn check_tone(pcm: &[i16], min_snr: f64, what: &str) {
    let (snr, dom) = tone_quality(pcm, 440.0);
    eprintln!("{what}: dominant {dom} Hz, SNR {snr:.2} dB");
    assert!(
        dom == 440.0 && snr >= min_snr,
        "{what}: decoded tone: dominant {dom} Hz, SNR {snr:.1} dB (want 440 Hz, >= {min_snr} dB)"
    );
}

/// The number of 20 ms output packets `samples` of input should make:
/// rounded up, as end pads the last one.
fn frames20(samples: usize) -> usize {
    samples.div_ceil(FRAME_SAMPLES_20)
}

#[test]
fn packet_sizes() {
    for ms in [10usize, 20, 40, 60] {
        for c in [
            EncConfig {
                bitrate: 16000,
                bandwidth: BANDWIDTH_WIDEBAND,
                ..Default::default()
            }, // SILK
            cfg(64000), // hybrid or CELT
        ] {
            let name = format!("{ms}ms_{}k", c.bitrate / 1000);
            let input = TestCodec::new(c).stream(ms, TEST_RATE);
            let mut f = Feeder::new(40000);
            let mut want = Stats::default();
            for p in &input {
                let s = frame_samples(p[0]);
                if ms == 20 {
                    want.passed += 1;
                } else if s == FRAME_SAMPLES_20 {
                    want.split += 1;
                } else {
                    want.decoded += 1;
                }
                f.push(p, (ms / 10) as u64);
            }
            f.end();
            let total = input.len() * ms * 48;
            assert_eq!(f.out.len(), frames20(total), "{name}: output packets");
            let st = f.n.stats();
            assert!(
                st.passed == want.passed && st.split == want.split && st.decoded == want.decoded,
                "{name} (toc {:#x}): stats {st:?}, want {want:?}",
                input[0][0]
            );
            if ms == 20 {
                for (i, p) in input.iter().enumerate() {
                    assert_eq!(p, &f.out[i], "{name}: packet {i} changed on pass-through");
                }
            }
            check_tone(&f.decode_all(), 10.0, &name);
        }
    }
}

/// Every Mumble packet length must be exercised through both the split and
/// the decode path: 40 and 60 ms are single SILK frames at low bitrates and
/// several 20 ms frames above.
#[test]
fn long_packets_cover_both_paths() {
    for ms in [40usize, 60] {
        let silk = TestCodec::new(EncConfig {
            bitrate: 16000,
            bandwidth: BANDWIDTH_WIDEBAND,
            ..Default::default()
        })
        .stream(ms, 2880);
        let celt = TestCodec::new(cfg(64000)).stream(ms, 2880);
        let mut pp = Parsed::default();
        assert!(
            parse(&silk[0], &mut pp).is_ok() && pp.frames.len() == 1 && pp.per_samples == ms * 48,
            "{ms} ms at 16 kbit/s: toc {:#x}, not one {ms} ms frame",
            silk[0][0]
        );
        assert!(
            frame_samples(celt[0][0]) == FRAME_SAMPLES_20 && celt[0][0] & 3 != 0,
            "{ms} ms at 64 kbit/s: toc {:#x}, not 20 ms frames",
            celt[0][0]
        );
    }
}

#[test]
fn multi_frame_packets() {
    // CELT throughout, so that every frame has the same configuration (one
    // TOC per packet); at constant bitrate every frame has the same size,
    // as code 1 needs.
    let audio = |vbr| EncConfig {
        bitrate: 64000,
        application: APP_AUDIO,
        vbr,
        ..Default::default()
    };
    let cbr = TestCodec::new(audio(false)).stream(20, 2 * TEST_RATE);
    let vbr = TestCodec::new(audio(true)).stream(20, 2 * TEST_RATE);
    let ten = TestCodec::new(audio(false)).stream(10, 2 * TEST_RATE);

    type Pack = fn(&[Vec<u8>]) -> Vec<u8>;
    type Case<'a> = (&'a str, &'a [Vec<u8>], usize, Pack, bool);
    let cases: [Case<'_>; 6] = [
        ("code1_2x20", &cbr, 2, |f| code1(&f[0], &f[1]), true),
        ("code2_2x20", &vbr, 2, |f| code2(&f[0], &f[1]), true),
        ("code3_cbr_3x20", &cbr, 3, |f| code3(f, false, 0), true),
        ("code3_vbr_pad_3x20", &vbr, 3, |f| code3(f, true, 300), true),
        ("code1_2x10", &ten, 2, |f| code1(&f[0], &f[1]), false),
        ("code3_vbr_4x10", &ten, 4, |f| code3(f, true, 3), false),
    ];
    for (name, src, per, pack, split) in cases {
        let mut f = Feeder::new(32000);
        let units = (frame_samples(src[0][0]) / UNIT_SAMPLES * per) as u64;
        let mut samples = 0;
        let mut i = 0;
        while i + per <= src.len() {
            f.push(&pack(&src[i..i + per]), units);
            samples += units as usize * UNIT_SAMPLES;
            i += per;
        }
        f.end();
        assert_eq!(f.out.len(), frames20(samples), "{name}: output packets");
        let st = f.n.stats();
        if split {
            assert!(
                st.decoded == 0 && st.split != 0,
                "{name}: not split: {st:?}"
            );
            // Splitting keeps every frame's bytes: the output is the source
            // stream's packets (as code 0).
            for (i, p) in f.out.iter().enumerate() {
                assert!(
                    p[1..] == frame_of(&src[i])[..] && p[0] == src[i][0] & !3,
                    "{name}: split frame {i} differs from the source frame"
                );
            }
        }
        if name == "code1_2x10" {
            assert_ne!(
                st.passed, 0,
                "a 20 ms packet of two 10 ms frames was not passed through: {st:?}"
            );
        }
        check_tone(&f.decode_all(), 10.0, name);
    }
}

/// Lost packets are concealed: the output covers the gaps, and pass-through
/// resumes once nothing is buffered.
#[test]
fn gaps_concealed() {
    for ms in [10usize, 20, 40, 60] {
        for fec in [false, true] {
            let name = format!("{ms}ms_fec={fec}");
            let input = TestCodec::new(EncConfig {
                bitrate: 24000,
                fec,
                ..Default::default()
            })
            .stream(ms, 2 * TEST_RATE);
            let mut f = Feeder::new(24000);
            let units = (ms / 10) as u64;
            let mut lost = vec![10, 20, 21];
            match ms {
                10 => lost.extend([30, 31, 32]),
                // 240 ms, the longest gap concealed: more than libopus
                // conceals in one call.
                60 => lost.extend([25, 26, 27, 28]),
                _ => {}
            }
            for (i, p) in input.iter().enumerate() {
                if lost.contains(&i) {
                    f.seq += units;
                    continue;
                }
                f.push(p, units);
            }
            f.end();
            let total = input.len() * ms * 48;
            let st = f.n.stats();
            assert_eq!(
                f.out.len(),
                frames20(total),
                "{name}: output packets (stats {st:?})"
            );
            assert_eq!(
                st.concealed,
                lost.len() as u64 * units,
                "{name}: concealed units"
            );
            if ms == 20 {
                assert!(
                    st.passed >= (input.len() - lost.len()) as u64 * 3 / 4,
                    "{name}: pass-through did not resume after a gap: {st:?}"
                );
            }
            // Match the Go normaliser's floor even with the longest gap.
            check_tone(&f.decode_all(), 3.0, &name);
        }
    }
}

#[test]
fn periodic_concealment_uses_only_stable_history() {
    let history = tone(400.0, 0, FRAME_SAMPLES_20, 1);
    let mut plc = vec![0; FRAME_SAMPLES_20];
    blend_periodic(&history, &mut plc);
    let continuation = tone(400.0, history.len(), plc.len(), 1);
    for (i, (&sample, expected)) in plc.iter().zip(continuation).enumerate() {
        let expected = i32::from(expected) * (plc.len() - i) as i32 / plc.len() as i32;
        assert!((i32::from(sample) - expected).abs() <= 1);
    }

    let mut impulse = vec![0; FRAME_SAMPLES_20];
    impulse[UNIT_SAMPLES] = i16::MAX;
    let unchanged = vec![123; FRAME_SAMPLES_20];
    let mut plc = unchanged.clone();
    blend_periodic(&impulse, &mut plc);
    assert_eq!(plc, unchanged);
}

/// Normalisers share nothing: they run in parallel.
#[test]
fn concurrent_normalisers() {
    let streams = [
        TestCodec::new(cfg(24000)).stream(10, TEST_RATE / 2),
        TestCodec::new(cfg(24000)).stream(60, TEST_RATE / 2),
    ];
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..8)
            .map(|g| {
                let input = &streams[g % 2];
                s.spawn(move || {
                    let mut n = Normaliser::new(24000).unwrap();
                    let units: u64 = if g % 2 == 1 { 6 } else { 1 };
                    let mut out = Vec::new();
                    for (i, p) in input.iter().enumerate() {
                        n.push(p, i as u64 * units, &mut out).unwrap();
                    }
                    n.end(&mut out);
                    let want = frames20(input.len() * units as usize * UNIT_SAMPLES);
                    assert_eq!(out.len(), want, "thread {g}");
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
    });
}

#[test]
fn late_and_duplicate_packets_dropped() {
    let input = TestCodec::new(cfg(24000)).stream(20, TEST_RATE / 2);
    let mut f = Feeder::new(24000);
    for (i, p) in input.iter().enumerate() {
        f.push(p, 2);
        if i == 5 {
            let mut out = Vec::new();
            assert_eq!(f.n.push(p, f.seq - 2, &mut out), Ok(()), "duplicate");
            assert!(out.is_empty(), "duplicate made packets");
            assert_eq!(f.n.push(&input[2], f.seq - 8, &mut out), Ok(()), "late");
            assert!(out.is_empty(), "late made packets");
        }
    }
    f.end();
    assert_eq!(f.n.stats().late, 2);
    assert_eq!(f.out.len(), input.len());
}

/// A gap too long to conceal, or a sequence that restarts, starts a new
/// stream instead of inventing audio.
#[test]
fn discontinuities() {
    let input = TestCodec::new(cfg(24000)).stream(10, TEST_RATE / 2);
    let mut f = Feeder::new(24000);
    for (i, p) in input.iter().enumerate() {
        match i {
            15 => f.seq += 100, // a second of silence without a terminator
            30 => f.seq = 0,    // the client restarted its sequence
            _ => {}
        }
        f.push(p, 1);
    }
    f.end();
    let st = f.n.stats();
    assert!(
        st.restarts == 2 && st.concealed == 0,
        "stats {st:?}, want 2 restarts and nothing concealed"
    );
    // 15 + 15 + 20 ten-ms packets, each stretch padded to 20 ms.
    let want = frames20(15 * 480) + frames20(15 * 480) + frames20(20 * 480);
    assert_eq!(f.out.len(), want);
    f.decode_all();
}

#[test]
fn stereo_downmixed() {
    for ms in [20usize, 40] {
        let input = TestCodec::new(EncConfig {
            channels: 2,
            bitrate: 64000,
            application: APP_AUDIO,
            ..Default::default()
        })
        .stream(ms, TEST_RATE);
        assert_ne!(input[0][0] & 0x4, 0, "test encoder made a mono packet");
        let mut f = Feeder::new(40000);
        for p in &input {
            f.push(p, (ms / 10) as u64);
        }
        f.end();
        assert_eq!(f.out.len(), frames20(TEST_RATE), "{ms} ms");
        check_tone(&f.decode_all(), 10.0, &format!("stereo {ms} ms"));
    }
}

#[test]
fn invalid_packets_dropped() {
    let good = TestCodec::new(cfg(24000)).stream(20, 4 * 960);
    let mut f = Feeder::new(24000);
    let mut over = vec![0x48];
    over.extend(std::iter::repeat_n(0, 1276));
    let bad: Vec<Vec<u8>> = vec![
        vec![],
        vec![0x48 | 1, 1, 2, 3],      // code 1, odd body
        vec![0x48 | 2],               // code 2 without a length
        vec![0x48 | 2, 200, 1],       // code 2, first frame longer than the packet
        vec![0x48 | 3],               // code 3 without a count
        vec![0x48 | 3, 0],            // code 3, no frames
        vec![0x48 | 3, 7],            // 7 x 20 ms is over 120 ms
        vec![0x48 | 3, 0x43, 250, 1], // padding longer than the packet
        vec![0x48 | 3, 0x82, 252],    // VBR length cut short
        vec![0; MAX_INPUT_BYTES + 1],
        over, // a frame over 1275 bytes
    ];
    f.push(&good[0], 2);
    for p in &bad {
        let mut out = Vec::new();
        assert_eq!(
            f.n.push(p, f.seq, &mut out),
            Err(NormError::InvalidPacket),
            "{:x?}...",
            &p[..p.len().min(4)]
        );
        assert!(out.is_empty());
    }
    for p in &good[1..] {
        f.push(p, 2);
    }
    let st = f.n.stats();
    assert_eq!(st.invalid, bad.len() as u64, "stats {st:?}");
    assert_eq!(f.out.len(), good.len());
}

#[test]
fn end_and_reuse() {
    let input = TestCodec::new(cfg(24000)).stream(10, 4800);
    let mut f = Feeder::new(24000);
    let mut out = Vec::new();
    f.n.end(&mut out);
    assert!(
        out.is_empty(),
        "end with nothing buffered made {} packets",
        out.len()
    );
    for _ in 0..3 {
        f.out.clear();
        f.push(&input[0], 1); // 10 ms: buffered
        assert!(f.out.is_empty(), "10 ms made a packet");
        f.end();
        assert_eq!(f.out.len(), 1, "end made {} packets, want 1", f.out.len());
        f.decode_all();
        f.seq = 1000; // a new stretch elsewhere in the sequence: no gap after end
    }
    let st = f.n.stats();
    assert!(st.concealed == 0 && st.restarts == 0, "stats {st:?}");
}

/// Go: FuzzPush's property (whatever the input, every packet out is one
/// valid 20 ms mono packet, and nothing fails but invalid packets) over its
/// seeds, its saved corpus (testdata/fuzz/FuzzPush) and a deterministic
/// set of mutations of them, through one Normaliser as Go's fuzz target
/// does.
#[test]
fn push_any_input() {
    let mut c = TestCodec::new(cfg(24000));
    let mut seeds: Vec<Vec<u8>> = Vec::new();
    for ms in [10usize, 20, 40, 60] {
        for p in c.stream(ms, 2 * 2880) {
            let mut s = vec![p.len() as u8, 0];
            s.extend_from_slice(&p);
            seeds.push(s);
        }
    }
    seeds.push(vec![3, 1, 0x4b | 3, 0x83, 0]);
    seeds.push(vec![0xff, 0xff, 0x00]);
    seeds.push(b"\x06_B\x010000000".to_vec());
    // Longer inputs: a few real packets in a row with sequence steps, then
    // mutated.
    let mut x = 0x5DEE_CE66_D1CE_4E5Bu64;
    let mut rnd = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    let base = seeds.clone();
    for _ in 0..300 {
        let mut s = Vec::new();
        for _ in 0..1 + rnd() % 6 {
            let mut one = base[(rnd() as usize) % base.len()].clone();
            if one.len() > 1 {
                one[1] = (rnd() % 30) as u8;
            }
            for _ in 0..rnd() % 3 {
                let i = (rnd() as usize) % one.len();
                one[i] ^= 1 << (rnd() % 8);
            }
            s.extend(one);
        }
        seeds.push(s);
    }

    let mut n = Normaliser::new(24000).unwrap();
    let mut r = TestCodec::new(cfg(24000));
    for data in seeds {
        // data: a series of [length, sequence step, packet...].
        let mut data = &data[..];
        let mut seq = 0u64;
        let mut out = Vec::new();
        while data.len() >= 2 {
            let (l, step) = (usize::from(data[0]), u64::from(data[1]));
            data = &data[2..];
            let l = l.min(data.len());
            match n.push(&data[..l], seq, &mut out) {
                Ok(()) | Err(NormError::InvalidPacket) => {}
                Err(e) => panic!("push: {e}"),
            }
            data = &data[l..];
            seq += step % 16;
        }
        n.end(&mut out);
        for p in &out {
            check_voice(&mut r, p);
        }
    }
}

/// The libopus linked is the bundled one, and a Codec round trips.
#[test]
fn codec_round_trip() {
    assert!(version().starts_with("libopus 1."), "{}", version());
    let mut c = Codec::new(0).unwrap();
    for n in [480usize, 960, 1920, 2880] {
        let p = c.encode(&tone(440.0, 0, n, 1)).unwrap();
        assert_eq!(c.decode(&p).unwrap().len(), n);
    }
    assert!(c.encode(&[0; 100]).is_err());
}
