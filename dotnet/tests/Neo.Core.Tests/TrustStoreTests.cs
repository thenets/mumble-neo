// A port of macos/Tests/NeoKitTests/TrustStoreTests.swift.

using Neo.Core;

namespace Neo.Core.Tests;

public class TrustStoreTests
{
    private static readonly string A = string.Concat(Enumerable.Repeat("ab", 32));
    private static readonly string B = string.Concat(Enumerable.Repeat("cd", 32));

    [Fact]
    public void PolicyAsksThenAcceptsThePinAndRefusesAnother()
    {
        Assert.Equal(new TrustPolicy.Decision.Ask(), TrustPolicy.Decide(null, A));
        Assert.Equal(new TrustPolicy.Decision.Accept(), TrustPolicy.Decide(A, A));
        // Case and separators do not matter.
        Assert.Equal(new TrustPolicy.Decision.Accept(), TrustPolicy.Decide(TrustPolicy.Display(A), A.ToUpperInvariant()));
        Assert.Equal(new TrustPolicy.Decision.Refuse(A), TrustPolicy.Decide(A, B));
    }

    [Fact]
    public void FingerprintsNormaliseAndConvert()
    {
        Assert.Equal("ab" + string.Concat(Enumerable.Repeat("cd", 30)) + "ef",
            TrustPolicy.Normalize("AB:" + string.Concat(Enumerable.Repeat("CD:", 30)) + "EF"));
        Assert.Null(TrustPolicy.Normalize("abc"));
        Assert.Null(TrustPolicy.Normalize(string.Concat(Enumerable.Repeat("zz", 32))));
        Assert.Equal(Enumerable.Repeat((byte)0xab, 32).ToArray(), TrustPolicy.Bytes(A));
        Assert.Equal("0A:FF", TrustPolicy.Display(new byte[] { 0x0a, 0xff }));
    }

    [Fact]
    public void AddressesKeyByHostAndPort()
    {
        Assert.Equal("voice.example:443", TrustPolicy.AddressKey("Voice.Example"));
        Assert.Equal("voice.example:9000", TrustPolicy.AddressKey(" voice.example:9000 "));
        Assert.Equal("voice.example:443", TrustPolicy.AddressKey("https://voice.example/"));
        Assert.Equal("voice.example:8443", TrustPolicy.AddressKey("https://voice.example:8443"));
        Assert.Equal("[::1]:443", TrustPolicy.AddressKey("[::1]"));
        Assert.Equal("[::1]:9000", TrustPolicy.AddressKey("[::1]:9000"));
        Assert.Equal("[::1]:443", TrustPolicy.AddressKey("::1"));
    }

    [Fact]
    public void PinsPersistPerAddressAndCanBeForgotten()
    {
        var storage = new MemoryBlobStorage();
        var t = new TrustStore(storage);
        t.Pin(TrustPolicy.Display(A), "voice.example");
        Assert.Equal(A, t.Pinned("voice.example:443"));
        Assert.Null(t.Pinned("other.example"));
        // Another instance over the same storage sees it.
        Assert.Equal(A, new TrustStore(storage).Pinned("VOICE.example:443"));
        t.Pin("not a fingerprint", "voice.example");
        Assert.Equal(A, t.Pinned("voice.example"));
        t.Forget("voice.example:443");
        Assert.Null(new TrustStore(storage).Pinned("voice.example"));
    }

    [Fact]
    public void PasswordsGoToTheSecretStoreByAddress()
    {
        var secrets = new MemorySecrets();
        var p = new PasswordStore(secrets);
        p.SetPassword("hunter2", "voice.example");
        Assert.Equal("hunter2", p.Password("voice.example:443"));
        Assert.Equal("hunter2", secrets.Secret("voice.example:443"));
        p.SetPassword(null, "voice.example");
        Assert.Null(p.Password("voice.example"));
    }

    [Fact]
    public void AChangedCertificateIsNotTrustedInOneClick()
    {
        var storage = new MemoryBlobStorage();
        var trust = new TrustStore(storage);
        trust.Pin(A, "voice.example");
        var rig = ModelRig.Make(storage: storage, trust: trust);
        var model = rig.Model;
        model.Join(new ConnectOptions("voice.example", "Zed"));
        model.Handle(new EngineEvent.UntrustedCert(new UntrustedCert("voice.example", B, A)));
        model.TrustCertificate();
        Assert.Equal(A, trust.Pinned("voice.example"));
        Assert.NotNull(model.Untrusted);
        model.ForgetCertificate();
        Assert.Null(trust.Pinned("voice.example"));
        Assert.Null(model.Untrusted);
        rig.Engine.Dispose();
    }
}
