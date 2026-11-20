// This client's identity key on Linux: P-256 made by .NET's ECDsa (OpenSSL,
// which the .NET runtime needs anyway), kept as PKCS#8 in the Secret Service
// (libsecret; the Secret portal inside a Flatpak), or, when no Secret Service
// answers, in a mode-0600 file under $XDG_DATA_HOME/mumble-neo. Windows keeps
// a non-exportable CNG key (CngIdentityKeySource), the Mac the Keychain; Linux
// has no OS key store that signs for us, so the key is exportable here, like
// the portable FileKeyStorage.
//
// NEO_IDENTITY_FILE and NEO_EPHEMERAL are handled before this is asked, as on
// Windows and the Mac: Neo.Shell's EngineFactory.Identity keeps the key in that
// file (raw 32-byte scalar, FileKeyStorage) or in memory, and never calls the
// OS key source. So this class reads no environment; tests pass their own
// secret store and fallback path.
//
// The secret is "neo-identity-v1:<created ms>:<base64 PKCS#8>", one item with
// kind=identity, account=identity-key. When the Secret Service works and the
// fallback file holds a key from an earlier launch without one, the key moves
// into the Secret Service and the file goes, so one identity survives either
// way. A stored key that is not P-256 is replaced, as CNG and the Mac do.

using System.Globalization;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using Neo.Core;
using Neo.Platform.Linux.Desktop;

namespace Neo.Platform.Linux.Identity;

public enum IdentityKeyLocation { None, SecretService, File }

[SupportedOSPlatform("linux")]
public sealed class LinuxIdentityKeySource : IIdentityKeySource
{
    public const string Account = "identity-key";
    public const string FileName = "identity-key.p8";
    private const string Prefix = "neo-identity-v1:";

    private readonly ISecretStore _secrets;

    /// <param name="secrets">Where the PKCS#8 goes (default: libsecret, kind=identity).</param>
    /// <param name="fallbackPath">The file used without a Secret Service (default: DefaultFallbackPath).</param>
    public LinuxIdentityKeySource(ISecretStore? secrets = null, string? fallbackPath = null)
    {
        _secrets = secrets ?? new LibSecretStore(kind: "identity");
        FallbackPath = fallbackPath ?? DefaultFallbackPath;
    }

    public string FallbackPath { get; }

    /// <summary>Where the last LoadOrCreate found or put the key.</summary>
    public IdentityKeyLocation Location { get; private set; }

    /// <summary>Why the Secret Service was not used by the last LoadOrCreate (null: it was).</summary>
    public string? SecretServiceError { get; private set; }

    /// <summary>$XDG_DATA_HOME/mumble-neo/identity-key.p8 (~/.local/share when unset; per app inside a Flatpak).</summary>
    public static string DefaultFallbackPath => Path.Combine(DataHome, "mumble-neo", FileName);

    public static string DataHome
    {
        get
        {
            var x = Environment.GetEnvironmentVariable("XDG_DATA_HOME");
            if (!string.IsNullOrEmpty(x) && Path.IsPathRooted(x)) return x;
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "share");
        }
    }

    public IdentityKey LoadOrCreate()
    {
        string? stored = null;
        Exception? storeError = null;
        try
        {
            stored = _secrets.Secret(Account);
        }
        catch (Exception e)
        {
            storeError = e;
        }
        SecretServiceError = storeError?.Message;

        if (storeError is null)
        {
            if (stored is not null && Decode(stored) is { } s && FromPkcs8(s.Pkcs8) is { } kept)
            {
                Location = IdentityKeyLocation.SecretService;
                return new EcdsaIdentityKey(kept, s.Created);
            }
            if (LoadFile() is { } f && FromPkcs8(f.Pkcs8) is { } fileKey)
            {
                // A key from a launch without a Secret Service: move it in.
                Location = IdentityKeyLocation.File;
                if (TryStore(f.Pkcs8, f.Created))
                {
                    Location = IdentityKeyLocation.SecretService;
                    TryDeleteFile();
                }
                return new EcdsaIdentityKey(fileKey, f.Created);
            }
        }
        else if (LoadFile() is { } f && FromPkcs8(f.Pkcs8) is { } fileKey)
        {
            Location = IdentityKeyLocation.File;
            return new EcdsaIdentityKey(fileKey, f.Created);
        }

        var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var created = (double)DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var pkcs8 = key.ExportPkcs8PrivateKey();
        try
        {
            if (storeError is null && TryStore(pkcs8, created))
            {
                Location = IdentityKeyLocation.SecretService;
            }
            else
            {
                // Throws when the file cannot be written either: EngineFactory
                // then runs on a key for this launch only.
                SaveFile(pkcs8);
                Location = IdentityKeyLocation.File;
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(pkcs8);
        }
        return new EcdsaIdentityKey(key, created);
    }

    /// <summary>Delete the key wherever it is (a new identity on the next LoadOrCreate).</summary>
    public void Delete()
    {
        try
        {
            _secrets.SetSecret(null, Account);
        }
        catch (Exception e)
        {
            SecretServiceError = e.Message;
        }
        TryDeleteFile();
        Location = IdentityKeyLocation.None;
    }

    private bool TryStore(byte[] pkcs8, double created)
    {
        try
        {
            _secrets.SetSecret(Encode(pkcs8, created), Account);
            return true;
        }
        catch (Exception e)
        {
            SecretServiceError = e.Message;
            return false;
        }
    }

    /// <summary>The secret's text for a key.</summary>
    public static string Encode(byte[] pkcs8, double createdMs) =>
        Prefix + ((long)createdMs).ToString(CultureInfo.InvariantCulture) + ":" + Convert.ToBase64String(pkcs8);

    /// <summary>The key and its creation time from a secret's text, or null when it is not one.</summary>
    public static (byte[] Pkcs8, double Created)? Decode(string text)
    {
        if (!text.StartsWith(Prefix, StringComparison.Ordinal)) return null;
        var rest = text.AsSpan(Prefix.Length);
        var colon = rest.IndexOf(':');
        if (colon <= 0 || !long.TryParse(rest[..colon], NumberStyles.None, CultureInfo.InvariantCulture, out var created)) return null;
        try
        {
            return (Convert.FromBase64String(rest[(colon + 1)..].ToString()), created);
        }
        catch (FormatException)
        {
            return null;
        }
    }

    /// <summary>A P-256 key from PKCS#8, or null when the bytes are not one (another curve, RSA, garbage).</summary>
    public static ECDsa? FromPkcs8(byte[] pkcs8)
    {
        var key = ECDsa.Create();
        try
        {
            key.ImportPkcs8PrivateKey(pkcs8, out var read);
            var p = key.ExportParameters(false);
            if (read == pkcs8.Length && key.KeySize == 256 && p.Curve.IsNamed && p.Curve.Oid.Value == "1.2.840.10045.3.1.7") return key;
        }
        catch (CryptographicException)
        {
        }
        key.Dispose();
        return null;
    }

    private (byte[] Pkcs8, double Created)? LoadFile()
    {
        try
        {
            if (!File.Exists(FallbackPath)) return null;
            var bytes = File.ReadAllBytes(FallbackPath);
            var when = File.GetCreationTimeUtc(FallbackPath);
            if (when.Year < 2000) when = File.GetLastWriteTimeUtc(FallbackPath);
            return (bytes, new DateTimeOffset(when, TimeSpan.Zero).ToUnixTimeMilliseconds());
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private void SaveFile(byte[] pkcs8)
    {
        var dir = Path.GetDirectoryName(FallbackPath)!;
        Directory.CreateDirectory(dir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        var tmp = FallbackPath + ".tmp";
        using (var f = new FileStream(tmp, new FileStreamOptions
        {
            Mode = FileMode.Create,
            Access = FileAccess.Write,
            UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
        }))
        {
            f.Write(pkcs8);
            f.Flush(flushToDisk: true);
        }
        File.Move(tmp, FallbackPath, overwrite: true);
    }

    private void TryDeleteFile()
    {
        try
        {
            if (File.Exists(FallbackPath)) File.Delete(FallbackPath);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
        }
    }
}
