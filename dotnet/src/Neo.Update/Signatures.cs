// ed25519 as dist.thenets.org uses it (the dist repo's docs/manifest.md,
// "Verifying"): plain RFC 8032 Ed25519 (no pre-hash, no context) over raw
// bytes, the signature as standard base64 of 64 bytes, the public key as
// base64 of 32 raw bytes.
//
// .NET 9's base class library has no Ed25519. The candidates were:
//   - BouncyCastle.Cryptography (chosen): the Legion of the Bouncy Castle's
//     library, MIT, pure managed code, so it runs on win-arm64, win-x64 and
//     both Linux RIDs with nothing native to ship or fail to load; the C#
//     helper dist's spec itself names.
//   - NSec.Cryptography: a thin, good API, but over libsodium, a native
//     library per RID next to the exe: one more thing that can fail to load
//     in the one component meant to repair a broken install.
//   - libneo (Go's crypto/ed25519 through Neo.Native): exports no ed25519
//     today; adding a C export changes the ABI every client links, and would
//     tie the updater to the protocol core loading.
//   - our own verify: verification touches only public data, but a
//     hand-written curve is exactly the code nobody should review twice.

using Org.BouncyCastle.Math.EC.Rfc8032;

namespace Neo.Update;

public static class Signatures
{
    private const int KeyBytes = 32;
    private const int SignatureBytes = 64;

    /// <summary>
    /// dist.thenets.org's public key (the dist repo's keys/dist.pub): every
    /// manifest and every release file is signed with its private half.
    /// </summary>
    public const string SitePublicKey = "FG5kMIDC+tiXCxkFTXstDAQJ3dPLgtPej5C5drvM7z8=";

    /// <summary>A base64 public key as 32 bytes, or null when it is not one.</summary>
    public static byte[]? PublicKey(string? base64)
    {
        var raw = Base64(base64);
        return raw is { Length: KeyBytes } ? raw : null;
    }

    /// <summary>A base64 signature (a .sig file's text: whitespace around it is fine) as 64 bytes, or null.</summary>
    public static byte[]? Signature(string? base64)
    {
        var raw = Base64(base64);
        return raw is { Length: SignatureBytes } ? raw : null;
    }

    /// <summary>True when signature is a valid ed25519 signature of message by one of the keys.</summary>
    public static bool Verify(byte[] message, byte[]? signature, IEnumerable<byte[]> keys)
    {
        if (signature is not { Length: SignatureBytes }) return false;
        foreach (var key in keys)
        {
            if (key is not { Length: KeyBytes }) continue;
            try
            {
                // Verify(sig, pk, msg): rejects non-canonical S and a key that does not decode.
                if (Ed25519.Verify(signature, 0, key, 0, message, 0, message.Length)) return true;
            }
            catch (ArgumentException)
            {
            }
        }
        return false;
    }

    private static byte[]? Base64(string? s)
    {
        if (s is null) return null;
        try
        {
            return Convert.FromBase64String(s.Trim());
        }
        catch (FormatException)
        {
            return null;
        }
    }
}
