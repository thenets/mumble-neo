import COpus

/// The vendored codec's facts (the hello window shows the version). The
/// codec wrappers themselves are OpusVoiceEncoder / OpusVoiceDecoder.
public enum OpusInfo {
    /// `opus_get_version_string()`, e.g. "libopus 1.5.2".
    public static var version: String { String(cString: opus_get_version_string()) }

    /// Voice frames are 20 ms at 48 kHz mono (docs/protocol.md section 5).
    public static let sampleRate: Int32 = OpusVoice.sampleRate
    public static let frameSamples = OpusVoice.frameSamples
}
