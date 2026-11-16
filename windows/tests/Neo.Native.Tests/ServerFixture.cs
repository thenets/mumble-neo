using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Neo.Native.Tests;

/// <summary>
/// A real mumble-neo server for the tests tagged <c>Category=Server</c>: the
/// binary <c>make windows-test</c> builds (<c>windows/native/mumble-neo-server</c>,
/// or <c>NEO_SERVER_BIN</c>), on a free loopback port with a fresh data dir,
/// stopped when the collection ends.
/// </summary>
public sealed class ServerFixture : IAsyncLifetime
{
    private Process? _process;
    private readonly StringBuilder _log = new();

    public string Address { get; private set; } = "";

    public int Port { get; private set; }

    public string DataDir { get; private set; } = "";

    /// <summary>The server's log so far (for failure messages).</summary>
    public string Log
    {
        get
        {
            lock (_log)
            {
                return _log.ToString();
            }
        }
    }

    /// <summary>The server binary, or null when there is none (the tests are skipped).</summary>
    public static string? Binary { get; } = FindBinary();

    private static string? FindBinary()
    {
        var env = Environment.GetEnvironmentVariable("NEO_SERVER_BIN");
        if (!string.IsNullOrEmpty(env))
        {
            return File.Exists(env) ? env : null;
        }
        var name = OperatingSystem.IsWindows() ? "mumble-neo-server.exe" : "mumble-neo-server";
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var path = Path.Combine(dir.FullName, "windows", "native", name);
            if (File.Exists(path))
            {
                return path;
            }
        }
        return null;
    }

    public async Task InitializeAsync()
    {
        if (Binary is null)
        {
            return;
        }
        // Scratch space inside the test's bin/ folder (gitignored), never /tmp.
        DataDir = Path.Combine(AppContext.BaseDirectory, "server-data", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(DataDir);
        // A port taken between picking and binding: pick another (as web/integration/run.sh).
        for (var attempt = 1; ; attempt++)
        {
            var port = FreePort();
            if (await TryStart(port))
            {
                Port = port;
                Address = $"127.0.0.1:{port}";
                return;
            }
            if (attempt == 5 || !Log.Contains("address already in use", StringComparison.Ordinal))
            {
                throw new InvalidOperationException($"the server did not start:\n{Log}");
            }
        }
    }

    /// <summary>
    /// Stops the server and starts it again on the same port and data dir
    /// (same certificate, same channels): a server restart as clients see it.
    /// <paramref name="whileStopped"/> runs in between.
    /// </summary>
    public async Task RestartAsync(Func<Task>? whileStopped = null)
    {
        Stop();
        if (whileStopped is not null)
        {
            await whileStopped();
        }
        // The port was just released: a few tries in case the OS lingers on it.
        for (var attempt = 1; ; attempt++)
        {
            if (await TryStart(Port))
            {
                return;
            }
            if (attempt == 5)
            {
                throw new InvalidOperationException($"the server did not restart:\n{Log}");
            }
            await Task.Delay(500);
        }
    }

    /// <summary>
    /// The server's admin command on its data dir, with the server stopped
    /// meanwhile (as macos/test/e2e-voice.mjs does): e.g. <c>"channel", "Side"</c>.
    /// </summary>
    public Task AdminAsync(params string[] args) => RestartAsync(async () =>
    {
        var psi = new ProcessStartInfo(Binary!)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        psi.ArgumentList.Add("admin");
        foreach (var a in args)
        {
            psi.ArgumentList.Add(a);
        }
        psi.ArgumentList.Add("-data-dir");
        psi.ArgumentList.Add(DataDir);
        using var p = Process.Start(psi)!;
        var output = p.StandardOutput.ReadToEndAsync();
        var errors = p.StandardError.ReadToEndAsync();
        await p.WaitForExitAsync();
        if (p.ExitCode != 0)
        {
            throw new InvalidOperationException($"admin {string.Join(' ', args)} failed: {await output}{await errors}");
        }
    });

    private async Task<bool> TryStart(int port)
    {
        var psi = new ProcessStartInfo(Binary!)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var a in new[] { "-listen", $"127.0.0.1:{port}", "-data-dir", DataDir, "-log-level", "info", "-mumble-classic=false" })
        {
            psi.ArgumentList.Add(a);
        }
        var p = Process.Start(psi)!;
        p.OutputDataReceived += (_, e) => Append(e.Data);
        p.ErrorDataReceived += (_, e) => Append(e.Data);
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
        _process = p;

        using var handler = new HttpClientHandler { ServerCertificateCustomValidationCallback = (_, _, _, _) => true };
        using var http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(2) };
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(20);
        while (DateTime.UtcNow < deadline)
        {
            if (p.HasExited)
            {
                return false;
            }
            try
            {
                using var r = await http.GetAsync(new Uri($"https://127.0.0.1:{port}/healthz"));
                if (r.IsSuccessStatusCode)
                {
                    return true;
                }
            }
            catch (HttpRequestException)
            {
            }
            catch (TaskCanceledException)
            {
            }
            await Task.Delay(100);
        }
        Stop();
        return false;
    }

    private void Append(string? line)
    {
        if (line is null)
        {
            return;
        }
        lock (_log)
        {
            _log.AppendLine(line);
        }
    }

    private static int FreePort()
    {
        using var l = new TcpListener(IPAddress.Loopback, 0);
        l.Start();
        return ((IPEndPoint)l.LocalEndpoint).Port;
    }

    private void Stop()
    {
        var p = _process;
        _process = null;
        if (p is null)
        {
            return;
        }
        try
        {
            if (!p.HasExited)
            {
                p.Kill(entireProcessTree: true);
                p.WaitForExit(5000);
            }
        }
        catch (InvalidOperationException)
        {
        }
        p.Dispose();
    }

    public Task DisposeAsync()
    {
        Stop();
        // Only the folder this fixture created, strictly inside bin/.
        var root = Path.Combine(AppContext.BaseDirectory, "server-data") + Path.DirectorySeparatorChar;
        if (DataDir.Length > root.Length && DataDir.StartsWith(root, StringComparison.Ordinal) && Directory.Exists(DataDir))
        {
            Directory.Delete(DataDir, recursive: true);
        }
        return Task.CompletedTask;
    }
}

[CollectionDefinition(Name)]
public sealed class ServerCollection : ICollectionFixture<ServerFixture>
{
    public const string Name = "real server";
}

/// <summary>A fact that needs the real server: skipped when there is no server binary.</summary>
public sealed class ServerFactAttribute : FactAttribute
{
    public ServerFactAttribute()
    {
        if (ServerFixture.Binary is null)
        {
            Skip = "no server binary (make windows-test builds windows/native/mumble-neo-server; or set NEO_SERVER_BIN)";
        }
    }
}
