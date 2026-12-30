//! IVF (Go: `transcode/ivf.go`), the container on both ends of the ffmpeg
//! pipe: a 32-byte file header, then per frame a 12-byte header (size u32,
//! pts u64, little endian) and the frame. It needs no probing, has no index
//! to seek back to and carries a pts per frame, so it streams through a pipe
//! frame by frame.

use std::io::Read;

pub const FILE_HEADER_LEN: usize = 32;
pub const FRAME_HEADER_LEN: usize = 12;

/// Why a read stopped (Go: `io.EOF`, `io.ErrUnexpectedEOF`, `errIVF`, or
/// the reader's own error).
#[derive(Debug)]
pub enum IvfError {
    /// The stream ended between frames (or before the file header).
    Eof,
    /// The stream ended inside a header or a frame.
    UnexpectedEof,
    /// Not IVF, or a frame of 0 or more than the limit's bytes.
    Bad,
    Io(std::io::Error),
}

impl std::fmt::Display for IvfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IvfError::Eof => f.write_str("EOF"),
            IvfError::UnexpectedEof => f.write_str("unexpected EOF"),
            IvfError::Bad => f.write_str("transcode: bad IVF stream"),
            IvfError::Io(e) => write!(f, "{e}"),
        }
    }
}

/// The header of a VP9 IVF stream of the given size whose pts unit is
/// `num`/`den` seconds.
pub fn file_header(width: u32, height: u32, den: u32, num: u32) -> Vec<u8> {
    let mut h = vec![0u8; FILE_HEADER_LEN];
    h[..4].copy_from_slice(b"DKIF");
    h[4..6].copy_from_slice(&0u16.to_le_bytes()); // version
    h[6..8].copy_from_slice(&32u16.to_le_bytes()); // header length
    h[8..12].copy_from_slice(b"VP90");
    h[12..14].copy_from_slice(&(width as u16).to_le_bytes());
    h[14..16].copy_from_slice(&(height as u16).to_le_bytes());
    h[16..20].copy_from_slice(&den.to_le_bytes()); // time base denominator (rate)
    h[20..24].copy_from_slice(&num.to_le_bytes()); // time base numerator (scale)
    // [24..28] frame count and [28..32] unused stay 0: unknown on a pipe.
    h
}

/// A frame header followed by `data`, in one buffer.
pub fn frame(pts: i64, data: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(FRAME_HEADER_LEN + data.len());
    b.extend_from_slice(&(data.len() as u32).to_le_bytes());
    b.extend_from_slice(&(pts as u64).to_le_bytes());
    b.extend_from_slice(data);
    b
}

/// Reads an IVF stream.
pub struct Reader<R> {
    r: R,
    den: u32,
    num: u32,
    max_frame: usize,
}

/// Fills `buf`: `Eof` when nothing at all was read, `UnexpectedEof` when
/// part of it was (Go `io.ReadFull`).
fn read_full<R: Read>(r: &mut R, buf: &mut [u8]) -> Result<(), IvfError> {
    let mut n = 0;
    while n < buf.len() {
        match r.read(&mut buf[n..]) {
            Ok(0) => {
                return Err(if n == 0 {
                    IvfError::Eof
                } else {
                    IvfError::UnexpectedEof
                });
            }
            Ok(k) => n += k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(IvfError::Io(e)),
        }
    }
    Ok(())
}

impl<R: Read> Reader<R> {
    pub fn new(r: R, max_frame: usize) -> Reader<R> {
        Reader {
            r,
            den: 0,
            num: 0,
            max_frame,
        }
    }

    /// A reader whose time base is already known (tests).
    #[cfg(test)]
    pub fn with_time_base(r: R, den: u32, num: u32) -> Reader<R> {
        Reader {
            r,
            den,
            num,
            max_frame: 0,
        }
    }

    pub fn into_inner(self) -> R {
        self.r
    }

    /// Reads and checks the file header.
    pub fn read_header(&mut self) -> Result<(), IvfError> {
        let mut h = [0u8; FILE_HEADER_LEN];
        read_full(&mut self.r, &mut h)?;
        if &h[..4] != b"DKIF" || &h[8..12] != b"VP90" {
            return Err(IvfError::Bad);
        }
        let hl = usize::from(u16::from_le_bytes([h[6], h[7]]));
        if !(FILE_HEADER_LEN..=1024).contains(&hl) {
            return Err(IvfError::Bad);
        }
        self.den = u32::from_le_bytes([h[16], h[17], h[18], h[19]]);
        self.num = u32::from_le_bytes([h[20], h[21], h[22], h[23]]);
        if self.den == 0 || self.num == 0 {
            return Err(IvfError::Bad);
        }
        if hl > FILE_HEADER_LEN {
            let mut rest = vec![0u8; hl - FILE_HEADER_LEN];
            read_full(&mut self.r, &mut rest).map_err(|e| match e {
                IvfError::Eof => IvfError::UnexpectedEof,
                e => e,
            })?;
        }
        Ok(())
    }

    /// Reads one frame into a new buffer and returns it with its pts in
    /// microseconds.
    pub fn next_frame(&mut self) -> Result<(Vec<u8>, i64), IvfError> {
        let mut h = [0u8; FRAME_HEADER_LEN];
        read_full(&mut self.r, &mut h)?;
        let n = u32::from_le_bytes([h[0], h[1], h[2], h[3]]) as usize;
        if n == 0 || n > self.max_frame {
            return Err(IvfError::Bad);
        }
        let mut pts_b = [0u8; 8];
        pts_b.copy_from_slice(&h[4..12]);
        let pts = u64::from_le_bytes(pts_b) as i64;
        let mut b = vec![0u8; n];
        read_full(&mut self.r, &mut b).map_err(|e| match e {
            IvfError::Eof => IvfError::UnexpectedEof,
            e => e,
        })?;
        Ok((b, self.micros(pts)))
    }

    /// A pts in `num`/`den` seconds in microseconds, without overflowing
    /// for any realistic pts.
    pub fn micros(&self, pts: i64) -> i64 {
        let (den, num) = (i64::from(self.den), i64::from(self.num));
        pts / den * 1_000_000 * num + pts % den * 1_000_000 * num / den
    }
}
