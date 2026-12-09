// The manifest as dist.thenets.org signs it: the signature over the exact
// bytes (real vectors from the dist tool and from the live site), the checks
// after it, the artifact choice, the build comparison, the policy values.

using System.Text;
using Neo.Update;

namespace Neo.Shell.Tests.Updates;

public class ManifestTests
{
    private static string Sig(string dir) => Fixtures.Text(dir, "manifest.json.sig");

    [Fact]
    public void DistToolVectorVerifiesWithItsKey()
    {
        var bytes = Fixtures.Bytes("vector", "manifest.json");
        var m = ReleaseManifest.Verify(bytes, Sig("vector"), [Fixtures.VectorKey], "mumble-neo", "beta");
        Assert.Equal("0.0.2", m.Version);
        Assert.Equal(900, m.Build);
        Assert.Equal("Test vector.", m.Notes);
        var a = Assert.Single(m.Artifacts);
        Assert.Equal(("windows", "arm64", "zip"), (a.Platform, a.Arch, a.Kind));
        Assert.Equal(262, a.Size);
    }

    [Fact]
    public void DistToolVectorIsRefusedWithTheSiteKey()
    {
        var e = Assert.Throws<UpdateException>(() =>
            ReleaseManifest.Verify(Fixtures.Bytes("vector", "manifest.json"), Sig("vector"), [Fixtures.SiteKey], "mumble-neo", "beta"));
        Assert.Equal(UpdateError.BadSignature, e.Kind);
    }

    [Fact]
    public void TheLiveBetaManifestVerifiesWithTheCompiledInSiteKey()
    {
        var m = ReleaseManifest.Verify(Fixtures.Bytes("real-beta", "manifest.json"), Sig("real-beta"),
            UpdateFeed.Keys(null), "mumble-neo", "beta");
        Assert.Equal(("0.1.0", 848L), (m.Version, m.Build));
        var win = m.Pick(new UpdateTarget("windows", "arm64", ["zip"]));
        Assert.Equal("MumbleNeo-0.1.0-win-arm64.zip", win?.Name);
        Assert.Equal("MumbleNeo-0.1.0-win-x64.zip", m.Pick(new UpdateTarget("windows", "x86_64", ["zip"]))?.Name);
        Assert.Equal("MumbleNeo-0.1.0-aarch64.AppImage", m.Pick(new UpdateTarget("linux", "arm64", ["appimage"]))?.Name);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(100)]
    [InlineData(-1)]
    public void OneChangedByteFailsTheSignature(int at)
    {
        var bytes = Fixtures.Bytes("vector", "manifest.json");
        var i = at < 0 ? bytes.Length - 2 : at;
        bytes[i] ^= 0x01;
        Assert.Throws<UpdateException>(() => ReleaseManifest.Verify(bytes, Sig("vector"), [Fixtures.VectorKey], "mumble-neo", "beta"));
    }

    [Fact]
    public void ReEncodedJsonFailsEvenWhenEquivalent()
    {
        // The bytes as received, never a pretty-printed copy.
        var text = Fixtures.Text("vector", "manifest.json").Replace("  ", "    ");
        Assert.Throws<UpdateException>(() =>
            ReleaseManifest.Verify(Encoding.UTF8.GetBytes(text), Sig("vector"), [Fixtures.VectorKey], "mumble-neo", "beta"));
    }

    [Theory]
    [InlineData("")]
    [InlineData("not base64!")]
    [InlineData("AAAA")]
    public void ASignatureThatIsNotOneFails(string sig)
    {
        var e = Assert.Throws<UpdateException>(() =>
            ReleaseManifest.Verify(Fixtures.Bytes("vector", "manifest.json"), sig, [Fixtures.VectorKey], "mumble-neo", "beta"));
        Assert.Equal(UpdateError.BadSignature, e.Kind);
    }

    [Fact]
    public void AppAndChannelMustBeTheOnesAskedFor()
    {
        var bytes = Fixtures.Bytes("vector", "manifest.json");
        Assert.Throws<UpdateException>(() => ReleaseManifest.Verify(bytes, Sig("vector"), [Fixtures.VectorKey], "mumble-neo", "stable"));
        Assert.Throws<UpdateException>(() => ReleaseManifest.Verify(bytes, Sig("vector"), [Fixtures.VectorKey], "other-app", "beta"));
    }

    [Fact]
    public void AnUnknownSchemaIsNoUpdateEvenWhenSigned()
    {
        var key = new TestKey();
        var json = Encoding.UTF8.GetBytes("""{"schema": 2, "app": "mumble-neo", "channel": "beta", "build": "not a number any more"}""");
        var e = Assert.Throws<UpdateException>(() => ReleaseManifest.Verify(json, key.Sign(json), [key.Public], "mumble-neo", "beta"));
        Assert.Equal(UpdateError.UnsupportedSchema, e.Kind);
    }

    [Fact]
    public void UnknownFieldsAreIgnoredAtEveryLevel()
    {
        var site = new FakeSite();
        var key = new TestKey();
        // FakeSite's manifest carries "future_field" at the top and "windows" in an artifact.
        var bytes = site.Publish(key, "beta", "1.0.0", 10, [1, 2, 3]);
        var m =ReleaseManifest.Verify(bytes, key.Sign(bytes), [key.Public], "mumble-neo", "beta");
        Assert.Equal(2, m.Artifacts.Count);
    }

    [Fact]
    public void AnyOfSeveralKeysMayHaveSigned()
    {
        var bytes = Fixtures.Bytes("vector", "manifest.json");
        ReleaseManifest.Verify(bytes, Sig("vector"), [Fixtures.SiteKey, Fixtures.VectorKey], "mumble-neo", "beta");
    }

    [Fact]
    public void NewerMeansAGreaterBuild()
    {
        var m = new ReleaseManifest { Build = 848, Version = "0.1.0" };
        Assert.True(m.IsNewerThan(0));
        Assert.True(m.IsNewerThan(847));
        Assert.False(m.IsNewerThan(848));
        Assert.False(m.IsNewerThan(900));
    }

    private static ReleaseArtifact A(string platform, string arch, string kind, string name) =>
        new() { Platform = platform, Arch = arch, Kind = kind, Name = name };

    [Fact]
    public void PickPrefersTheExactArchThenUniversalThenTheKindOrder()
    {
        var m = new ReleaseManifest
        {
            Artifacts =
            [
                A("windows", "universal", "zip", "uni.zip"),
                A("windows", "arm64", "msi", "arm.msi"),
                A("windows", "arm64", "zip", "arm.zip"),
                A("windows", "arm64", "zip", "arm-second.zip"),
                A("linux", "arm64", "zip", "linux.zip"),
            ],
        };
        Assert.Equal("arm.zip", m.Pick(new UpdateTarget("windows", "arm64", ["zip"]))?.Name);
        Assert.Equal("arm.msi", m.Pick(new UpdateTarget("windows", "arm64", ["msi", "zip"]))?.Name);
        Assert.Equal("uni.zip", m.Pick(new UpdateTarget("windows", "x86_64", ["zip"]))?.Name);
        Assert.Null(m.Pick(new UpdateTarget("windows", "x86_64", ["msi"])));
        Assert.Null(m.Pick(new UpdateTarget("macos", "arm64", ["zip"])));
    }

    [Fact]
    public void ArchNamesAreTheManifestOnes()
    {
        Assert.Equal("arm64", UpdateTarget.ArchName(System.Runtime.InteropServices.Architecture.Arm64));
        Assert.Equal("x86_64", UpdateTarget.ArchName(System.Runtime.InteropServices.Architecture.X64));
        Assert.Null(UpdateTarget.ArchName(System.Runtime.InteropServices.Architecture.X86));
    }
}

public class UpdatePolicyTests
{
    [Fact]
    public void FeedUrlsPerChannelAndTheOverride()
    {
        Assert.Equal("https://dist.thenets.org/mumble-neo/stable/manifest.json", UpdateFeed.ManifestUrl(UpdateChannel.Stable).AbsoluteUri);
        Assert.Equal("https://dist.thenets.org/mumble-neo/beta/manifest.json", UpdateFeed.ManifestUrl(UpdateChannel.Beta).AbsoluteUri);
        Assert.Equal("http://192.168.64.1:8765/mumble-neo/beta/manifest.json",
            UpdateFeed.ManifestUrl(UpdateChannel.Beta, "http://192.168.64.1:8765/mumble-neo/").AbsoluteUri);
        Assert.Equal("http://h/x/manifest.json", UpdateFeed.ManifestUrl(UpdateChannel.Stable, "http://h/x/manifest.json").AbsoluteUri);
        // Not http(s) with a host: ignored.
        Assert.Equal("https://dist.thenets.org/mumble-neo/stable/manifest.json", UpdateFeed.ManifestUrl(UpdateChannel.Stable, "file:///c:/x").AbsoluteUri);
        Assert.Equal("https://dist.thenets.org/mumble-neo/stable/manifest.json", UpdateFeed.ManifestUrl(UpdateChannel.Stable, "  ").AbsoluteUri);
        Assert.Equal("https://dist.thenets.org/mumble-neo/beta/manifest.json.sig",
            UpdateFeed.SignatureUrl(UpdateFeed.ManifestUrl(UpdateChannel.Beta)).AbsoluteUri);
    }

    [Fact]
    public void KeysAreTheSiteKeyUnlessAValidOverride()
    {
        Assert.Equal(Signatures.SitePublicKey, Convert.ToBase64String(Assert.Single(UpdateFeed.Keys(null))));
        Assert.Equal(Signatures.SitePublicKey, Convert.ToBase64String(Assert.Single(UpdateFeed.Keys("short"))));
        var k = new TestKey();
        Assert.Equal(k.PublicBase64, Convert.ToBase64String(Assert.Single(UpdateFeed.Keys(k.PublicBase64))));
    }

    [Fact]
    public void ChannelsParseAndName()
    {
        Assert.Equal(UpdateChannel.Stable, UpdateChannels.Parse(null));
        Assert.Equal(UpdateChannel.Stable, UpdateChannels.Parse("nightly"));
        Assert.Equal(UpdateChannel.Beta, UpdateChannels.Parse(" Beta "));
        Assert.Equal("beta", UpdateChannel.Beta.Id());
        Assert.Equal("Stable", UpdateChannel.Stable.Label());
    }

    [Theory]
    [InlineData("0", false, false, false, true, false, UpdaterSwitch.Reason.Disabled)]
    [InlineData("off", false, false, false, true, false, UpdaterSwitch.Reason.Disabled)]
    [InlineData("1", true, true, true, false, true, UpdaterSwitch.Reason.None)]
    [InlineData(null, true, false, false, true, false, UpdaterSwitch.Reason.TestMode)]
    [InlineData(null, false, true, false, true, false, UpdaterSwitch.Reason.Fake)]
    [InlineData(null, false, false, true, true, false, UpdaterSwitch.Reason.DebugBuild)]
    [InlineData(null, false, false, false, false, false, UpdaterSwitch.Reason.NotInstallable)]
    [InlineData(null, false, false, false, true, true, UpdaterSwitch.Reason.None)]
    [InlineData("maybe", false, false, false, true, true, UpdaterSwitch.Reason.None)]
    public void TheSwitch(string? flag, bool test, bool fake, bool debug, bool installable, bool on, UpdaterSwitch.Reason why)
    {
        var s = UpdaterSwitch.Decide(new(flag, test, fake, debug, installable));
        Assert.Equal((on, why), (s.On, s.Why));
        Assert.Equal(on, s.Explanation is null);
    }

    [Fact]
    public void ADailyCheck()
    {
        var now = new DateTimeOffset(2026, 12, 9, 12, 0, 0, TimeSpan.Zero);
        Assert.True(UpdatePolicy.Due(true, null, now));
        Assert.False(UpdatePolicy.Due(false, null, now));
        Assert.False(UpdatePolicy.Due(true, now.AddHours(-23), now));
        Assert.True(UpdatePolicy.Due(true, now.AddHours(-24), now));
        // A last check in the future (the clock went back): check.
        Assert.True(UpdatePolicy.Due(true, now.AddDays(3), now));
    }

    [Fact]
    public void NeverCutALiveSession()
    {
        Assert.True(UpdatePolicy.ShowNow(manual: false, busy: false));
        Assert.False(UpdatePolicy.ShowNow(manual: false, busy: true));
        Assert.True(UpdatePolicy.ShowNow(manual: true, busy: true));
        Assert.Equal(UpdatePolicy.Restart.Now, UpdatePolicy.RestartChoice(false));
        Assert.Equal(UpdatePolicy.Restart.Confirm, UpdatePolicy.RestartChoice(true));
    }

    [Fact]
    public void TheBuildIsStampedIntoTheAssembly()
    {
        // dotnet/Directory.Build.props: NeoBuild (0 unless -p:NeoBuild / NEO_BUILD).
        var b = AppBuild.Of(typeof(AppBuild).Assembly);
        Assert.True(b.Build >= 0);
        Assert.Equal(b.Build > 0 ? $"{b.Version} ({b.Build})" : $"{b.Version} (development build)", b.Display);
        Assert.Contains(typeof(AppBuild).Assembly.GetCustomAttributes(typeof(System.Reflection.AssemblyMetadataAttribute), false)
            .Cast<System.Reflection.AssemblyMetadataAttribute>(), m => m.Key == "NeoBuild");
    }

    [Fact]
    public void PrefsKeepChannelAutomaticAndLastCheck()
    {
        var store = new MemoryUpdatePrefsStore();
        var p = new UpdatePrefs(store);
        Assert.Equal((UpdateChannel.Stable, true, (DateTimeOffset?)null), (p.Channel, p.Automatic, p.LastCheck));
        var t = new DateTimeOffset(2026, 12, 9, 1, 2, 3, TimeSpan.Zero);
        p.Channel = UpdateChannel.Beta;
        p.Automatic = false;
        p.LastCheck = t;
        var again = new UpdatePrefs(store);
        Assert.Equal((UpdateChannel.Beta, false, (DateTimeOffset?)t), (again.Channel, again.Automatic, again.LastCheck));
        store.Save("not json"u8.ToArray());
        Assert.Equal(UpdateChannel.Stable, new UpdatePrefs(store).Channel);
    }

    [Fact]
    public void AnOutcomeIsReadOnceAndSaidPlainly()
    {
        using var s = new Scratch();
        var path = s.Sub("result.json");
        File.WriteAllText(path, """{"ok": false, "version": "0.2.0", "build": 900, "step": "swap", "message": "The folder is in use."}""");
        var o = UpdateOutcome.Take(path)!;
        Assert.False(File.Exists(path));
        Assert.Equal("The update to 0.2.0 was not installed: The folder is in use. Mumble Neo is still at 0.1.0.",
            o.Describe(new AppBuild("0.1.0", 848)));
        Assert.Null(UpdateOutcome.Take(path));
        Assert.Equal("Mumble Neo was updated to 0.2.0.", (o with { Ok = true }).Describe(new AppBuild("0.2.0", 900)));
    }
}
