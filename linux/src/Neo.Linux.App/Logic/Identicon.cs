// The avatar colour and initials of a user (the Windows Brand.Identicon and
// Brand.Initials, macos Theme.swift): a user is always the same colour, from
// the fingerprint when known. Pure: tested on any OS.

using Neo.Core;

namespace Neo.Linux.App;

public static class Identicon
{
    /// <summary>The identicon palette (RGB): a user is always the same colour.</summary>
    public static readonly uint[] Palette =
    [
        0x5865f2, 0x3ba55d, 0xfaa61a, 0xed4245, 0xeb459e, 0x9b59b6, 0x1abc9c, 0xe67e22, 0x3498db, 0xf1c40f, 0x16a085, 0xc0392b,
    ];

    /// <summary>The avatar colour (0xRRGGBB): from the fingerprint when known (stable across sessions), else the session id.</summary>
    public static uint Color(string? fingerprint, uint session)
    {
        uint h = 0;
        if (fingerprint is { } fp)
        {
            foreach (var b in System.Text.Encoding.UTF8.GetBytes(fp)) h = unchecked(h * 31 + b);
        }
        else
        {
            h = session;
        }
        return Palette[h % (uint)Palette.Length];
    }

    public static uint Color(User u) => Color(u.Fingerprint, u.Session);

    /// <summary>One or two initials for an avatar.</summary>
    public static string Initials(string name)
    {
        var words = name.Split([' ', '_', '-', '.'], StringSplitOptions.RemoveEmptyEntries).Take(2);
        var s = string.Concat(words.Select(w => char.ConvertFromUtf32(char.ConvertToUtf32(w, 0))));
        return s.Length == 0 ? "?" : s.ToUpperInvariant();
    }

    /// <summary>The colour's channels as 0..1 doubles (Cairo).</summary>
    public static (double R, double G, double B) Rgb(uint c) =>
        (((c >> 16) & 0xff) / 255.0, ((c >> 8) & 0xff) / 255.0, (c & 0xff) / 255.0);
}
