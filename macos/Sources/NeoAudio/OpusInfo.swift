import COpus

/// The audio pipeline (AVAudioEngine, Opus, playout) lands here in phase 1
/// lane B. For now: the vendored codec's facts, so the target links libopus.
public enum OpusInfo {
    /// `opus_get_version_string()`, e.g. "libopus 1.5.2".
    public static var version: String { String(cString: opus_get_version_string()) }

    /// Voice frames are 20 ms at 48 kHz mono (docs/protocol.md section 5).
    public static let sampleRate: Int32 = 48_000
    public static let frameSamples = 960
}
