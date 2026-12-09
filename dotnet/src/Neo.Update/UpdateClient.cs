// The network half of the spec's client steps: the manifest and its
// signature (steps 1-4, with the one retry a publish in progress calls for),
// then the artifact to a temporary file, checked for size, SHA-256 and its
// own ed25519 signature (step 7). A file that fails any check is deleted;
// nothing unverified is ever handed on.

using System.Net;
using System.Security.Cryptography;

namespace Neo.Update;

/// <summary>What a check found.</summary>
public abstract record CheckResult
{
    /// <summary>The channel answered 404/410: nothing published on it yet.</summary>
    public sealed record NotPublished(Uri Url, int Status) : CheckResult;

    /// <summary>A verified manifest (newer or not: the caller compares builds).</summary>
    public sealed record Found(ReleaseManifest Manifest) : CheckResult;
}

/// <summary>A downloaded release file that passed every check.</summary>
public sealed record VerifiedFile(string Path, ReleaseManifest Manifest, ReleaseArtifact Artifact);

public sealed class UpdateClient
{
    private readonly HttpClient _http;
    private readonly IReadOnlyList<byte[]> _keys;
    private readonly TimeSpan _retryDelay;

    /// <summary>The largest file accepted, whatever a manifest says (a release zip is ~100 MB).</summary>
    public const long MaxArtifactBytes = 1L << 30;

    /// <param name="keys">The ed25519 public keys a manifest and a file may be signed with (UpdateFeed.Keys).</param>
    /// <param name="retryDelay">The wait before the one retry after a signature failure (default 3 s).</param>
    public UpdateClient(HttpClient http, IReadOnlyList<byte[]> keys, TimeSpan? retryDelay = null)
    {
        _http = http;
        _keys = keys;
        _retryDelay = retryDelay ?? TimeSpan.FromSeconds(3);
    }

    /// <summary>An HttpClient for the updater: a timeout per request, no cache, a plain User-Agent.</summary>
    public static HttpClient MakeHttp(AppBuild build)
    {
        var http = new HttpClient(new SocketsHttpHandler { AutomaticDecompression = DecompressionMethods.None })
        {
            Timeout = TimeSpan.FromMinutes(10),
        };
        http.DefaultRequestHeaders.UserAgent.ParseAdd($"MumbleNeo/{(build.Version.Length > 0 ? build.Version : "dev").Replace(' ', '-')}");
        http.DefaultRequestHeaders.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
        return http;
    }

    /// <summary>Fetch and verify a channel's manifest.</summary>
    /// <exception cref="UpdateException">Network trouble, a bad signature (after one retry), a schema or app/channel mismatch.</exception>
    public async Task<CheckResult> CheckAsync(Uri manifestUrl, string app, string channel, CancellationToken ct = default)
    {
        for (var attempt = 0; ; attempt++)
        {
            var (status, bytes) = await GetAsync(manifestUrl, 4 << 20, ct).ConfigureAwait(false);
            if (UpdateFeed.IsUnpublished(status)) return new CheckResult.NotPublished(manifestUrl, status);
            if (status != 200 || bytes is null)
                throw new UpdateException(UpdateError.Network, $"The update server answered HTTP {status} for {manifestUrl}.");
            var sigUrl = UpdateFeed.SignatureUrl(manifestUrl);
            var (sigStatus, sig) = await GetAsync(sigUrl, 4096, ct).ConfigureAwait(false);
            try
            {
                if (sigStatus != 200 || sig is null)
                    throw new UpdateException(UpdateError.BadSignature, $"The update information has no signature (HTTP {sigStatus} for {sigUrl}).");
                return new CheckResult.Found(ReleaseManifest.Verify(bytes, System.Text.Encoding.ASCII.GetString(sig), _keys, app, channel));
            }
            catch (UpdateException e) when (e.Kind == UpdateError.BadSignature && attempt == 0)
            {
                // A publish replaces the manifest and its signature close together.
                await Task.Delay(_retryDelay, ct).ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// Download the artifact into dir (a temporary name, renamed to its own
    /// name only once checked) and verify it. On any failure the partial or
    /// failed file is deleted and an UpdateException says why.
    /// </summary>
    public async Task<VerifiedFile> DownloadAsync(ReleaseManifest manifest, ReleaseArtifact a, string dir,
        IProgress<double>? progress = null, CancellationToken ct = default)
    {
        if (a.Size <= 0 || a.Size > MaxArtifactBytes)
            throw new UpdateException(UpdateError.BadDownload, $"The update's size ({a.Size} bytes) is not believable.");
        if (!Uri.TryCreate(a.Url, UriKind.Absolute, out var url) || (url.Scheme != Uri.UriSchemeHttps && url.Scheme != Uri.UriSchemeHttp))
            throw new UpdateException(UpdateError.BadDownload, $"The update's address is not an http(s) URL: {a.Url}");
        if (Signatures.Signature(a.Signature) is not { } signature)
            throw new UpdateException(UpdateError.BadDownload, "The update has no valid signature in its manifest.");
        var safeName = Path.GetFileName(a.Name);
        if (safeName.Length == 0 || safeName != a.Name || safeName.StartsWith('.'))
            throw new UpdateException(UpdateError.BadDownload, $"The update's file name is not a plain name: {a.Name}");
        Directory.CreateDirectory(dir);
        var part = Path.Combine(dir, safeName + ".part");
        var done = Path.Combine(dir, safeName);
        TryDelete(part);
        TryDelete(done);
        try
        {
            using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            using (var resp = await _http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false))
            {
                if (resp.StatusCode != HttpStatusCode.OK)
                    throw new UpdateException(UpdateError.Network, $"The download answered HTTP {(int)resp.StatusCode} for {url}.");
                if (resp.Content.Headers.ContentLength is { } len && len != a.Size)
                    throw new UpdateException(UpdateError.BadDownload, $"The download is {len} bytes, the manifest says {a.Size}.");
                await using var input = await resp.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
                await using var output = new FileStream(part, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1 << 16, useAsync: true);
                var buf = new byte[1 << 16];
                long total = 0;
                int n;
                while ((n = await input.ReadAsync(buf, ct).ConfigureAwait(false)) > 0)
                {
                    total += n;
                    if (total > a.Size)
                        throw new UpdateException(UpdateError.BadDownload, $"The download is longer than the manifest's {a.Size} bytes.");
                    sha.AppendData(buf, 0, n);
                    await output.WriteAsync(buf.AsMemory(0, n), ct).ConfigureAwait(false);
                    progress?.Report((double)total / a.Size);
                }
                if (total != a.Size)
                    throw new UpdateException(UpdateError.BadDownload, $"The download is {total} bytes, the manifest says {a.Size}.");
            }
            var hex = Convert.ToHexString(sha.GetHashAndReset()).ToLowerInvariant();
            if (hex != a.Sha256.Trim().ToLowerInvariant())
                throw new UpdateException(UpdateError.BadDownload, "The download's SHA-256 does not match the signed manifest.");
            // The file's own signature, over the whole file (the hash binds it to the manifest; this binds it to the key).
            var bytes = await File.ReadAllBytesAsync(part, ct).ConfigureAwait(false);
            if (!Signatures.Verify(bytes, signature, _keys))
                throw new UpdateException(UpdateError.BadDownload, "The download's signature is not valid.");
            File.Move(part, done);
            return new VerifiedFile(done, manifest, a);
        }
        catch (Exception e)
        {
            TryDelete(part);
            TryDelete(done);
            if (e is UpdateException or OperationCanceledException) throw;
            throw new UpdateException(UpdateError.Network, $"The download failed: {e.Message}", e);
        }
    }

    private async Task<(int Status, byte[]? Body)> GetAsync(Uri url, int max, CancellationToken ct)
    {
        try
        {
            using var resp = await _http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            var status = (int)resp.StatusCode;
            if (status != 200) return (status, null);
            if (resp.Content.Headers.ContentLength > max)
                throw new UpdateException(UpdateError.BadManifest, $"{url} is too large.");
            var body = await resp.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false);
            if (body.Length > max) throw new UpdateException(UpdateError.BadManifest, $"{url} is too large.");
            return (status, body);
        }
        catch (HttpRequestException e)
        {
            throw new UpdateException(UpdateError.Network, $"Cannot reach the update server ({e.Message}).", e);
        }
        catch (TaskCanceledException e) when (!ct.IsCancellationRequested)
        {
            throw new UpdateException(UpdateError.Network, "The update server did not answer in time.", e);
        }
    }

    internal static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
