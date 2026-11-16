// The small formatters the identity and info dialogs share, ported from
// macos/Sources/NeoKit/Info/InfoFormat.swift (the web's formatSpan,
// formatDuration, kib, formatFingerprint and lossPercent). Numbers are
// formatted invariantly ("0.3 %"), as the web and the Mac show them.

using System.Globalization;
using System.Numerics;

namespace Neo.Core;

public static class InfoFormat
{
    private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

    /// <summary>Swift's rounded(): halves away from zero.</summary>
    internal static double Round(double x) => Math.Round(x, MidpointRounding.AwayFromZero);

    /// <summary>"42 s", "5 min", "3 h 20 min", "4 days" (web formatSpan).</summary>
    public static string Span(double ms)
    {
        var s = Math.Max(0, (long)Round(ms / 1000));
        if (s < 60) return $"{s} s";
        var m = s / 60;
        if (m < 60) return $"{m} min";
        var h = m / 60;
        if (h < 48) return m % 60 != 0 ? $"{h} h {m % 60} min" : $"{h} h";
        return $"{h / 24} days";
    }

    /// <summary>"1 h 5 min", "3 min 12 s", "9 s" (web formatDuration).</summary>
    public static string Duration(double secs)
    {
        var s = Math.Max(0, (long)Math.Floor(secs));
        var h = s / 3600;
        var m = s % 3600 / 60;
        if (h > 0) return $"{h} h {m} min";
        if (m > 0) return $"{m} min {s % 60} s";
        return $"{s} s";
    }

    /// <summary>Bytes as KiB, or MiB from 1 MiB on (one decimal unless whole).</summary>
    public static string Kib(uint n)
    {
        const long mib = 1 << 20;
        long v = n;
        if (v >= mib)
            return v % mib == 0 ? $"{v / mib} MiB" : ((double)v / mib).ToString("0.0", Inv) + " MiB";
        return $"{(long)Round(v / 1024.0)} KiB";
    }

    /// <summary>"AB:CD:…" for a hex fingerprint; anything that is not hex is returned as is.</summary>
    public static string Fingerprint(string hex)
    {
        if (hex.Length == 0 || hex.Length % 2 != 0 || !hex.All(char.IsAsciiHexDigit)) return hex;
        var up = hex.ToUpperInvariant();
        return string.Join(":", Enumerable.Range(0, up.Length / 2).Select(i => up.Substring(i * 2, 2)));
    }

    /// <summary>A hex fingerprint in groups of four, eight groups to a line.</summary>
    public static string Grouped(string fp)
    {
        var sb = new System.Text.StringBuilder();
        for (var i = 0; i < fp.Length; i++)
        {
            if (i > 0 && i % 4 == 0) sb.Append(i % 32 == 0 ? '\n' : ' ');
            sb.Append(fp[i]);
        }
        return sb.ToString();
    }

    /// <summary>"0.3 %" of lost over received + lost, "–" when nothing was counted.</summary>
    public static string LossPercent(uint recv, uint lost)
    {
        var total = (double)recv + lost;
        return total > 0 ? (lost / total * 100).ToString("0.0", Inv) + " %" : "–";
    }

    /// <summary>A number with grouping separators ("12,345").</summary>
    public static string Count<T>(T n) where T : IBinaryInteger<T> => long.CreateTruncating(n).ToString("N0", Inv);

    /// <summary>A number with one decimal ("20.0").</summary>
    internal static string F1(double v) => v.ToString("0.0", Inv);
}
