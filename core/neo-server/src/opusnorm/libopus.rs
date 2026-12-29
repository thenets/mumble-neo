//! Safe wrappers around the libopus the server links (opusic-sys, built
//! from the libopus source it bundles and linked statically): a mono or
//! stereo 48 kHz encoder and decoder. Go runs libopus 1.5.2 as WebAssembly
//! with one module instance per Normaliser; here every encoder and decoder
//! is a plain heap object of libopus's, owned by one value, so different
//! Normalisers run in parallel without locks.

use std::fmt;
use std::ptr::NonNull;

use opusic_sys as ffi;

/// 48 kHz is the only rate the voice protocol uses.
const RATE: i32 = 48000;

// libopus constants (include/opus_defines.h).
pub const APP_VOIP: i32 = 2048;
pub const APP_AUDIO: i32 = 2049;
pub const CTL_SET_BITRATE: i32 = 4002;
pub const CTL_SET_VBR: i32 = 4006;
pub const CTL_SET_BANDWIDTH: i32 = 4008;
pub const CTL_SET_COMPLEXITY: i32 = 4010;
pub const CTL_SET_INBAND_FEC: i32 = 4012;
pub const CTL_SET_PACKET_LOSS_PERC: i32 = 4014;
pub const BANDWIDTH_WIDEBAND: i32 = 1103;
pub const BANDWIDTH_FULLBAND: i32 = 1105;

/// The longest packet libopus decodes, 120 ms at 48 kHz, per channel.
pub const MAX_FRAME_SAMPLES: usize = 5760;
/// What one encode may write: one 1275-byte frame plus framing for up to
/// 60 ms (three frames) in the tests' encoders.
pub const MAX_ENCODED_BYTES: usize = 4000;

/// A libopus call failed: its error code (`OPUS_BAD_ARG`, ...) or a
/// request this wrapper refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LibopusError(pub String);

impl fmt::Display for LibopusError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "opusnorm: libopus: {}", self.0)
    }
}

impl std::error::Error for LibopusError {}

fn code(what: &str, c: i32) -> LibopusError {
    // SAFETY: opus_strerror returns a static NUL-terminated string for any
    // code.
    let s = unsafe { std::ffi::CStr::from_ptr(ffi::opus_strerror(c)) };
    LibopusError(format!("{what}: error {c} ({})", s.to_string_lossy()))
}

/// The libopus version string ("libopus 1.6.1").
pub fn version() -> String {
    // SAFETY: a static NUL-terminated string.
    unsafe { std::ffi::CStr::from_ptr(ffi::opus_get_version_string()) }
        .to_string_lossy()
        .into_owned()
}

/// An `OpusEncoder` at 48 kHz.
pub struct Encoder {
    st: NonNull<ffi::OpusEncoder>,
    channels: usize,
}

// SAFETY: the encoder is a plain heap object with no thread affinity; the
// owner has exclusive access through &mut.
unsafe impl Send for Encoder {}

impl Encoder {
    pub fn new(channels: usize, application: i32) -> Result<Encoder, LibopusError> {
        let mut err = 0;
        // SAFETY: valid arguments and an out pointer to a live i32.
        let st = unsafe { ffi::opus_encoder_create(RATE, channels as i32, application, &mut err) };
        match NonNull::new(st) {
            Some(st) if err == ffi::OPUS_OK => Ok(Encoder { st, channels }),
            _ => Err(code("opus_encoder_create", err)),
        }
    }

    /// An `OPUS_SET_*` request with its one opus_int32 argument.
    pub fn ctl(&mut self, request: i32, value: i32) -> Result<(), LibopusError> {
        // SAFETY: every request passed here takes one opus_int32.
        let r = unsafe { ffi::opus_encoder_ctl(self.st.as_ptr(), request, value) };
        if r != ffi::OPUS_OK {
            return Err(code(&format!("encoder ctl {request}({value})"), r));
        }
        Ok(())
    }

    /// `OPUS_RESET_STATE`.
    pub fn reset(&mut self) -> Result<(), LibopusError> {
        // SAFETY: OPUS_RESET_STATE takes no argument.
        let r = unsafe { ffi::opus_encoder_ctl(self.st.as_ptr(), ffi::OPUS_RESET_STATE) };
        if r != ffi::OPUS_OK {
            return Err(code("encoder reset", r));
        }
        Ok(())
    }

    /// Encodes `pcm` (interleaved, `pcm.len() / channels` samples per
    /// channel) and appends the packet to `dst`.
    pub fn encode(&mut self, pcm: &[i16], dst: &mut Vec<u8>) -> Result<(), LibopusError> {
        if pcm.len() > MAX_FRAME_SAMPLES * 2 || !pcm.len().is_multiple_of(self.channels) {
            return Err(LibopusError(format!(
                "{} samples cannot be encoded",
                pcm.len()
            )));
        }
        let start = dst.len();
        dst.resize(start + MAX_ENCODED_BYTES, 0);
        // SAFETY: pcm holds frame_size * channels samples and dst has
        // MAX_ENCODED_BYTES writable bytes after start.
        let n = unsafe {
            ffi::opus_encode(
                self.st.as_ptr(),
                pcm.as_ptr(),
                (pcm.len() / self.channels) as i32,
                dst[start..].as_mut_ptr(),
                MAX_ENCODED_BYTES as i32,
            )
        };
        if n < 0 {
            dst.truncate(start);
            return Err(code("opus_encode", n));
        }
        dst.truncate(start + n as usize);
        Ok(())
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // SAFETY: created by opus_encoder_create, destroyed once.
        unsafe { ffi::opus_encoder_destroy(self.st.as_ptr()) }
    }
}

/// An `OpusDecoder` at 48 kHz.
pub struct Decoder {
    st: NonNull<ffi::OpusDecoder>,
    channels: usize,
}

// SAFETY: as for Encoder.
unsafe impl Send for Decoder {}

impl Decoder {
    pub fn new(channels: usize) -> Result<Decoder, LibopusError> {
        let mut err = 0;
        // SAFETY: valid arguments and an out pointer to a live i32.
        let st = unsafe { ffi::opus_decoder_create(RATE, channels as i32, &mut err) };
        match NonNull::new(st) {
            Some(st) if err == ffi::OPUS_OK => Ok(Decoder { st, channels }),
            _ => Err(code("opus_decoder_create", err)),
        }
    }

    /// `OPUS_RESET_STATE`.
    pub fn reset(&mut self) -> Result<(), LibopusError> {
        // SAFETY: OPUS_RESET_STATE takes no argument.
        let r = unsafe { ffi::opus_decoder_ctl(self.st.as_ptr(), ffi::OPUS_RESET_STATE) };
        if r != ffi::OPUS_OK {
            return Err(code("decoder reset", r));
        }
        Ok(())
    }

    /// Decodes `packet` (`None` asks for concealment) into at most
    /// `frame_size` samples per channel, appended to `dst`; returns the
    /// samples per channel. With `fec`, the packet is the one after the loss
    /// and libopus recovers the lost audio from its in-band FEC where it has
    /// any, concealing the rest.
    pub fn decode(
        &mut self,
        dst: &mut Vec<i16>,
        packet: Option<&[u8]>,
        frame_size: usize,
        fec: bool,
    ) -> Result<usize, LibopusError> {
        if frame_size > MAX_FRAME_SAMPLES || packet.is_some_and(|p| p.len() > i32::MAX as usize) {
            return Err(LibopusError("decode request out of range".into()));
        }
        let (ptr, len) = match packet {
            Some(p) => (p.as_ptr(), p.len() as i32),
            None => (std::ptr::null(), 0),
        };
        let start = dst.len();
        dst.resize(start + frame_size * self.channels, 0);
        // SAFETY: data is null or len readable bytes; pcm has room for
        // frame_size samples per channel.
        let n = unsafe {
            ffi::opus_decode(
                self.st.as_ptr(),
                ptr,
                len,
                dst[start..].as_mut_ptr(),
                frame_size as i32,
                i32::from(fec),
            )
        };
        if n < 0 {
            dst.truncate(start);
            return Err(code("opus_decode", n));
        }
        dst.truncate(start + n as usize * self.channels);
        Ok(n as usize)
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        // SAFETY: created by opus_decoder_create, destroyed once.
        unsafe { ffi::opus_decoder_destroy(self.st.as_ptr()) }
    }
}
