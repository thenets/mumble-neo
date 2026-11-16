namespace Neo.Platform.Tests;

public class ScaffoldTests
{
    [Fact]
    public void DescribesWindows() => Assert.StartsWith("Windows ", OsInfo.Describe());
}
