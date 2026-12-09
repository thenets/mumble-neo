// UpdateClient against an in-memory site: the manifest check (404 quietly,
// one retry after a bad signature), and the download's checks, each of
// which must leave no file behind.

using System.Net;
using System.Text;
using Neo.Update;

namespace Neo.Shell.Tests.Updates;

public class DownloadTests
{
    private static readonly Uri Beta = UpdateFeed.ManifestUrl(UpdateChannel.Beta, FakeSite.Base);

    private static UpdateClient Client(FakeSite site, params byte[][] keys) => new(site.Client(), keys, TimeSpan.FromMilliseconds(10));

    [Fact]
    public async Task TheDistToolVectorEndToEnd()
    {
        // The real files of Fixtures/vector, served where dist said (base http://127.0.0.1:8765).
        var site = new FakeSite();
        site.Put("/mumble-neo/beta/manifest.json", Fixtures.Bytes("vector", "manifest.json"));
        site.Put("/mumble-neo/beta/manifest.json.sig", Fixtures.Bytes("vector", "manifest.json.sig"));
        site.Put("/mumble-neo/releases/0.0.2/MumbleNeo-0.0.2-win-arm64.zip", Fixtures.Bytes("vector", "MumbleNeo-0.0.2-win-arm64.zip"));
        var client = Client(site, Fixtures.VectorKey);
        var found = Assert.IsType<CheckResult.Found>(await client.CheckAsync(new Uri("http://127.0.0.1:8765/mumble-neo/beta/manifest.json"), "mumble-neo", "beta"));
        var artifact = found.Manifest.Pick(new UpdateTarget("windows", "arm64", ["zip"]))!;
        using var s = new Scratch();
        var file = await client.DownloadAsync(found.Manifest, artifact, s.Sub("dl"));
        Assert.Equal(Fixtures.Bytes("vector", "MumbleNeo-0.0.2-win-arm64.zip"), File.ReadAllBytes(file.Path));
        Assert.Equal(["MumbleNeo-0.0.2-win-arm64.zip"], Directory.GetFiles(s.Sub("dl")).Select(Path.GetFileName));
    }

    [Theory]
    [InlineData(HttpStatusCode.NotFound)]
    [InlineData(HttpStatusCode.Gone)]
    public async Task AChannelWithNothingOnItIsNotAnError(HttpStatusCode status)
    {
        var site = new FakeSite();
        site.Status("/mumble-neo/stable/manifest.json", status);
        var r = await Client(site, new TestKey().Public).CheckAsync(UpdateFeed.ManifestUrl(UpdateChannel.Stable, FakeSite.Base), "mumble-neo", "stable");
        Assert.Equal((int)status, Assert.IsType<CheckResult.NotPublished>(r).Status);
    }

    [Fact]
    public async Task AServerErrorIsAnError()
    {
        var site = new FakeSite();
        site.Status("/mumble-neo/beta/manifest.json", HttpStatusCode.InternalServerError);
        var e = await Assert.ThrowsAsync<UpdateException>(() => Client(site, new TestKey().Public).CheckAsync(Beta, "mumble-neo", "beta"));
        Assert.Equal(UpdateError.Network, e.Kind);
    }

    [Fact]
    public async Task ABadSignatureIsRetriedOnceThenRefused()
    {
        var site = new FakeSite();
        var key = new TestKey();
        site.Publish(key, "beta", "1.0.0", 10, [1]);
        var other = new TestKey();
        var e = await Assert.ThrowsAsync<UpdateException>(() => Client(site, other.Public).CheckAsync(Beta, "mumble-neo", "beta"));
        Assert.Equal(UpdateError.BadSignature, e.Kind);
        Assert.Equal(2, site.Requests.Count(r => r == "/mumble-neo/beta/manifest.json"));
    }

    [Fact]
    public async Task ASignatureThatCatchesUpOnTheRetryIsAccepted()
    {
        // A publish in progress: the new manifest with the old signature, then both new.
        var site = new FakeSite();
        var key = new TestKey();
        var bytes = site.Publish(key, "beta", "1.0.0", 10, [1]);
        var calls = 0;
        site.Put("/mumble-neo/beta/manifest.json.sig", () => Encoding.ASCII.GetBytes(++calls == 1 ? key.Sign([9]) : key.Sign(bytes)));
        var r = await Client(site, key.Public).CheckAsync(Beta, "mumble-neo", "beta");
        Assert.Equal(10, Assert.IsType<CheckResult.Found>(r).Manifest.Build);
    }

    [Fact]
    public async Task AMissingSignatureIsRefused()
    {
        var site = new FakeSite();
        var key = new TestKey();
        site.Publish(key, "beta", "1.0.0", 10, [1]);
        site.Status("/mumble-neo/beta/manifest.json.sig", HttpStatusCode.NotFound);
        var e = await Assert.ThrowsAsync<UpdateException>(() => Client(site, key.Public).CheckAsync(Beta, "mumble-neo", "beta"));
        Assert.Equal(UpdateError.BadSignature, e.Kind);
    }

    private static async Task<(UpdateClient, ReleaseManifest, ReleaseArtifact)> Found(FakeSite site, TestKey key)
    {
        var client = Client(site, key.Public);
        var m = Assert.IsType<CheckResult.Found>(await client.CheckAsync(Beta, "mumble-neo", "beta")).Manifest;
        return (client, m, m.Pick(new UpdateTarget("windows", "arm64", ["zip"]))!);
    }

    public static TheoryData<string> Tamperings => ["content", "longer", "shorter", "hash", "signature", "size"];

    [Theory]
    [MemberData(nameof(Tamperings))]
    public async Task ATamperedDownloadIsRefusedAndDeleted(string how)
    {
        var site = new FakeSite();
        var key = new TestKey();
        var good = Zips.App("new");
        site.Publish(key, "beta", "1.0.0", 10, good, editJson: how switch
        {
            "hash" => j => j.Replace(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(good)).ToLowerInvariant(), new string('a', 64)),
            "signature" => j => j.Replace(key.Sign(good), key.Sign([1, 2, 3])),
            "size" => j => j.Replace($"\"size\": {good.Length}", $"\"size\": {good.Length + 5}"),
            _ => null,
        });
        var (client, m, a) = await Found(site, key);
        var path = $"/mumble-neo/releases/1.0.0/{a.Name}";
        switch (how)
        {
            case "content":
                var bad = (byte[])good.Clone();
                bad[bad.Length / 2] ^= 0xFF;
                site.Put(path, bad);
                break;
            case "longer": site.Put(path, [.. good, 0]); break;
            case "shorter": site.Put(path, good[..^1]); break;
        }
        using var s = new Scratch();
        var e = await Assert.ThrowsAsync<UpdateException>(() => client.DownloadAsync(m, a, s.Sub("dl")));
        Assert.Equal(UpdateError.BadDownload, e.Kind);
        Assert.Empty(Directory.GetFiles(s.Sub("dl")));
    }

    [Fact]
    public async Task AFileSignedByAnotherKeyIsRefusedEvenWithTheRightHash()
    {
        // The manifest is genuine; the artifact's signature is someone else's.
        var site = new FakeSite();
        var key = new TestKey();
        var thief = new TestKey();
        var good = Zips.App("new");
        site.Publish(key, "beta", "1.0.0", 10, good, editJson: j => j.Replace(key.Sign(good), thief.Sign(good)));
        var (client, m, a) = await Found(site, key);
        using var s = new Scratch();
        await Assert.ThrowsAsync<UpdateException>(() => client.DownloadAsync(m, a, s.Sub("dl")));
        Assert.Empty(Directory.GetFiles(s.Sub("dl")));
    }

    [Theory]
    [InlineData("../evil.zip")]
    [InlineData("sub/evil.zip")]
    [InlineData(".hidden.zip")]
    public async Task AFileNameThatIsNotPlainIsRefused(string name)
    {
        var site = new FakeSite();
        var key = new TestKey();
        site.Publish(key, "beta", "1.0.0", 10, [1, 2], fileName: "plain.zip", editJson: j => j.Replace("\"name\": \"plain.zip\"", $"\"name\": \"{name}\""));
        var (client, m, a) = await Found(site, key);
        using var s = new Scratch();
        await Assert.ThrowsAsync<UpdateException>(() => client.DownloadAsync(m, a, s.Sub("dl")));
        Assert.False(File.Exists(s.Sub("evil.zip")));
    }

    [Fact]
    public async Task AnHttpErrorOnTheFileLeavesNothing()
    {
        var site = new FakeSite();
        var key = new TestKey();
        site.Publish(key, "beta", "1.0.0", 10, [1, 2]);
        var (client, m, a) = await Found(site, key);
        site.Status($"/mumble-neo/releases/1.0.0/{a.Name}", HttpStatusCode.Forbidden);
        using var s = new Scratch();
        var e = await Assert.ThrowsAsync<UpdateException>(() => client.DownloadAsync(m, a, s.Sub("dl")));
        Assert.Equal(UpdateError.Network, e.Kind);
        Assert.Empty(Directory.GetFiles(s.Sub("dl")));
    }
}
