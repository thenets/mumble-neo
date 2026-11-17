// LinuxIdentityKeySource's policy with stand-in secret stores (portable:
// these run on the host too): the Secret Service first, the 0600 file
// without one, a file key moved into the Secret Service once it answers, a
// stored key that is not P-256 replaced. IdentityKeyVmTests runs the same
// against the real Secret Service.

using System.Security.Cryptography;
using Neo.Core;
using Neo.Platform.Linux.Identity;

namespace Neo.Platform.Linux.Tests.Identity;

public sealed class IdentityKeySourceTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "neo-idkey-" + Guid.NewGuid().ToString("N"));

    private string KeyFile => Path.Combine(_dir, "mumble-neo", LinuxIdentityKeySource.FileName);

    /// <summary>A Secret Service that is not there (every call throws, as LibSecretStore does).</summary>
    private sealed class NoService : ISecretStore
    {
        public string? Secret(string account) => throw new InvalidOperationException("no Secret Service");
        public void SetSecret(string? value, string account) => throw new InvalidOperationException("no Secret Service");
    }

    [Fact]
    public void TheKeyIsKeptInTheSecretServiceAndComesBackTheSame()
    {
        var secrets = new MemorySecrets();
        var source = new LinuxIdentityKeySource(secrets, KeyFile);
        var first = source.LoadOrCreate();
        Assert.Equal(IdentityKeyLocation.SecretService, source.Location);
        Assert.Null(source.SecretServiceError);
        Assert.False(File.Exists(KeyFile));
        var text = secrets.Secret(LinuxIdentityKeySource.Account);
        Assert.StartsWith("neo-identity-v1:", text);

        var again = new LinuxIdentityKeySource(secrets, KeyFile).LoadOrCreate();
        Assert.Equal(first.Fingerprint, again.Fingerprint);
        Assert.Equal(first.Created, again.Created);
        Assert.Equal(91, again.Spki.Length);
        // It signs, and the signature verifies against the SPKI.
        var sig = again.Sign("hello"u8)!;
        using var pub = ECDsa.Create();
        pub.ImportSubjectPublicKeyInfo(first.Spki, out _);
        Assert.True(pub.VerifyData("hello"u8, sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
    }

    [Fact]
    public void WithoutASecretServiceTheKeyGoesToA0600File()
    {
        var source = new LinuxIdentityKeySource(new NoService(), KeyFile);
        var first = source.LoadOrCreate();
        Assert.Equal(IdentityKeyLocation.File, source.Location);
        Assert.Contains("no Secret Service", source.SecretServiceError);
        Assert.True(File.Exists(KeyFile));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(KeyFile));
        Assert.NotNull(LinuxIdentityKeySource.FromPkcs8(File.ReadAllBytes(KeyFile)));

        var again = new LinuxIdentityKeySource(new NoService(), KeyFile).LoadOrCreate();
        Assert.Equal(first.Fingerprint, again.Fingerprint);
    }

    [Fact]
    public void AFileKeyMovesIntoTheSecretServiceWhenItAnswers()
    {
        var fromFile = new LinuxIdentityKeySource(new NoService(), KeyFile).LoadOrCreate();
        var secrets = new MemorySecrets();
        var source = new LinuxIdentityKeySource(secrets, KeyFile);
        var moved = source.LoadOrCreate();
        Assert.Equal(fromFile.Fingerprint, moved.Fingerprint);
        Assert.Equal(IdentityKeyLocation.SecretService, source.Location);
        Assert.False(File.Exists(KeyFile));
        Assert.NotNull(secrets.Secret(LinuxIdentityKeySource.Account));
    }

    [Fact]
    public void AStoredKeyThatIsNotP256IsReplaced()
    {
        var secrets = new MemorySecrets();
        using var p384 = ECDsa.Create(ECCurve.NamedCurves.nistP384);
        secrets.SetSecret(LinuxIdentityKeySource.Encode(p384.ExportPkcs8PrivateKey(), 1000), LinuxIdentityKeySource.Account);
        var source = new LinuxIdentityKeySource(secrets, KeyFile);
        var key = source.LoadOrCreate();
        Assert.Equal(91, key.Spki.Length);
        Assert.NotEqual(1000, key.Created);
        var stored = LinuxIdentityKeySource.Decode(secrets.Secret(LinuxIdentityKeySource.Account)!);
        Assert.NotNull(stored);
        Assert.NotNull(LinuxIdentityKeySource.FromPkcs8(stored.Value.Pkcs8));

        secrets.SetSecret("garbage", LinuxIdentityKeySource.Account);
        Assert.NotEqual(key.Fingerprint, new LinuxIdentityKeySource(secrets, KeyFile).LoadOrCreate().Fingerprint);
    }

    [Fact]
    public void DeleteForgetsTheKey()
    {
        var secrets = new MemorySecrets();
        var source = new LinuxIdentityKeySource(secrets, KeyFile);
        var first = source.LoadOrCreate();
        source.Delete();
        Assert.Null(secrets.Secret(LinuxIdentityKeySource.Account));
        Assert.Equal(IdentityKeyLocation.None, source.Location);
        Assert.NotEqual(first.Fingerprint, source.LoadOrCreate().Fingerprint);
    }

    [Theory]
    [InlineData("")]
    [InlineData("neo-identity-v1:")]
    [InlineData("neo-identity-v1:x:AAAA")]
    [InlineData("neo-identity-v1:12:not base64!")]
    [InlineData("other:12:AAAA")]
    public void MalformedSecretsDoNotDecode(string text) => Assert.Null(LinuxIdentityKeySource.Decode(text));

    [Fact]
    public void TheEncodingRoundTrips()
    {
        var d = LinuxIdentityKeySource.Decode(LinuxIdentityKeySource.Encode([1, 2, 3], 1700000000123));
        Assert.Equal([1, 2, 3], d!.Value.Pkcs8);
        Assert.Equal(1700000000123.0, d.Value.Created);
    }

    [Fact]
    public void TheDefaultFileIsUnderXdgDataHome()
    {
        Assert.EndsWith(Path.Combine("mumble-neo", "identity-key.p8"), LinuxIdentityKeySource.DefaultFallbackPath);
        Assert.True(Path.IsPathRooted(LinuxIdentityKeySource.DataHome));
    }

    public void Dispose()
    {
        if (File.Exists(KeyFile)) File.Delete(KeyFile);
        var sub = Path.Combine(_dir, "mumble-neo");
        if (Directory.Exists(sub)) Directory.Delete(sub);
        if (Directory.Exists(_dir)) Directory.Delete(_dir);
    }
}
