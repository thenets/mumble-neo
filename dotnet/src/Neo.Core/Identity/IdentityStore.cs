// This client's identity: one P-256 signing key. A port of
// macos/Sources/NeoKit/Identity/IdentityStore.swift. The private key never
// leaves .NET: libneo gets the 91-byte DER SPKI in ClientConfig and asks for
// signatures through the sign callback, which IdentityKey.Sign answers with
// P1363 r||s, the form WebCrypto produces (and the server and
// internal/identity expect).
//
// The fingerprint is what the web client shows and the server keys
// accounts by: the lowercase hex SHA-256 of the SPKI.
//
// Where the key lives is behind interfaces. IKeyStorage keeps the raw 32
// bytes of a portable key (FileKeyStorage for NEO_IDENTITY_FILE and tests,
// MemoryKeyStorage for ephemeral runs). IIdentityKeySource hands out the
// key itself: Neo.Platform implements it with a non-exportable CNG key
// (Microsoft Software Key Storage Provider) wrapped as an EcdsaIdentityKey
// over ECDsaCng; StorageKeySource is the portable one over IKeyStorage.
// An IdentityKey is a Neo.Native.ISigner, so it plugs into LibNeoClient as is.

using System.Security.Cryptography;

namespace Neo.Core;

/// <summary>
/// The key, immutable and thread-safe: the sign callback runs on a Go thread
/// and must never wait for the UI thread, so it holds one of these.
/// </summary>
public abstract class IdentityKey : Neo.Native.ISigner
{
    /// <summary>The DER SubjectPublicKeyInfo (91 bytes), what Authenticate carries.</summary>
    public abstract byte[] Spki { get; }

    /// <summary>When the key was created (ms since the epoch).</summary>
    public abstract double Created { get; }

    public string Fingerprint => IdentityStore.Fingerprint(Spki);

    public IdentityInfo Info => new(Fingerprint, Created);

    /// <summary>ECDSA P-256 / SHA-256 over message, as 64 bytes r||s (P1363); null when signing failed.</summary>
    public abstract byte[]? Sign(ReadOnlySpan<byte> message);

    /// <summary>libneo's sign callback (Neo.Native.ISigner): false refuses, which fails the attempt.</summary>
    public bool TrySign(ReadOnlySpan<byte> message, Span<byte> signature)
    {
        if (Sign(message) is not { Length: 64 } sig || signature.Length < 64) return false;
        sig.CopyTo(signature);
        return true;
    }
}

/// <summary>An IdentityKey over any .NET ECDsa P-256 key (portable, or ECDsaCng on Windows).</summary>
public sealed class EcdsaIdentityKey : IdentityKey, IDisposable
{
    private readonly ECDsa _key;
    private readonly object _lock = new();
    private readonly byte[] _spki;

    public EcdsaIdentityKey(ECDsa key, double created)
    {
        if (key.KeySize != 256) throw new ArgumentException("the identity key must be P-256", nameof(key));
        _key = key;
        Created = created;
        _spki = key.ExportSubjectPublicKeyInfo();
    }

    public override byte[] Spki => (byte[])_spki.Clone();

    public override double Created { get; }

    public override byte[]? Sign(ReadOnlySpan<byte> message)
    {
        try
        {
            lock (_lock) return _key.SignData(message, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        }
        catch (CryptographicException)
        {
            return null;
        }
    }

    /// <summary>The 32-byte private scalar (portable keys only; a CNG key that does not export throws).</summary>
    public byte[] ExportRaw()
    {
        lock (_lock) return _key.ExportParameters(true).D!;
    }

    public void Dispose() => _key.Dispose();
}

/// <summary>Where the raw key bytes of a portable key live (Swift's KeyStorage).</summary>
public interface IKeyStorage
{
    /// <summary>The stored key and when it was stored, or null when there is none.</summary>
    (byte[] Raw, DateTimeOffset? Created)? Load();

    void Save(byte[] raw);
    void Delete();
}

/// <summary>Hands out this client's identity key, creating it the first time.</summary>
public interface IIdentityKeySource
{
    IdentityKey LoadOrCreate();
}

/// <summary>The portable key source: a key kept as raw bytes in an IKeyStorage.</summary>
public sealed class StorageKeySource(IKeyStorage storage) : IIdentityKeySource
{
    public IdentityKey LoadOrCreate() => IdentityStore.LoadOrCreate(storage);
}

public static class IdentityStore
{
    /// <summary>Lowercase hex SHA-256 of a DER SPKI (the web client's fingerprint).</summary>
    public static string Fingerprint(ReadOnlySpan<byte> spki) => Convert.ToHexStringLower(SHA256.HashData(spki));

    /// <summary>A P-256 key from its 32-byte private scalar, or null when the bytes are not one.</summary>
    public static ECDsa? FromRaw(byte[] raw)
    {
        if (raw.Length != 32) return null;
        try
        {
            var key = ECDsa.Create();
            key.ImportParameters(new ECParameters { Curve = ECCurve.NamedCurves.nistP256, D = raw });
            return key;
        }
        catch (CryptographicException)
        {
            return null;
        }
    }

    /// <summary>
    /// The stored key, or a new one (saved) when there is none or the stored
    /// bytes are not a P-256 key.
    /// </summary>
    public static EcdsaIdentityKey LoadOrCreate(IKeyStorage storage, DateTimeOffset? now = null)
    {
        var at = now ?? DateTimeOffset.UtcNow;
        if (storage.Load() is { } stored && FromRaw(stored.Raw) is { } existing)
            return new EcdsaIdentityKey(existing, (stored.Created ?? at).ToUnixTimeMilliseconds());
        var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var raw = key.ExportParameters(true).D!;
        storage.Save(raw);
        return new EcdsaIdentityKey(key, at.ToUnixTimeMilliseconds());
    }
}

/// <summary>The key in memory only (NEO_EPHEMERAL, tests): a new identity per launch.</summary>
public sealed class MemoryKeyStorage : IKeyStorage
{
    private readonly object _lock = new();
    private (byte[] Raw, DateTimeOffset Created)? _value;

    public (byte[] Raw, DateTimeOffset? Created)? Load()
    {
        lock (_lock) return _value is { } v ? (v.Raw, v.Created) : null;
    }

    public void Save(byte[] raw)
    {
        lock (_lock) _value = (raw, DateTimeOffset.UtcNow);
    }

    public void Delete()
    {
        lock (_lock) _value = null;
    }
}

/// <summary>
/// The key in a file: tests, and NEO_IDENTITY_FILE in test runs. Mode 0600 on
/// Unix; on Windows the file inherits the per-user ACL of the directory it is in.
/// </summary>
public sealed class FileKeyStorage(string path) : IKeyStorage
{
    public string Path { get; } = System.IO.Path.GetFullPath(path);

    public (byte[] Raw, DateTimeOffset? Created)? Load()
    {
        if (!File.Exists(Path)) return null;
        var raw = File.ReadAllBytes(Path);
        DateTimeOffset? created = null;
        try
        {
            created = new DateTimeOffset(File.GetCreationTimeUtc(Path), TimeSpan.Zero);
        }
        catch (IOException)
        {
        }
        return (raw, created);
    }

    public void Save(byte[] raw)
    {
        if (System.IO.Path.GetDirectoryName(Path) is { } dir) Directory.CreateDirectory(dir);
        var tmp = Path + ".tmp";
        if (!OperatingSystem.IsWindows())
        {
            using var f = new FileStream(tmp, new FileStreamOptions
            {
                Mode = FileMode.Create,
                Access = FileAccess.Write,
                UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
            });
            f.Write(raw);
        }
        else
        {
            File.WriteAllBytes(tmp, raw);
        }
        File.Move(tmp, Path, overwrite: true);
    }

    public void Delete()
    {
        if (File.Exists(Path)) File.Delete(Path);
    }
}
