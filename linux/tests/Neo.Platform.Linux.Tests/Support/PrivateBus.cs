// A private dbus-daemon for a test: a bus with nothing on it and nothing
// activatable (no StatusNotifierWatcher, no portal; the stock session
// config would D-Bus-activate xdg-desktop-portal), to check how the
// services report "unavailable". Killed when disposed.

using System.Diagnostics;

namespace Neo.Platform.Linux.Tests;

public sealed class PrivateBus : IDisposable
{
    private const string Config = """
        <!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
         "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
        <busconfig>
          <type>session</type>
          <listen>unix:tmpdir=/tmp</listen>
          <auth>EXTERNAL</auth>
          <policy context="default">
            <allow send_destination="*" eavesdrop="true"/>
            <allow eavesdrop="true"/>
            <allow own="*"/>
          </policy>
        </busconfig>
        """;

    private readonly Process _process;
    private readonly string _config;

    private PrivateBus(Process p, string config, string address)
    {
        _process = p;
        _config = config;
        Address = address;
    }

    public string Address { get; }

    public static PrivateBus Start()
    {
        var config = Path.Combine(Path.GetTempPath(), $"neo-private-bus-{Guid.NewGuid():N}.conf");
        File.WriteAllText(config, Config);
        var psi = new ProcessStartInfo("dbus-daemon", $"--config-file={config} --nofork --nopidfile --print-address=1")
        {
            RedirectStandardOutput = true,
            UseShellExecute = false,
        };
        var p = Process.Start(psi) ?? throw new InvalidOperationException("dbus-daemon did not start");
        var line = p.StandardOutput.ReadLine();
        if (string.IsNullOrEmpty(line))
        {
            p.Kill();
            File.Delete(config);
            throw new InvalidOperationException("dbus-daemon printed no address");
        }
        return new PrivateBus(p, config, line.Trim());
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
        File.Delete(_config);
    }
}
