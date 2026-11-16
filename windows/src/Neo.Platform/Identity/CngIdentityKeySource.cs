// This client's identity key as a persisted CNG key: P-256 in the Microsoft
// Software Key Storage Provider, per user, non-exportable. The private key
// never leaves CNG; EcdsaIdentityKey signs through ECDsaCng (P1363 r||s) and
// exports only the 91-byte SPKI. The Mac keeps it in the Keychain
// (macos/Sources/NeoKit/Identity/IdentityStore.swift).
//
// When it was created: the creation time of the key's file in the user's
// key store (%APPDATA%\Microsoft\Crypto\Keys\<unique name>; the software KSP
// takes no custom persisted properties), else its "Modified" property.

using System.Buffers.Binary;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using Neo.Core;

namespace Neo.Platform.Identity;

[SupportedOSPlatform("windows")]
public sealed class CngIdentityKeySource(string keyName = CngIdentityKeySource.DefaultKeyName) : IIdentityKeySource
{
    public const string DefaultKeyName = "Mumble Neo identity";

    public string KeyName { get; } = keyName;

    public static CngProvider Provider => CngProvider.MicrosoftSoftwareKeyStorageProvider;

    public bool Exists() => CngKey.Exists(KeyName, Provider, CngKeyOpenOptions.None);

    /// <summary>
    /// The stored key, or a new one (persisted) when there is none or the key
    /// under the name is not a P-256 signing key, which is deleted (the Mac's
    /// IdentityStore.loadOrCreate replaces stored bytes that are not P-256).
    /// </summary>
    public IdentityKey LoadOrCreate()
    {
        if (Exists())
        {
            var stored = CngKey.Open(KeyName, Provider, CngKeyOpenOptions.None);
            if (Identity(stored) is { } id) return id;
            stored.Delete(); // also disposes it
        }
        var key = Create();
        return Identity(key) ?? throw new CryptographicException($"the new key \"{KeyName}\" is not P-256");
    }

    /// <summary>The key as an identity, or null (key left open) when it is not P-256.</summary>
    private static EcdsaIdentityKey? Identity(CngKey key)
    {
        try
        {
            if (key.Algorithm != CngAlgorithm.ECDsaP256 && key.Algorithm.Algorithm != "ECDSA") return null;
            var ecdsa = new ECDsaCng(key);
            if (ecdsa.KeySize != 256)
            {
                ecdsa.Dispose();
                return null;
            }
            return new EcdsaIdentityKey(ecdsa, Created(key));
        }
        catch (CryptographicException)
        {
            return null;
        }
    }

    /// <summary>Delete the key (a new identity on the next LoadOrCreate).</summary>
    public void Delete()
    {
        if (!Exists()) return;
        using var key = CngKey.Open(KeyName, Provider, CngKeyOpenOptions.None);
        key.Delete();
    }

    private CngKey Create()
    {
        var p = new CngKeyCreationParameters
        {
            Provider = Provider,
            ExportPolicy = CngExportPolicies.None,
            KeyUsage = CngKeyUsages.Signing,
            KeyCreationOptions = CngKeyCreationOptions.None,
        };
        return CngKey.Create(CngAlgorithm.ECDsaP256, KeyName, p);
    }

    private static double Created(CngKey key)
    {
        try
        {
            if (key.UniqueName is { Length: > 0 } unique)
            {
                var file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Microsoft", "Crypto", "Keys", unique);
                if (File.Exists(file)) return new DateTimeOffset(File.GetCreationTimeUtc(file), TimeSpan.Zero).ToUnixTimeMilliseconds();
            }
            // NCRYPT_LAST_MODIFIED_PROPERTY: a FILETIME.
            if (key.HasProperty("Modified", CngPropertyOptions.None))
            {
                var v = key.GetProperty("Modified", CngPropertyOptions.None).GetValue();
                if (v is { Length: 8 })
                    return DateTimeOffset.FromFileTime(BinaryPrimitives.ReadInt64LittleEndian(v)).ToUnixTimeMilliseconds();
            }
        }
        catch (Exception e) when (e is CryptographicException or IOException or UnauthorizedAccessException)
        {
        }
        return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    }
}
