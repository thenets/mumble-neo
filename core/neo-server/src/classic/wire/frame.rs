//! TCP control framing (big endian):
//!
//! ```text
//! [type u16][length u32][payload: length bytes]
//! ```
//!
//! The payload is the protobuf encoding of the message for that type, except
//! for UDPTunnel, whose payload is a raw voice or ping packet in the same
//! format as on UDP but not encrypted (`pb::UdpTunnel::packet` is never
//! protobuf-encoded on the wire, whatever Mumble.proto suggests).

use std::fmt;
use std::io;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

use super::types::{DecodeError, Message, MessageType, decode};

/// The size of a frame header: type u16 and length u32.
pub const HEADER_SIZE: usize = 6;

/// The largest payload a [`Reader`] accepts unless told otherwise:
/// murmur's own limit (0x7fffff, src/Connection.cpp), so anything a stock
/// server would take fits.
pub const DEFAULT_MAX_FRAME_SIZE: usize = 0x7f_ffff;

/// One control frame: its type and its raw payload.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Frame {
    pub message_type: MessageType,
    pub payload: Vec<u8>,
}

/// What reading or decoding a frame can fail with. Every error but
/// [`FrameError::Decode`] means the connection is broken.
#[derive(Debug)]
pub enum FrameError {
    /// A clean end of stream before any byte of a frame (Go: `io.EOF`).
    Eof,
    /// The stream ended inside a frame (Go: `io.ErrUnexpectedEOF`).
    UnexpectedEof,
    /// The declared payload length is over the limit (Go:
    /// `ErrFrameTooLarge`); the payload is not read.
    TooLarge { message_type: MessageType, len: u64 },
    /// The payload is not a valid message of its type (the frame was
    /// consumed; upstream drops the connection).
    Decode {
        message_type: MessageType,
        error: DecodeError,
    },
    /// The stream failed.
    Io(io::Error),
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FrameError::Eof => f.write_str("EOF"),
            FrameError::UnexpectedEof => f.write_str("unexpected EOF"),
            FrameError::TooLarge { message_type, len } => write!(
                f,
                "mumblewire: control frame too large: {message_type} of {len} bytes"
            ),
            FrameError::Decode {
                message_type,
                error,
            } => write!(f, "mumblewire: decode {message_type}: {error}"),
            FrameError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for FrameError {}

impl From<io::Error> for FrameError {
    fn from(e: io::Error) -> FrameError {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            FrameError::UnexpectedEof
        } else {
            FrameError::Io(e)
        }
    }
}

/// Appends the header and payload of one frame to `dst`. The payload must
/// be under 4 GiB (every caller's is far below).
pub fn append_frame(dst: &mut Vec<u8>, t: MessageType, payload: &[u8]) {
    dst.extend_from_slice(&t.0.to_be_bytes());
    dst.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    dst.extend_from_slice(payload);
}

/// The same framing over a buffer: the first complete frame in `buf` and
/// the number of bytes it took, `None` when `buf` does not hold a whole
/// frame yet, [`FrameError::TooLarge`] when its declared length is over
/// `max`.
pub fn parse_frame(buf: &[u8], max: usize) -> Result<Option<(Frame, usize)>, FrameError> {
    let Some(hdr) = buf.get(..HEADER_SIZE) else {
        return Ok(None);
    };
    let t = MessageType(u16::from_be_bytes([hdr[0], hdr[1]]));
    let n = u32::from_be_bytes([hdr[2], hdr[3], hdr[4], hdr[5]]);
    if u64::from(n) > max as u64 {
        return Err(FrameError::TooLarge {
            message_type: t,
            len: u64::from(n),
        });
    }
    let end = HEADER_SIZE + n as usize;
    let Some(payload) = buf.get(HEADER_SIZE..end) else {
        return Ok(None);
    };
    Ok(Some((
        Frame {
            message_type: t,
            payload: payload.to_vec(),
        },
        end,
    )))
}

/// Turns a frame into its message: a `UdpTunnel` holding the raw packet for
/// UDPTunnel, the decoded message for the other known types, and `None`
/// (no error) for an unknown type, which the caller may ignore, as Mumble
/// does. Required proto2 fields are enforced, as upstream's
/// `ParseFromArray` does.
pub fn decode_message(f: &Frame) -> Result<Option<Message>, FrameError> {
    decode(f.message_type, &f.payload).map_err(|error| FrameError::Decode {
        message_type: f.message_type,
        error,
    })
}

/// The frame for `m`. A `UdpTunnel`'s packet becomes the raw payload.
pub fn encode_message(m: &Message) -> Frame {
    Frame {
        message_type: m.message_type(),
        payload: m.encode_payload(),
    }
}

/// Reads control frames from a stream, through a 16 KiB buffer, so once a
/// stream is wrapped every read must go through it. The read methods are
/// not cancel safe: run them in a task of their own rather than in a
/// `select!` that may drop them halfway.
pub struct Reader<R> {
    r: BufReader<R>,
    max: usize,
}

impl<R: AsyncRead + Unpin> Reader<R> {
    /// Wraps `r` with a limit of [`DEFAULT_MAX_FRAME_SIZE`].
    pub fn new(r: R) -> Reader<R> {
        Reader {
            r: BufReader::with_capacity(16 << 10, r),
            max: DEFAULT_MAX_FRAME_SIZE,
        }
    }

    /// Changes the largest payload accepted.
    pub fn set_max_frame_size(&mut self, n: usize) {
        self.max = n;
    }

    /// The stream (and whatever the buffer still held is lost).
    pub fn into_inner(self) -> R {
        self.r.into_inner()
    }

    /// Reads the next frame. It fails with [`FrameError::Eof`] only on a
    /// clean end of stream before any byte of a frame,
    /// [`FrameError::UnexpectedEof`] for a truncated frame and
    /// [`FrameError::TooLarge`] for an oversize one (whose payload is not
    /// read).
    pub async fn read_frame(&mut self) -> Result<Frame, FrameError> {
        let mut hdr = [0u8; HEADER_SIZE];
        let mut got = 0;
        while got < HEADER_SIZE {
            match self.r.read(&mut hdr[got..]).await? {
                0 if got == 0 => return Err(FrameError::Eof),
                0 => return Err(FrameError::UnexpectedEof),
                n => got += n,
            }
        }
        let t = MessageType(u16::from_be_bytes([hdr[0], hdr[1]]));
        let n = u32::from_be_bytes([hdr[2], hdr[3], hdr[4], hdr[5]]);
        if u64::from(n) > self.max as u64 {
            return Err(FrameError::TooLarge {
                message_type: t,
                len: u64::from(n),
            });
        }
        let mut payload = vec![0u8; n as usize];
        self.r.read_exact(&mut payload).await?;
        Ok(Frame {
            message_type: t,
            payload,
        })
    }

    /// Reads the next frame and decodes it (see [`decode_message`]). For a
    /// frame of an unknown type it returns the type and `None`: the frame
    /// is consumed and the caller may ignore it, as Mumble does.
    pub async fn read_message(&mut self) -> Result<(MessageType, Option<Message>), FrameError> {
        let f = self.read_frame().await?;
        let m = decode_message(&f)?;
        Ok((f.message_type, m))
    }
}

/// Writes control frames to a stream. Each frame is written whole (and the
/// stream flushed) under a lock, so tasks can share one connection through
/// `&Writer` without interleaving frames.
pub struct Writer<W> {
    inner: tokio::sync::Mutex<(W, Vec<u8>)>,
}

impl<W: AsyncWrite + Unpin> Writer<W> {
    /// Wraps `w`. Nothing is buffered beyond one frame.
    pub fn new(w: W) -> Writer<W> {
        Writer {
            inner: tokio::sync::Mutex::new((w, Vec::new())),
        }
    }

    /// The stream.
    pub fn into_inner(self) -> W {
        self.inner.into_inner().0
    }

    /// Writes one frame.
    pub async fn write_frame(&self, t: MessageType, payload: &[u8]) -> io::Result<()> {
        if payload.len() as u64 > u64::from(u32::MAX) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "mumblewire: control frame too large",
            ));
        }
        let mut g = self.inner.lock().await;
        let (w, buf) = &mut *g;
        buf.clear();
        append_frame(buf, t, payload);
        let res = async {
            w.write_all(buf).await?;
            w.flush().await
        }
        .await;
        if buf.capacity() > 64 << 10 {
            *buf = Vec::new(); // do not pin a large avatar's buffer
        }
        res
    }

    /// Encodes `m` (see [`encode_message`]) and writes it as one frame.
    pub async fn write_message(&self, m: &Message) -> io::Result<()> {
        let f = encode_message(m);
        self.write_frame(f.message_type, &f.payload).await
    }
}
