// The join form's advanced field, classified (JoinCode.swift, web
// joinCode.ts). Pure: tested on any OS (dotnet/tests/Neo.Shell.Tests).

namespace Neo.Shell;

/// <summary>
/// The join form's one advanced field, "Admin token or account link code":
/// which of the two a pasted value is (JoinCode.swift, web joinCode.ts).
/// </summary>
public abstract record JoinCode
{
    private JoinCode() { }

    public sealed record AdminToken(string Value) : JoinCode;
    public sealed record LinkCode(string Value) : JoinCode;

    private const string Alphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

    /// <summary>null for an empty field.</summary>
    public static JoinCode? Classify(string raw)
    {
        var v = raw.Trim();
        if (v.Length == 0) return null;
        var norm = new string(v.Where(c => c != '-' && !char.IsWhiteSpace(c)).ToArray()).ToUpperInvariant();
        return norm.Length == 10 && norm.All(c => Alphabet.Contains(c)) ? new LinkCode(v) : new AdminToken(v);
    }
}
