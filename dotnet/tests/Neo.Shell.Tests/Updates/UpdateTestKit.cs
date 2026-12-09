// Helpers for Neo.Update's tests: the fixtures, a throwaway ed25519 key that
// signs like `dist` does, an in-memory site served through HttpClient, and a
// scratch directory.
//
// Fixtures/vector: a site published by the real `dist` tool on a throwaway
// key (`dist keygen --key <scratch>/test.key`, then `dist publish --config
// /dev/null --key <scratch>/test.key --remote <scratch>/site --base-url
// http://127.0.0.1:8765 --version 0.0.2 --build 900 --channel beta` of a
// two-file zip). pubkey.txt is its public half; the private half was not
// kept. Never the site's key.
// Fixtures/real-beta: dist.thenets.org's beta manifest and signature as
// published for 0.1.0 (build 848), checked with the key compiled into the app.

using System.Net;
using System.Security.Cryptography;
using System.Text;
using Neo.Update;
using Org.BouncyCastle.Math.EC.Rfc8032;

namespace Neo.Shell.Tests.Updates;

internal static class Fixtures
{
    public static string Dir(string name) => Path.Combine(AppContext.BaseDirectory, "Updates", "Fixtures", name);

    public static byte[] Bytes(string dir, string file) => File.ReadAllBytes(Path.Combine(Dir(dir), file));

    public static string Text(string dir, string file) => File.ReadAllText(Path.Combine(Dir(dir), file));

    public static byte[] VectorKey => Signatures.PublicKey(Text("vector", "pubkey.txt"))!;

    public static byte[] SiteKey => Signatures.PublicKey(Signatures.SitePublicKey)!;
}

/// <summary>A throwaway signing key, signing as dist does (pure ed25519, base64).</summary>
internal sealed class TestKey
{
    private readonly byte[] _seed = RandomNumberGenerator.GetBytes(32);

    public byte[] Public
    {
        get
        {
            var pk = new byte[32];
            Ed25519.GeneratePublicKey(_seed, 0, pk, 0);
            return pk;
        }
    }

    public string PublicBase64 => Convert.ToBase64String(Public);

    public string Sign(byte[] data)
    {
        var sig = new byte[64];
        Ed25519.Sign(_seed, 0, data, 0, data.Length, sig, 0);
        return Convert.ToBase64String(sig);
    }
}

/// <summary>An HTTP site in memory: path → (status, bytes). Counts requests.</summary>
internal sealed class FakeSite : HttpMessageHandler
{
    public const string Base = "http://updates.test/mumble-neo";
    private readonly Dictionary<string, (HttpStatusCode Status, Func<byte[]> Body)> _files = [];
    public List<string> Requests { get; } = [];

    public void Put(string path, byte[] body) => _files[path] = (HttpStatusCode.OK, () => body);

    public void Put(string path, Func<byte[]> body) => _files[path] = (HttpStatusCode.OK, body);

    public void Status(string path, HttpStatusCode status) => _files[path] = (status, () => []);

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var path = request.RequestUri!.AbsolutePath;
        Requests.Add(path);
        if (!_files.TryGetValue(path, out var f)) return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        var resp = new HttpResponseMessage(f.Status);
        if (f.Status == HttpStatusCode.OK) resp.Content = new ByteArrayContent(f.Body());
        return Task.FromResult(resp);
    }

    public HttpClient Client() => new(this, disposeHandler: false);

    /// <summary>
    /// Publish a release the way dist does: the file under releases/, the
    /// manifest naming it (size, sha256, the file's signature) and the
    /// manifest's signature. Returns the manifest bytes.
    /// </summary>
    public byte[] Publish(TestKey key, string channel, string version, long build, byte[] file, string platform = "windows",
        string arch = "arm64", string kind = "zip", string? fileName = null, Func<string, string>? editJson = null, string app = "mumble-neo",
        int schema = 1)
    {
        var name = fileName ?? $"MumbleNeo-{version}-win-{arch}.{kind}";
        var url = $"{Base}/releases/{version}/{name}";
        Put($"/mumble-neo/releases/{version}/{name}", file);
        var sha = Convert.ToHexString(SHA256.HashData(file)).ToLowerInvariant();
        var json = $$"""
        {
          "schema": {{schema}},
          "app": "{{app}}",
          "name": "Mumble Neo",
          "channel": "{{channel}}",
          "version": "{{version}}",
          "build": {{build}},
          "published": "2026-12-09T14:03:11Z",
          "notes": "Notes for {{version}}.",
          "future_field": {"anything": [1, 2]},
          "artifacts": [
            {"platform": "macos", "arch": "universal", "kind": "dmg", "name": "x.dmg", "url": "{{Base}}/x.dmg", "size": 1, "sha256": "00", "signature": ""},
            {"platform": "{{platform}}", "arch": "{{arch}}", "kind": "{{kind}}", "name": "{{name}}", "url": "{{url}}",
             "size": {{file.Length}}, "sha256": "{{sha}}", "signature": "{{key.Sign(file)}}", "windows": {"min": "11"} }
          ]
        }
        """;
        if (editJson is not null) json = editJson(json);
        var bytes = Encoding.UTF8.GetBytes(json);
        Put($"/mumble-neo/{channel}/manifest.json", bytes);
        Put($"/mumble-neo/{channel}/manifest.json.sig", Encoding.ASCII.GetBytes(key.Sign(bytes) + "\n"));
        return bytes;
    }
}

/// <summary>A scratch directory, removed afterwards (only what the test made).</summary>
internal sealed class Scratch : IDisposable
{
    public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "neo-update-tests", Guid.NewGuid().ToString("N"));

    public Scratch() => Directory.CreateDirectory(Path);

    public string Sub(params string[] parts) => System.IO.Path.Combine([Path, .. parts]);

    public void Dispose()
    {
        try
        {
            Directory.Delete(Path, recursive: true);
        }
        catch (IOException)
        {
        }
    }
}

internal static class Zips
{
    /// <summary>A zip of (entry name, content) pairs, names written exactly as given.</summary>
    public static byte[] Make(params (string Name, string Content)[] entries)
    {
        using var ms = new MemoryStream();
        using (var zip = new System.IO.Compression.ZipArchive(ms, System.IO.Compression.ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (name, content) in entries)
            {
                var e = zip.CreateEntry(name);
                if (name.EndsWith('/')) continue;
                using var w = new StreamWriter(e.Open());
                w.Write(content);
            }
        }
        return ms.ToArray();
    }

    /// <summary>An app zip as publish.ps1 makes it: MumbleNeo.exe and friends at the root.</summary>
    public static byte[] App(string marker) => Make(("MumbleNeo.exe", $"exe {marker}"), ("MumbleNeo.dll", $"dll {marker}"), ("Assets/tray-idle.png", "png"));
}
