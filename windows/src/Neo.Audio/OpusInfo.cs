namespace Neo.Audio;

/// <summary>
/// The vendored codec's facts (the hello window shows the version). The
/// codec wrappers themselves are OpusVoiceEncoder / OpusVoiceDecoder.
/// </summary>
public static class OpusInfo
{
    /// <summary><c>opus_get_version_string()</c>, e.g. "libopus 1.5.2".</summary>
    public static string Version => Neo.Native.Opus.Version;

    /// <summary>Voice frames are 20 ms at 48 kHz mono (docs/protocol.md section 5).</summary>
    public const int SampleRate = OpusVoice.SampleRate;
    public const int FrameSamples = OpusVoice.FrameSamples;
}
