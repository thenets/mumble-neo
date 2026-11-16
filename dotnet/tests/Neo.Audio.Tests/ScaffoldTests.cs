namespace Neo.Audio.Tests;

public class ScaffoldTests
{
    [Fact]
    public void FrameIsTwentyMillisecondsAt48k() => Assert.Equal(960, AudioFormat.FrameSamples);
}
