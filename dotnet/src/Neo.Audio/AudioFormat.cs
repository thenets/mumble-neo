namespace Neo.Audio;

/// <summary>The voice format of the whole pipeline: 48 kHz, 20 ms frames.</summary>
public static class AudioFormat
{
    public const int SampleRate = 48_000;
    public const int FrameMs = 20;
    public const int FrameSamples = SampleRate * FrameMs / 1000;
}
