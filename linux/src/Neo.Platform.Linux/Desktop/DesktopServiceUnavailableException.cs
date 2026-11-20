namespace Neo.Platform.Linux.Desktop;

/// <summary>
/// Why a desktop service cannot be used here (no session bus, no portal, no
/// StatusNotifierWatcher, a missing library): the message is the sentence the
/// app shows or logs, as Windows reports a refused keyboard hook.
/// </summary>
public sealed class DesktopServiceUnavailableException : Exception
{
    public DesktopServiceUnavailableException(string message) : base(message) { }

    public DesktopServiceUnavailableException(string message, Exception inner) : base(message, inner) { }
}
