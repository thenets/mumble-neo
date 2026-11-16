using System.Security.Cryptography;
using Neo.Core;
using Neo.Platform.Identity;
using Neo.Platform.Secrets;

namespace Neo.Platform.Tests;

public class CngIdentityKeyTests
{
    [WindowsFact]
    public void CreatesAPersistedNonExportableP256Key()
    {
        var source = new CngIdentityKeySource($"Mumble Neo test {Guid.NewGuid():N}");
        try
        {
            Assert.False(source.Exists());
            var before = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var key = (EcdsaIdentityKey)source.LoadOrCreate();
            Assert.True(source.Exists());
            Assert.Equal(91, key.Spki.Length);
            Assert.InRange(key.Created, before - 5_000, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 5_000);

            // P1363 r||s that the public key verifies (what libneo and the server expect).
            var msg = "neo identity challenge"u8.ToArray();
            var sig = key.Sign(msg);
            Assert.NotNull(sig);
            Assert.Equal(64, sig!.Length);
            using var pub = ECDsa.Create();
            pub.ImportSubjectPublicKeyInfo(key.Spki, out _);
            Assert.True(pub.VerifyData(msg, sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
            Span<byte> buf = stackalloc byte[64];
            Assert.True(key.TrySign(msg, buf));
            Assert.True(pub.VerifyData(msg, buf, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));

            // The private key does not leave CNG.
            Assert.ThrowsAny<CryptographicException>(() => key.ExportRaw());

            // The same identity next launch.
            var again = (EcdsaIdentityKey)source.LoadOrCreate();
            Assert.Equal(key.Fingerprint, again.Fingerprint);
            Assert.Equal(key.Created, again.Created);
            key.Dispose();
            again.Dispose();
        }
        finally
        {
            source.Delete();
        }
        Assert.False(source.Exists());
    }

    [WindowsFact]
    public void DeleteGivesANewIdentity()
    {
        var source = new CngIdentityKeySource($"Mumble Neo test {Guid.NewGuid():N}");
        try
        {
            var a = source.LoadOrCreate().Fingerprint;
            source.Delete();
            var b = source.LoadOrCreate().Fingerprint;
            Assert.NotEqual(a, b);
            Assert.Equal(64, b.Length);
        }
        finally
        {
            source.Delete();
        }
    }

    [WindowsFact]
    public void AKeyUnderTheNameThatIsNotP256IsReplaced()
    {
        // The Mac's IdentityStore.loadOrCreate: stored bytes that are not a
        // P-256 key give way to a new, saved key (not a temporary identity
        // per launch, which is what an exception here led to).
        var name = $"Mumble Neo test {Guid.NewGuid():N}";
        var source = new CngIdentityKeySource(name);
        try
        {
            CngKey.Create(CngAlgorithm.ECDsaP384, name, new CngKeyCreationParameters { Provider = CngIdentityKeySource.Provider }).Dispose();
            Assert.True(source.Exists());
            var key = (EcdsaIdentityKey)source.LoadOrCreate();
            Assert.Equal(91, key.Spki.Length); // P-256 SPKI
            var again = (EcdsaIdentityKey)source.LoadOrCreate();
            Assert.Equal(key.Fingerprint, again.Fingerprint); // saved, not per launch
            key.Dispose();
            again.Dispose();
        }
        finally
        {
            source.Delete();
        }
    }
}

public class CredentialStoreTests
{
    [CredentialFact]
    public void StoresReadsAndRemovesGenericCredentials()
    {
        var store = new CredentialStore($"Mumble Neo test {Guid.NewGuid():N}");
        const string account = "voice.example.org:443";
        try
        {
            Assert.Null(store.Secret(account));
            store.SetSecret("hunter2", account);
            Assert.Equal("hunter2", store.Secret(account));
            store.SetSecret("pässwörd ✓ 日本", account);
            Assert.Equal("pässwörd ✓ 日本", store.Secret(account));
            Assert.Null(store.Secret("other:1"));
            store.SetSecret(null, account);
            Assert.Null(store.Secret(account));
            store.SetSecret("", account); // removing what is not there is fine
            Assert.Null(store.Secret(account));
        }
        finally
        {
            store.SetSecret(null, account);
        }
    }

    [CredentialFact]
    public void PlugsIntoThePasswordStore()
    {
        var store = new CredentialStore($"Mumble Neo test {Guid.NewGuid():N}");
        var passwords = new PasswordStore(store);
        try
        {
            passwords.SetPassword("s3cret", "Voice.Example.org");
            Assert.Equal("s3cret", passwords.Password("voice.example.org"));
        }
        finally
        {
            passwords.SetPassword(null, "voice.example.org");
        }
        Assert.Null(passwords.Password("voice.example.org"));
    }
}
