namespace Neo.Platform;

/// <summary>The OS line sent in ClientConfig.os, e.g. "Windows 10.0.26100".</summary>
public static class OsInfo
{
    public static string Describe() => $"Windows {Environment.OSVersion.Version}";
}
