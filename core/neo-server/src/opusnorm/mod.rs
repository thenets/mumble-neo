//! Turns the Opus a classic Mumble client sends into the stream neo clients
//! accept: one 20 ms packet per frame (Go: `server/internal/opusnorm`).
//!
//! A classic client sends 48 kHz Opus, usually mono, in packets of 10, 20,
//! 40 or 60 ms ("audio per packet" in its settings), each a single frame or
//! several. Neo receivers refuse anything but one 20 ms packet
//! (web/src/audio/opusToc.ts isVoicePacket, the rule [`crate::opus::duration`]
//! states), and the classic client must not notice: everything it sends is
//! accepted. A [`Normaliser`] per talking classic user does the conversion,
//! with the cheapest path that works for each packet:
//!
//! - pass-through: a mono 20 ms packet, while nothing is buffered, goes out
//!   byte for byte (Mumble's default, so the common case costs nothing);
//! - split: a mono multi-frame packet of 20 ms frames (a 40 or 60 ms CELT
//!   or hybrid packet) becomes one code-0 packet per frame, without
//!   decoding;
//! - re-encode: anything else (10 ms frames, 40 and 60 ms SILK frames,
//!   stereo, and audio after a concealed gap that left a partial frame) is
//!   decoded to mono PCM, re-chunked into 960-sample frames and encoded
//!   again with libopus (VoIP, the given bitrate, constant bitrate as
//!   docs/e2ee.md section 6.4 asks, libopus's default complexity).
//!
//! Gaps in the classic sequence (lost packets, up to 240 ms) are concealed
//! with libopus's packet loss concealment, using in-band FEC where the next
//! packet has it, so the output stays continuous: its duration is the
//! input's plus the concealed gaps, rounded up to 20 ms by
//! [`Normaliser::end`]. Stereo is downmixed by decoding to mono.
//!
//! # libopus
//!
//! Go runs libopus 1.5.2 as WebAssembly under wazero to keep its server
//! free of cgo. Here libopus is linked natively through the `opusic-sys`
//! crate, feature `bundled`: its build script compiles the libopus source
//! the crate ships (1.6.1) with **cmake and a C compiler** and links it
//! statically, so the server binary needs no system libopus at run time and
//! its Docker image only needs cmake and a C toolchain in the build stage.
//! libopus is built with its hardening (`OPUS_HARDENING`): an internal
//! assertion aborts the process instead of corrupting memory, where Go's
//! WebAssembly instance would trap and be rebuilt.
//!
//! The encoder output of 1.6.1 is not byte for byte that of Go's 1.5.2
//! build; the tests (ported from Go's) check behaviour, as Go's do:
//! packet counts and durations, the path taken per packet, TOCs, that the
//! output decodes to exactly 960 samples per packet, and the decoded tone's
//! frequency and quality.
//!
//! Each Normaliser owns one encoder and one decoder (some 50 KB); nothing
//! is shared, so classic speakers are processed in parallel without a lock.
//! A Normaliser is `Send`, not `Sync`.

pub mod libopus;
mod packet;

use std::fmt;

use libopus::{
    APP_VOIP, CTL_SET_BITRATE, CTL_SET_VBR, Decoder, Encoder, LibopusError, MAX_FRAME_SAMPLES,
};
pub use packet::MAX_INPUT_BYTES;
use packet::{Parsed, parse, single};

/// One 20 ms frame at 48 kHz, the only output size.
const FRAME_SAMPLES_20: usize = 960;
/// One 10 ms unit of the Mumble sequence.
const UNIT_SAMPLES: usize = 480;
/// One 60 ms SILK frame at 48 kHz.
const SILK_SAMPLES_60: usize = 6 * UNIT_SAMPLES;

/// The re-encoding bitrate when none is given: neo's own voice bitrate
/// (docs/e2ee.md, -max-voice-bandwidth).
pub const DEFAULT_BITRATE: i32 = 40000;
const MIN_BITRATE: i32 = 6000;
const MAX_BITRATE: i32 = 510000;

/// The longest gap (in 10 ms units) that is concealed: four lost 60 ms
/// packets. libopus's concealment fades to silence after about 100 ms, so a
/// longer gap is a new stretch of speech whose start was lost (or a client
/// whose sequence restarted): what is buffered is flushed and the stream
/// starts over, with no audio invented for the gap.
const MAX_CONCEAL_UNITS: i64 = 24;
/// How far behind the expected sequence a packet may be and still count as
/// late (reordered or duplicated) and be dropped. Further back is a
/// restarted sequence, handled as a new stream.
const LATE_UNITS: i64 = 50;

/// The largest packet a neo receiver takes ([`crate::opus::MAX_PACKET_BYTES`]).
const MAX_OUTPUT_BYTES: usize = 1275;

/// Why `push` failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NormError {
    /// A classic client sent something that is not an Opus packet RFC 6716
    /// section 3.2 allows (or one larger than [`MAX_INPUT_BYTES`]). The
    /// packet is dropped and counted; the stream carries on.
    InvalidPacket,
    /// libopus failed: the buffered audio is lost and the Normaliser starts
    /// over with fresh state, still usable.
    Libopus(LibopusError),
}

impl fmt::Display for NormError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NormError::InvalidPacket => f.write_str("opusnorm: invalid opus packet"),
            NormError::Libopus(e) => write!(f, "opusnorm: stream reset: {e}"),
        }
    }
}

impl std::error::Error for NormError {}

/// What a Normaliser did, for logs and tests.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    /// Input packets sent out unchanged.
    pub passed: u64,
    /// Multi-frame input packets split without decoding.
    pub split: u64,
    /// Input packets decoded for re-encoding.
    pub decoded: u64,
    /// 20 ms packets produced by the encoder.
    pub encoded: u64,
    /// Input packets dropped as malformed.
    pub invalid: u64,
    /// Input packets dropped as late or duplicate.
    pub late: u64,
    /// 10 ms units of lost audio concealed.
    pub concealed: u64,
    /// Sequence discontinuities (gaps too long to conceal).
    pub restarts: u64,
    /// libopus errors (the encoder and decoder are then rebuilt).
    pub failures: u64,
}

struct Codecs {
    enc: Encoder,
    dec: Decoder,
}

/// Converts one classic speaker's Opus stream. A speaker's packets arrive
/// in order on one task: `&mut self` throughout.
pub struct Normaliser {
    bitrate: i32,
    codecs: Option<Codecs>,

    /// Decoded audio not yet encoded, always < 960 samples between calls.
    pcm: Vec<i16>,
    /// Recent decoder output, including output discarded while priming.
    history: Vec<i16>,

    started: bool,
    /// The next expected frame number (10 ms units).
    expect: u64,

    // The decoder follows the stream only while the re-encode path is in
    // use. warm says it has decoded the audio right before the next packet;
    // otherwise last is the most recent packet it skipped, which is decoded
    // (and discarded) to prime it before it is needed again, so concealment
    // and the first decoded packet continue the audio instead of starting
    // from silence.
    warm: bool,
    last: Option<Vec<u8>>,

    /// Output since the encoder's last packet came from another path, so its
    /// buffered input (its lookahead) is old audio. It is reset before it is
    /// used again.
    enc_stale: bool,

    parsed: Parsed,
    stats: Stats,
}

impl Normaliser {
    /// A Normaliser that re-encodes at `bitrate` bits per second
    /// ([`DEFAULT_BITRATE`] when `bitrate <= 0`; clamped to libopus's 6 to
    /// 510 kbit/s).
    pub fn new(bitrate: i32) -> Result<Normaliser, LibopusError> {
        let bitrate = if bitrate <= 0 {
            DEFAULT_BITRATE
        } else {
            bitrate
        };
        let mut n = Normaliser {
            bitrate: bitrate.clamp(MIN_BITRATE, MAX_BITRATE),
            codecs: None,
            pcm: Vec::with_capacity(MAX_FRAME_SAMPLES + FRAME_SAMPLES_20),
            history: Vec::with_capacity(MAX_FRAME_SAMPLES),
            started: false,
            expect: 0,
            warm: false,
            last: None,
            enc_stale: false,
            parsed: Parsed::default(),
            stats: Stats::default(),
        };
        n.build()?;
        Ok(n)
    }

    /// Makes the encoder and decoder.
    fn build(&mut self) -> Result<(), LibopusError> {
        let mut enc = Encoder::new(1, APP_VOIP)?;
        enc.ctl(CTL_SET_BITRATE, self.bitrate)?;
        enc.ctl(CTL_SET_VBR, 0)?;
        let dec = Decoder::new(1)?;
        self.codecs = Some(Codecs { enc, dec });
        self.warm = false;
        self.last = None;
        self.enc_stale = false;
        Ok(())
    }

    /// The counters so far.
    pub fn stats(&self) -> Stats {
        self.stats
    }

    /// Takes one classic packet and its Mumble sequence number (counting
    /// 10 ms units) and appends the 20 ms packets that are ready to `out`:
    /// none while a partial frame is buffered, one for a 20 ms packet,
    /// several for a long packet or after a concealed gap.
    ///
    /// A malformed packet fails with [`NormError::InvalidPacket`] and
    /// changes nothing; the caller drops it and carries on. A
    /// [`NormError::Libopus`] means the buffered audio is lost and the
    /// Normaliser starts over with fresh state, still usable. Packets
    /// appended to `out` before a failure are good and stay there.
    pub fn push(
        &mut self,
        packet: &[u8],
        frame_number: u64,
        out: &mut Vec<Vec<u8>>,
    ) -> Result<(), NormError> {
        if self.codecs.is_none() {
            self.build().map_err(NormError::Libopus)?;
        }
        if let Err(e) = parse(packet, &mut self.parsed) {
            self.stats.invalid += 1;
            return Err(e);
        }
        let samples = self.parsed.samples();
        let units = ((samples + UNIT_SAMPLES / 2) / UNIT_SAMPLES).max(1) as u64;

        let mut gap = 0;
        if self.started {
            let d = frame_number.wrapping_sub(self.expect) as i64;
            if (-LATE_UNITS..0).contains(&d) {
                self.stats.late += 1;
                return Ok(());
            } else if !(0..=MAX_CONCEAL_UNITS).contains(&d) {
                self.stats.restarts += 1;
                self.end(out);
                if self.codecs.is_none() {
                    // end failed and dropped the codecs.
                    self.build().map_err(NormError::Libopus)?;
                }
            } else {
                gap = d as usize;
            }
        }
        self.started = true;
        self.expect = frame_number.wrapping_add(units);

        if gap > 0
            && let Err(e) = self.conceal(out, packet, gap)
        {
            return Err(self.fail(e));
        }

        // Stereo packets always go through the decoder (decoding to mono is
        // the downmix); the fast paths only ever forward mono.
        let p = &self.parsed;
        let mono = p.toc & 0x4 == 0;
        if mono
            && self.pcm.is_empty()
            && samples == FRAME_SAMPLES_20
            && packet.len() <= MAX_OUTPUT_BYTES
        {
            self.stats.passed += 1;
            out.push(packet.to_vec());
            self.skip(packet.to_vec());
            return Ok(());
        }
        if mono
            && self.pcm.is_empty()
            && p.per_samples == FRAME_SAMPLES_20
            && p.frames.iter().all(|f| f.len() < MAX_OUTPUT_BYTES)
        {
            self.stats.split += 1;
            for f in &p.frames {
                out.push(single(p.toc, &packet[f.clone()]));
            }
            let last = out.last().cloned();
            self.skip(last.unwrap_or_default());
            return Ok(());
        }

        if let Err(e) = self.reencode(out, packet, samples) {
            return Err(self.fail(e));
        }
        Ok(())
    }

    /// Notes a packet sent out without the decoder seeing it.
    fn skip(&mut self, pkt: Vec<u8>) {
        self.warm = false;
        self.last = Some(pkt);
        self.enc_stale = true;
    }

    /// Brings the decoder up to the audio just before the next packet, as
    /// far as it can: by decoding the last skipped packet.
    fn prime(&mut self) -> Result<(), LibopusError> {
        if self.warm {
            return Ok(());
        }
        self.history.clear();
        if let Some(last) = &self.last {
            let c = self.codecs.as_mut().expect("codecs");
            c.dec
                .decode(&mut self.history, Some(last), MAX_FRAME_SAMPLES, false)?;
            self.last = None;
        }
        self.warm = true;
        Ok(())
    }

    /// Fills a gap of `units` 10 ms units before `packet`: packet loss
    /// concealment, with the lost audio's tail recovered from `packet`'s
    /// in-band FEC when it carries any.
    fn conceal(
        &mut self,
        out: &mut Vec<Vec<u8>>,
        packet: &[u8],
        units: usize,
    ) -> Result<(), LibopusError> {
        self.prime()?;
        // libopus conceals at most 120 ms per call: plain concealment first,
        // then the last stretch with FEC from packet (the part FEC can
        // cover).
        let lost = units * UNIT_SAMPLES;
        let last = lost.min(MAX_FRAME_SAMPLES);
        let c = self.codecs.as_mut().expect("codecs");
        let start = self.pcm.len();
        if lost > last {
            c.dec.decode(&mut self.pcm, None, lost - last, false)?;
        }
        c.dec.decode(&mut self.pcm, Some(packet), last, true)?;
        if self.pcm.len() - start != lost {
            return Err(LibopusError("unexpected concealment duration".into()));
        }
        if self.parsed.per_samples == SILK_SAMPLES_60 && lost > SILK_SAMPLES_60 {
            // A 60 ms SILK frame can protect at most its preceding frame.
            // Improve the earlier PLC samples without touching that tail.
            let prefix_end = self.pcm.len() - SILK_SAMPLES_60;
            blend_periodic(&self.history, &mut self.pcm[start..prefix_end]);
        }
        self.stats.concealed += units as u64;
        // The decoder has not decoded packet itself yet, and does next.
        self.drain(out)
    }

    /// Decodes `packet` into the buffer and encodes every full frame.
    fn reencode(
        &mut self,
        out: &mut Vec<Vec<u8>>,
        packet: &[u8],
        samples: usize,
    ) -> Result<(), LibopusError> {
        self.prime()?;
        let c = self.codecs.as_mut().expect("codecs");
        let start = self.pcm.len();
        c.dec.decode(&mut self.pcm, Some(packet), samples, false)?;
        let keep = start.max(self.pcm.len().saturating_sub(FRAME_SAMPLES_20));
        self.history.clear();
        self.history.extend_from_slice(&self.pcm[keep..]);
        self.stats.decoded += 1;
        self.drain(out)
    }

    /// Encodes every full 20 ms frame in the buffer.
    fn drain(&mut self, out: &mut Vec<Vec<u8>>) -> Result<(), LibopusError> {
        let mut done = 0;
        let res = loop {
            if self.pcm.len() - done < FRAME_SAMPLES_20 {
                break Ok(());
            }
            match self.encode_frame(done) {
                Ok(pkt) => out.push(pkt),
                Err(e) => break Err(e),
            }
            done += FRAME_SAMPLES_20;
        };
        self.pcm.drain(..done);
        res
    }

    /// Encodes the 960 samples of the buffer from `at`.
    fn encode_frame(&mut self, at: usize) -> Result<Vec<u8>, LibopusError> {
        let c = self.codecs.as_mut().expect("codecs");
        if self.enc_stale {
            c.enc.reset()?;
            self.enc_stale = false;
        }
        let mut pkt = Vec::new();
        c.enc
            .encode(&self.pcm[at..at + FRAME_SAMPLES_20], &mut pkt)?;
        self.stats.encoded += 1;
        Ok(pkt)
    }

    /// The end of a stretch of speech (Mumble's terminator flag): appends
    /// what is buffered as a last 20 ms packet, padded with silence, to
    /// `out`, and forgets the sequence, so the next `push` starts a new
    /// stream.
    pub fn end(&mut self, out: &mut Vec<Vec<u8>>) {
        if self.codecs.is_some() && !self.pcm.is_empty() {
            self.pcm.resize(FRAME_SAMPLES_20, 0);
            match self.encode_frame(0) {
                Ok(pkt) => out.push(pkt),
                Err(e) => {
                    let _ = self.fail(e);
                    return;
                }
            }
        }
        self.pcm.clear();
        self.started = false;
        self.last = None;
        self.warm = false;
        self.enc_stale = true;
        if let Some(c) = self.codecs.as_mut()
            && let Err(e) = c.dec.reset()
        {
            let _ = self.fail(e);
        }
    }

    /// Drops codecs that returned an error and the stream state; the next
    /// `push` builds new ones.
    fn fail(&mut self, e: LibopusError) -> NormError {
        self.stats.failures += 1;
        self.codecs = None;
        self.pcm.clear();
        self.started = false;
        NormError::Libopus(e)
    }
}

/// Continue a stable pitch into the start of a burst loss, blending back
/// into libopus's concealment before the recovered FEC tail.
fn blend_periodic(history: &[i16], plc: &mut [i16]) {
    if history.len() < FRAME_SAMPLES_20 {
        return;
    }
    let end = history.len();
    let recent = &history[end - UNIT_SAMPLES..];
    let energy: i64 = recent.iter().map(|&s| i64::from(s).pow(2)).sum();
    if energy == 0 {
        return;
    }
    let error = |lag, stride| {
        let delayed = &history[end - UNIT_SAMPLES - lag..end - lag];
        recent
            .iter()
            .step_by(stride)
            .zip(delayed.iter().step_by(stride))
            .map(|(&a, &b)| (i64::from(a) - i64::from(b)).pow(2))
            .sum::<i64>()
    };
    // Search the 100–600 Hz range at 12 kHz to bound the work per gap,
    // then check the best period at full rate before using it.
    let (_, lag) = (80..=UNIT_SAMPLES)
        .map(|lag| (error(lag, 4), lag))
        .min()
        .unwrap();
    if error(lag, 1) > energy / 16 {
        return;
    }
    let period = &history[end - lag..];
    let fade = plc.len().min(MAX_FRAME_SAMPLES);
    for (i, sample) in plc[..fade].iter_mut().enumerate() {
        let rest = (fade - i) as i32;
        let value = i32::from(period[i % lag]) * rest + i32::from(*sample) * i as i32;
        *sample = (value / fade as i32) as i16;
    }
}

/// A plain mono 48 kHz libopus encoder and decoder, for code outside this
/// module that needs real Opus: the classic gateway's tests make the
/// packets a Mumble client sends with it (10, 20, 40 or 60 ms) and decode
/// what neo peers receive. The server itself only uses [`Normaliser`].
pub struct Codec {
    enc: Encoder,
    dec: Decoder,
}

impl Codec {
    /// A VoIP encoder at `bitrate` bits per second, constant bitrate as
    /// Mumble encodes ([`DEFAULT_BITRATE`] when `bitrate <= 0`), and a mono
    /// decoder.
    pub fn new(bitrate: i32) -> Result<Codec, LibopusError> {
        let bitrate = if bitrate <= 0 {
            DEFAULT_BITRATE
        } else {
            bitrate
        };
        let mut enc = Encoder::new(1, APP_VOIP)?;
        enc.ctl(CTL_SET_BITRATE, bitrate.clamp(MIN_BITRATE, MAX_BITRATE))?;
        enc.ctl(CTL_SET_VBR, 0)?;
        Ok(Codec {
            enc,
            dec: Decoder::new(1)?,
        })
    }

    /// Encodes one packet of `pcm`: 480, 960, 1920 or 2880 samples (10, 20,
    /// 40 or 60 ms).
    pub fn encode(&mut self, pcm: &[i16]) -> Result<Vec<u8>, LibopusError> {
        if ![480, 960, 1920, 2880].contains(&pcm.len()) {
            return Err(LibopusError(format!("cannot encode {} samples", pcm.len())));
        }
        let mut p = Vec::new();
        self.enc.encode(pcm, &mut p)?;
        Ok(p)
    }

    /// Decodes one packet to mono PCM; the decoder follows the stream it is
    /// given.
    pub fn decode(&mut self, packet: &[u8]) -> Result<Vec<i16>, LibopusError> {
        let mut pcm = Vec::new();
        self.dec
            .decode(&mut pcm, Some(packet), MAX_FRAME_SAMPLES, false)?;
        Ok(pcm)
    }
}

#[cfg(test)]
mod tests;
