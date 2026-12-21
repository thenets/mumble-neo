// The server accepts VP9 profile 0 and validates every uncompressed header.
pub(super) fn codec_allowed(codec: &str) -> bool {
    matches!(
        codec.as_bytes(),
        [
            b'v',
            b'p',
            b'0',
            b'9',
            b'.',
            b'0',
            b'0',
            b'.',
            b'0'..=b'9',
            b'0'..=b'9',
            b'.',
            b'0',
            b'8'
        ]
    )
}

#[cfg(test)]
pub(super) fn valid(data: &[u8], width: u32, height: u32, key: bool) -> bool {
    parse(data, width, height).is_some_and(|actual| actual == key)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum GopError {
    InvalidFrame,
    MissingKeyframe,
    UnexpectedKeyframe,
    InvalidTemporalLayer,
}

enum GopState {
    AwaitingKeyframe,
    AwaitingDelta,
    Failed(GopError),
}

/// Validates one layer's GOP stream. The first failure ends the GOP.
pub(super) struct Gop {
    width: u32,
    height: u32,
    temporal_layers: u32,
    state: GopState,
}

impl Gop {
    pub fn new(width: u32, height: u32, temporal_layers: u32) -> Self {
        Self {
            width,
            height,
            temporal_layers: temporal_layers.max(1),
            state: GopState::AwaitingKeyframe,
        }
    }

    pub fn check(&mut self, data: &[u8], marked_key: bool, temporal: u8) -> Result<(), GopError> {
        let first = match self.state {
            GopState::AwaitingKeyframe => true,
            GopState::AwaitingDelta => false,
            GopState::Failed(error) => return Err(error),
        };
        let error = match parse(data, self.width, self.height) {
            None => GopError::InvalidFrame,
            Some(key) if first && (!marked_key || !key) => GopError::MissingKeyframe,
            Some(key) if !first && (marked_key || key) => GopError::UnexpectedKeyframe,
            Some(_) if u32::from(temporal) >= self.temporal_layers || (first && temporal != 0) => {
                GopError::InvalidTemporalLayer
            }
            Some(_) => {
                self.state = GopState::AwaitingDelta;
                return Ok(());
            }
        };
        self.state = GopState::Failed(error);
        Err(error)
    }
}

fn marker(byte: u8) -> bool {
    byte & 0xe0 == 0xc0
}

fn parse(data: &[u8], w: u32, h: u32) -> Option<bool> {
    if !(1..=65536).contains(&w) || !(1..=65536).contains(&h) {
        return None;
    }
    let last = *data.last()?;
    if !marker(last) {
        return Some(header(data, w, h)?.0);
    }
    let count = usize::from(last & 7) + 1;
    let stride = usize::from((last >> 3) & 3) + 1;
    let (mut body, index) = data.split_at_checked(data.len().checked_sub(2 + count * stride)?)?;
    if index[0] != last {
        return None;
    }
    let (mut key, mut shown) = (false, false);
    for (i, entry) in index[1..index.len() - 1].chunks_exact(stride).enumerate() {
        let mut size = [0; 4];
        size[..stride].copy_from_slice(entry);
        let (packet, remaining) = body.split_at_checked(u32::from_le_bytes(size) as usize)?;
        body = remaining;
        if marker(*packet.last()?) {
            return None;
        }
        let (packet_key, packet_shown) = header(packet, w, h)?;
        if (i > 0 && packet_key) || (shown && packet_shown) {
            return None;
        }
        key |= packet_key;
        shown |= packet_shown;
    }
    body.is_empty().then_some(key)
}

struct Bits<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl Bits<'_> {
    fn take(&mut self, count: usize) -> Option<u32> {
        if self.pos + count > self.bytes.len() * 8 {
            return None;
        }
        let mut value = 0;
        for p in self.pos..self.pos + count {
            value = (value << 1) | u32::from((self.bytes[p / 8] >> (7 - p % 8)) & 1);
        }
        self.pos += count;
        Some(value)
    }

    fn flag(&mut self) -> Option<bool> {
        Some(self.take(1)? == 1)
    }

    fn size(&mut self) -> Option<(u32, u32)> {
        Some((self.take(16)? + 1, self.take(16)? + 1))
    }

    fn render(&mut self, w: u32, h: u32) -> Option<()> {
        if self.flag()? {
            let (rw, rh) = self.size()?;
            if rw > w || rh > h {
                return None;
            }
        }
        Some(())
    }

    fn optional(&mut self, count: usize) -> Option<()> {
        if self.flag()? {
            self.take(count)?;
        }
        Some(())
    }
}

fn header(data: &[u8], w: u32, h: u32) -> Option<(bool, bool)> {
    let mut r = Bits {
        bytes: data,
        pos: 0,
    };
    if r.take(2)? != 2 || r.take(2)? != 0 {
        return None;
    }
    if r.flag()? {
        return (data.len() == 1).then_some((false, true));
    }
    let (key, shown, resilient) = (!r.flag()?, r.flag()?, r.flag()?);
    if key {
        if r.take(24)? != 0x498342 || r.take(3)? >= 6 {
            return None;
        }
        r.take(1)?; // Color range.
        if r.size()? != (w, h) {
            return None;
        }
        r.render(w, h)?;
    } else {
        let intra = !shown && r.flag()?;
        if !resilient {
            r.take(2)?;
        }
        if intra {
            if r.take(24)? != 0x498342 {
                return None;
            }
            r.take(8)?;
            if r.size()? != (w, h) {
                return None;
            }
            r.render(w, h)?;
        } else {
            r.take(20)?; // Refresh flags and references.
            let mut found = false;
            for _ in 0..3 {
                if r.flag()? {
                    found = true;
                    break;
                }
            }
            if !found && r.size()? != (w, h) {
                return None;
            }
            r.render(w, h)?;
            r.take(1)?;
            if !r.flag()? {
                r.take(2)?;
            }
        }
    }
    if !resilient {
        r.take(2)?;
    }
    r.take(2)?; // Frame context.
    r.take(9)?; // Loop filter.
    if r.flag()? && r.flag()? {
        for _ in 0..6 {
            r.optional(7)?;
        }
    }
    r.take(8)?; // Base quantizer.
    for _ in 0..3 {
        r.optional(5)?;
    }
    if r.flag()? {
        // Segmentation.
        if r.flag()? {
            for _ in 0..7 {
                r.optional(8)?;
            }
            if r.flag()? {
                for _ in 0..3 {
                    r.optional(8)?;
                }
            }
        }
        if r.flag()? {
            r.take(1)?;
            for _ in 0..8 {
                for bits in [9, 7, 2, 0] {
                    r.optional(bits)?;
                }
            }
        }
    }
    let superblocks = w.div_ceil(64);
    let mut min_cols = 0;
    while 64 << min_cols < superblocks {
        min_cols += 1;
    }
    let mut max_cols = 0;
    while superblocks >> (max_cols + 1) >= 4 {
        max_cols += 1;
    }
    for _ in min_cols..max_cols {
        if !r.flag()? {
            break;
        }
    }
    r.optional(1)?; // Tile rows.
    let compressed_len = r.take(16)? as usize;
    if r.take((8 - r.pos % 8) % 8)? != 0 {
        return None;
    }
    (compressed_len > 0 && compressed_len < data.len() - r.pos / 8).then_some((key, shown))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use std::path::Path;

    const KEY: &[u8] = include_bytes!("../../../../server/internal/vp9/testdata/real/s320-00.bin");
    const DELTA: &[u8] =
        include_bytes!("../../../../server/internal/vp9/testdata/real/s320-01.bin");

    #[derive(Deserialize)]
    struct Declaration {
        width: u32,
        height: u32,
        #[serde(default, rename = "temporalLayers")]
        temporal_layers: u32,
    }

    #[derive(Deserialize)]
    struct FrameInfo {
        keyframe: bool,
    }

    #[derive(Deserialize)]
    struct FrameVector {
        name: String,
        file: String,
        decl: Declaration,
        verdict: String,
        info: Option<FrameInfo>,
    }

    #[derive(Deserialize)]
    struct GopFrame {
        file: String,
        k: bool,
        #[serde(default)]
        t: u8,
        verdict: String,
    }

    #[derive(Deserialize)]
    struct GopVector {
        name: String,
        decl: Declaration,
        frames: Vec<GopFrame>,
    }

    fn fixture(file: &str) -> Vec<u8> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../server/internal/vp9/testdata");
        std::fs::read(root.join(file)).unwrap_or_else(|error| panic!("{file}: {error}"))
    }

    #[test]
    fn matches_go_frame_and_gop_vectors() {
        #[derive(Deserialize)]
        struct Manifest {
            vectors: Vec<FrameVector>,
            gops: Vec<GopVector>,
        }

        let manifest: Manifest = serde_json::from_str(include_str!(
            "../../../../server/internal/vp9/testdata/manifest.json"
        ))
        .unwrap();
        assert!(manifest.vectors.len() >= 100 && !manifest.gops.is_empty());
        for vector in manifest.vectors {
            let expected = match (vector.verdict.as_str(), vector.info) {
                ("ok", Some(info)) => Some(info.keyframe),
                ("invalid", None) => None,
                _ => panic!("{} has an invalid verdict", vector.name),
            };
            assert_eq!(
                parse(
                    &fixture(&vector.file),
                    vector.decl.width,
                    vector.decl.height
                ),
                expected,
                "{}",
                vector.name
            );
        }
        for vector in manifest.gops {
            let decl = vector.decl;
            let mut gop = Gop::new(decl.width, decl.height, decl.temporal_layers);
            let mut first_error = None;
            for (index, frame) in vector.frames.into_iter().enumerate() {
                let expected = match frame.verdict.as_str() {
                    "ok" => Ok(()),
                    "invalid" => Err(GopError::InvalidFrame),
                    "not-keyframe" => Err(GopError::MissingKeyframe),
                    "unexpected-keyframe" => Err(GopError::UnexpectedKeyframe),
                    "bad-temporal" => Err(GopError::InvalidTemporalLayer),
                    "invalid-stream" => Err(first_error.expect("earlier frame failure")),
                    verdict => panic!("{} has an invalid verdict {verdict}", vector.name),
                };
                assert_eq!(
                    gop.check(&fixture(&frame.file), frame.k, frame.t),
                    expected,
                    "{} frame {index} ({})",
                    vector.name,
                    frame.file,
                );
                if let Err(error) = expected {
                    first_error.get_or_insert(error);
                }
            }
        }
    }

    #[test]
    fn validates_existing_frame_and_superframe_index() {
        assert!(valid(&[0x88], 16, 16, false));
        assert!(!valid(&[0x88], 16, 16, true));
        assert!(valid(&[0x88, 0xc0, 1, 0xc0], 16, 16, false));
        assert!(!valid(&[0x88, 0xc0, 2, 0xc0], 16, 16, false));
        assert!(!valid(&[0x88, 0x88, 0xc1, 1, 1, 0xc1], 16, 16, false));
    }

    #[test]
    fn gop_requires_matching_key_flags_and_remembers_the_first_error() {
        for (data, marked_key) in [(DELTA, true), (KEY, false), (DELTA, false)] {
            let mut gop = Gop::new(320, 180, 3);
            assert_eq!(
                gop.check(data, marked_key, 1),
                Err(GopError::MissingKeyframe)
            );
            assert_eq!(gop.check(KEY, true, 0), Err(GopError::MissingKeyframe));
        }
        for (data, marked_key) in [(DELTA, true), (KEY, false), (KEY, true)] {
            let mut gop = Gop::new(320, 180, 3);
            assert_eq!(gop.check(KEY, true, 0), Ok(()));
            assert_eq!(gop.check(DELTA, false, 2), Ok(()));
            assert_eq!(
                gop.check(data, marked_key, 1),
                Err(GopError::UnexpectedKeyframe)
            );
            assert_eq!(
                gop.check(DELTA, false, 0),
                Err(GopError::UnexpectedKeyframe)
            );
        }
    }

    #[test]
    fn gop_checks_the_bitstream_and_temporal_layers() {
        let mut bad_frame = Gop::new(320, 180, 3);
        assert_eq!(
            bad_frame.check(&KEY[..17], false, 3),
            Err(GopError::InvalidFrame)
        );
        assert_eq!(bad_frame.check(KEY, true, 0), Err(GopError::InvalidFrame));

        let mut bad_key = Gop::new(320, 180, 3);
        assert_eq!(
            bad_key.check(KEY, true, 1),
            Err(GopError::InvalidTemporalLayer)
        );

        for layers in 0_u8..=3 {
            let mut gop = Gop::new(320, 180, u32::from(layers));
            assert_eq!(gop.check(KEY, true, 0), Ok(()));
            for temporal in 0..layers.max(1) {
                assert_eq!(gop.check(DELTA, false, temporal), Ok(()));
            }
            assert_eq!(
                gop.check(DELTA, false, layers.max(1)),
                Err(GopError::InvalidTemporalLayer)
            );
            assert_eq!(
                gop.check(DELTA, false, 0),
                Err(GopError::InvalidTemporalLayer)
            );
        }
    }
}
