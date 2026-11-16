using System.Security.Cryptography;

namespace Neo.Native;

/// <summary>
/// Signs with the identity key for libneo's <c>sign</c> callback: ECDSA P-256
/// over SHA-256, written as the 64-byte r‖s (IEEE P1363) signature. Called on
/// a Go thread, twice per connection attempt; it must answer promptly, never
/// wait on the UI thread, and may be called concurrently by several clients.
/// </summary>
public interface ISigner
{
    /// <summary>
    /// Signs <paramref name="message"/> into <paramref name="signature"/> (64
    /// bytes). False refuses, which fails the attempt ("sign-failed", fatal).
    /// </summary>
    bool TrySign(ReadOnlySpan<byte> message, Span<byte> signature);
}

/// <summary>
/// An <see cref="ISigner"/> over an in-memory <see cref="ECDsa"/> P-256 key
/// (a software key: tests, and NEO_IDENTITY_FILE). The app's persisted key
/// (CNG) plugs in through the same interface.
/// </summary>
public sealed class EcdsaSigner : ISigner, IDisposable
{
    private readonly ECDsa _key;
    private readonly Lock _lock = new();

    /// <summary>Takes ownership of a P-256 key.</summary>
    public EcdsaSigner(ECDsa key)
    {
        ArgumentNullException.ThrowIfNull(key);
        if (key.KeySize != 256)
        {
            throw new ArgumentException("the identity key is P-256", nameof(key));
        }
        _key = key;
        Spki = key.ExportSubjectPublicKeyInfo();
    }

    /// <summary>A fresh P-256 key.</summary>
    public static EcdsaSigner Generate() => new(ECDsa.Create(ECCurve.NamedCurves.nistP256));

    /// <summary>The 91-byte DER SubjectPublicKeyInfo, for ClientConfig.identity_spki.</summary>
    public byte[] Spki { get; }

    /// <summary>The key, e.g. to verify a signature in tests.</summary>
    public ECDsa Key => _key;

    public bool TrySign(ReadOnlySpan<byte> message, Span<byte> signature)
    {
        lock (_lock)
        {
            return _key.TrySignData(message, signature, HashAlgorithmName.SHA256,
                DSASignatureFormat.IeeeP1363FixedFieldConcatenation, out var written) && written == 64;
        }
    }

    public void Dispose() => _key.Dispose();
}
