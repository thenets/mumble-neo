// A private dbus-daemon for a test: a bus with nothing on it (no
// StatusNotifierWatcher, no portal), to check how the services report
// "unavailable". Killed when disposed.

using System.Diagnostics;

namespace Neo.Platform.Linux.Tests;

public sealed class PrivateBus : IDisposable
{
    private readonly Process _process;

    private PrivateBus(Process p, string address)
    {
        _process = p;
        Address = address;
    }

    public string Address { get; }

    public static PrivateBus Start()
    {
        var psi = new ProcessStartInfo("dbus-daemon", "--session --nofork --nopidfile --print-address=1")
        {
            RedirectStandardOutput = true,
            UseShellExecute = false,
        };
        var p = Process.Start(psi) ?? throw new InvalidOperationException("dbus-daemon did not start");
        var line = p.StandardOutput.ReadLine();
        if (string.IsNullOrEmpty(line))
        {
            p.Kill();
            throw new InvalidOperationException("dbus-daemon printed no address");
        }
        return new PrivateBus(p, line.Trim());
    }

    public void Dispose()
    {
        try
        {
            if (!_process.HasExited) _process.Kill();
            _process.WaitForExit(2000);
        }
        catch (InvalidOperationException)
        {
        }
        _process.Dispose();
    }
}
