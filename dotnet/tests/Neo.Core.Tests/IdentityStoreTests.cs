// A port of macos/Tests/NeoKitTests/IdentityStoreTests.swift: the SPKI and
// fingerprint against server/internal/identity/testdata/webcrypto_vectors.json
// (keys, transcripts and signatures WebCrypto produced, which the server's
// identity package checks against too).

using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Neo.Core;

namespace Neo.Core.Tests;

internal sealed record WebCryptoVector(string Transcript, string Spki, string Fingerprint, string Signature);

internal static class Vectors
{
    public static List<WebCryptoVector> All()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var f = Path.Combine(dir.FullName, "server", "internal", "identity", "testdata", "webcrypto_vectors.json");
            if (File.Exists(f))
            {
                using var doc = JsonDocument.Parse(File.ReadAllBytes(f));
                return doc.RootElement.GetProperty("vectors").EnumerateArray().Select(v => new WebCryptoVector(
                    v.GetProperty("transcript").GetString()!, v.GetProperty("spki").GetString()!,
                    v.GetProperty("fingerprint").GetString()!, v.GetProperty("signature").GetString()!)).ToList();
            }
            dir = dir.Parent;
        }
        throw new FileNotFoundException("webcrypto_vectors.json not found above " + AppContext.BaseDirectory);
    }

    public static byte[] Hex(string s) => Convert.FromHexString(s);
}

public class IdentityStoreTests
{
    [Fact]
    public void SpkiAndFingerprintMatchWebCrypto()
    {
        var vectors = Vectors.All();
        Assert.NotEmpty(vectors);
        foreach (var v in vectors)
        {
            var spki = Vectors.Hex(v.Spki);
            Assert.Equal(91, spki.Length);
            Assert.Equal(v.Fingerprint, IdentityStore.Fingerprint(spki));
            // .NET reads WebCrypto's SPKI and writes the same bytes back.
            using var pub = ECDsa.Create();
            pub.ImportSubjectPublicKeyInfo(spki, out _);
            Assert.Equal(spki, pub.ExportSubjectPublicKeyInfo());
        }
    }

    [Fact]
    public void WebCryptoSignaturesVerifyAsP1363()
    {
        foreach (var v in Vectors.All())
        {
            using var pub = ECDsa.Create();
            pub.ImportSubjectPublicKeyInfo(Vectors.Hex(v.Spki), out _);
            var sig = Vectors.Hex(v.Signature);
            var transcript = Vectors.Hex(v.Transcript);
            Assert.True(pub.VerifyData(transcript, sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
            // A different transcript does not verify.
            Assert.False(pub.VerifyData(transcript.Append((byte)0).ToArray(), sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
        }
    }

    [Fact]
    public void FileStoreCreatesOnceThenLoadsTheSameKey()
    {
        var dir = Path.Combine(Path.GetTempPath(), "neo-identity-" + Guid.NewGuid().ToString("N"));
        var storage = new FileKeyStorage(Path.Combine(dir, "identity.key"));
        try
        {
            var a = IdentityStore.LoadOrCreate(storage);
            var b = IdentityStore.LoadOrCreate(storage);
            Assert.Equal(a.Fingerprint, b.Fingerprint);
            Assert.Equal(91, a.Spki.Length);
            Assert.True(a.Fingerprint.Length == 64 && a.Fingerprint == a.Fingerprint.ToLowerInvariant());
            if (!OperatingSystem.IsWindows())
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(storage.Path));
            storage.Delete();
            Assert.NotEqual(a.Fingerprint, IdentityStore.LoadOrCreate(storage).Fingerprint);
        }
        finally
        {
            storage.Delete();
            if (Directory.Exists(dir)) Directory.Delete(dir);
        }
    }

    [Fact]
    public async Task TheSignCallbackProducesVerifiableRawSignatures()
    {
        var key = IdentityStore.LoadOrCreate(new MemoryKeyStorage());
        var transcript = Vectors.Hex(Vectors.All()[0].Transcript);
        var sig = key.Sign(transcript);
        Assert.NotNull(sig);
        Assert.Equal(64, sig!.Length);
        using var pub = ECDsa.Create();
        pub.ImportSubjectPublicKeyInfo(key.Spki, out _);
        Assert.True(pub.VerifyData(transcript, sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
        // From another thread, as libneo calls it, through the ISigner callback.
        var e2ee = Encoding.UTF8.GetBytes("e2ee");
        var fromThread = await Task.Run(() =>
        {
            var buf = new byte[64];
            return key.TrySign(e2ee, buf) ? buf : null;
        });
        Assert.NotNull(fromThread);
        Assert.True(pub.VerifyData(e2ee, fromThread!, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
    }

    [Fact]
    public void GarbageInStorageIsReplacedByANewKey()
    {
        var storage = new MemoryKeyStorage();
        storage.Save([1, 2, 3]);
        var key = IdentityStore.LoadOrCreate(storage);
        Assert.Equal(key.ExportRaw(), storage.Load()?.Raw);
    }
}
