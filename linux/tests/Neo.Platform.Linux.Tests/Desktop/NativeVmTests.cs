// The libsecret store and the GdkPixbuf codec against the real libraries
// (Linux only; the Secret Service ones need the session bus, where GNOME
// Keyring answers in the VM).

using Neo.Core;
using Neo.Platform.Linux.Desktop;
using Neo.Platform.Linux.Identity;

namespace Neo.Platform.Linux.Tests.Desktop;

[Collection("desktop session")]
public class SecretStoreVmTests
{
    private static string NewAccount() => "test-" + Guid.NewGuid().ToString("N")[..12];

    [SessionBusFact]
    public void PasswordsRoundTripInTheSessionCollection()
    {
        var store = new LibSecretStore(kind: "neo-test", collection: LibSecretStore.SessionCollection) { Timeout = TimeSpan.FromSeconds(20) };
        var account = NewAccount();
        Assert.Null(store.Secret(account));
        store.SetSecret("pä55 wörd ✓", account);
        Assert.Equal("pä55 wörd ✓", store.Secret(account));
        store.SetSecret("second", account);
        Assert.Equal("second", store.Secret(account));
        // Another kind is another item.
        Assert.Null(new LibSecretStore(kind: "neo-test-other") { Timeout = TimeSpan.FromSeconds(20) }.Secret(account));
        store.SetSecret(null, account);
        Assert.Null(store.Secret(account));
        store.SetSecret("", account); // clearing nothing is fine
    }

    [SessionBusFact]
    public void TheDefaultKeyringRoundTripsOrSaysWhyNotInTime()
    {
        // The default collection: an unlocked login keyring on a real desktop.
        // The VM's auto-login has none, so GNOME Keyring would prompt to create
        // one: the call must then fail within the timeout with a sentence
        // (FallbackSecrets keeps the password for the launch), never hang.
        var store = new LibSecretStore(kind: "neo-test") { Timeout = TimeSpan.FromSeconds(8) };
        var account = NewAccount();
        var started = DateTime.UtcNow;
        try
        {
            store.SetSecret("kept", account);
        }
        catch (DesktopServiceUnavailableException e)
        {
            Assert.Contains("Secret Service store", e.Message);
            Assert.True(DateTime.UtcNow - started < TimeSpan.FromSeconds(15), "the timeout bounds a prompting keyring");
            return;
        }
        try
        {
            Assert.Equal("kept", store.Secret(account));
        }
        finally
        {
            store.SetSecret(null, account);
        }
        Assert.Null(store.Secret(account));
    }

    [SessionBusFact]
    public void TheIdentityKeyPersistsInTheSecretService()
    {
        var store = new LibSecretStore(kind: "neo-test-identity", collection: LibSecretStore.SessionCollection) { Timeout = TimeSpan.FromSeconds(20) };
        var file = Path.Combine(Path.GetTempPath(), "neo-idkey-vm-" + Guid.NewGuid().ToString("N"), LinuxIdentityKeySource.FileName);
        var source = new LinuxIdentityKeySource(store, file);
        try
        {
            var first = source.LoadOrCreate();
            Assert.Equal(IdentityKeyLocation.SecretService, source.Location);
            Assert.False(File.Exists(file));
            var second = new LinuxIdentityKeySource(store, file).LoadOrCreate();
            Assert.Equal(first.Fingerprint, second.Fingerprint);
            Assert.Equal(first.Created, second.Created);
        }
        finally
        {
            source.Delete();
        }
        Assert.Null(store.Secret(LinuxIdentityKeySource.Account));
    }

    [LinuxFact]
    public void TheLibraryIsInstalled() => Assert.True(LibSecretStore.LibraryPresent);
}

public class PixbufVmTests
{
    private static readonly PixbufImageCodec Codec = PixbufImageCodec.Create();

    /// <summary>A w x h picture: a red-to-green ramp across, blue down, alpha from the column.</summary>
    private static RgbaImage Ramp(int w, int h, bool alpha)
    {
        var px = new byte[w * h * 4];
        for (var y = 0; y < h; y++)
        {
            for (var x = 0; x < w; x++)
            {
                var i = (y * w + x) * 4;
                px[i] = (byte)(255 * x / Math.Max(1, w - 1));
                px[i + 1] = (byte)(255 - px[i]);
                px[i + 2] = (byte)(255 * y / Math.Max(1, h - 1));
                px[i + 3] = alpha ? (byte)(x % 2 == 0 ? 255 : 64) : (byte)255;
            }
        }
        return new RgbaImage(w, h, px);
    }

    [LinuxFact]
    public void PngKeepsEveryPixelAndItsAlpha()
    {
        var image = Ramp(37, 23, alpha: true);
        var png = Codec.Encode(image, "image/png", null);
        Assert.NotNull(png);
        Assert.Equal(0x89, png[0]);
        var info = Codec.Probe(png);
        Assert.Equal(new ImageInfo(37, 23, 1, "PNG"), info);
        var back = Codec.Decode(png, 0);
        Assert.NotNull(back);
        Assert.Equal((37, 23), (back.Width, back.Height));
        Assert.Equal(image.Pixels, back.Pixels);
    }

    [LinuxFact]
    public void JpegIsCloseAndOpaque()
    {
        var image = Ramp(64, 48, alpha: true);
        var jpeg = Codec.Encode(image, "image/jpeg", 0.95);
        Assert.NotNull(jpeg);
        Assert.Equal((0xFF, 0xD8), (jpeg[0], jpeg[1]));
        Assert.Equal("JPEG", Codec.Probe(jpeg)!.Format);
        var back = Codec.Decode(jpeg, 0)!;
        Assert.Equal((64, 48), (back.Width, back.Height));
        double err = 0;
        for (var i = 0; i < back.Pixels.Length; i += 4)
        {
            Assert.Equal(255, back.Pixels[i + 3]);
            for (var c = 0; c < 3; c++) err += Math.Abs(back.Pixels[i + c] - image.Pixels[i + c]);
        }
        Assert.True(err / (64 * 48 * 3) < 6, $"mean error {err / (64 * 48 * 3):0.0}");
        // A lower quality is smaller.
        Assert.True(Codec.Encode(image, "image/jpeg", 0.3)!.Length < jpeg.Length);
    }

    [LinuxFact]
    public void DecodeScalesDownNeverUp()
    {
        var png = Codec.Encode(Ramp(400, 200, alpha: false), "image/png", null)!;
        var small = Codec.Decode(png, 100)!;
        Assert.Equal((100, 50), (small.Width, small.Height));
        var same = Codec.Decode(png, 1000)!;
        Assert.Equal((400, 200), (same.Width, same.Height));
        // Probe reports the stored size whatever it decodes at.
        Assert.Equal((400, 200), (Codec.Probe(png)!.Width, Codec.Probe(png)!.Height));
    }

    [LinuxFact]
    public void ExifOrientationIsReportedAndApplied()
    {
        var jpeg = Codec.Encode(Ramp(40, 20, alpha: false), "image/jpeg", 0.9)!;
        var rotated = WithExifOrientation(jpeg, 6); // 90° clockwise
        var info = Codec.Probe(rotated)!;
        Assert.Equal((40, 20, 6), (info.Width, info.Height, info.Orientation));
        var back = Codec.Decode(rotated, 0)!;
        Assert.Equal((20, 40), (back.Width, back.Height));
        // Scaled and rotated: the longer side is the limit.
        var small = Codec.Decode(rotated, 20)!;
        Assert.Equal((10, 20), (small.Width, small.Height));
    }

    [LinuxFact]
    public void WhatIsNotAnImageIsNull()
    {
        Assert.Null(Codec.Probe("not an image at all"u8));
        Assert.Null(Codec.Decode("not an image at all"u8, 64));
        Assert.Null(Codec.Probe([]));
        Assert.Null(Codec.Encode(Ramp(4, 4, alpha: false), "image/webp", 0.8));
    }

    /// <summary>The JPEG with an APP1 Exif segment holding one IFD0 entry: Orientation.</summary>
    private static byte[] WithExifOrientation(byte[] jpeg, ushort orientation)
    {
        byte[] tiff =
        [
            (byte)'M', (byte)'M', 0, 42, 0, 0, 0, 8, // big-endian, IFD0 at 8
            0, 1, // one entry
            0x01, 0x12, 0, 3, 0, 0, 0, 1, (byte)(orientation >> 8), (byte)orientation, 0, 0, // Orientation, SHORT, 1
            0, 0, 0, 0, // no next IFD
        ];
        var payload = new List<byte>("Exif\0\0"u8.ToArray());
        payload.AddRange(tiff);
        var len = payload.Count + 2;
        var seg = new List<byte> { 0xFF, 0xE1, (byte)(len >> 8), (byte)len };
        seg.AddRange(payload);
        return [jpeg[0], jpeg[1], .. seg, .. jpeg[2..]];
    }
}
