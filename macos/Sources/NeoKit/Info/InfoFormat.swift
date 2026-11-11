// The small formatters the identity and info dialogs share, ported from the
// web client: formatSpan (dialogs/banModel.ts), formatDuration and kib
// (dialogs/ui.tsx, ServerInfoDialog.tsx), formatFingerprint
// (net/identity.ts) and lossPercent (UserInfoDialog.tsx).

import Foundation

public enum InfoFormat {
    /// "42 s", "5 min", "3 h 20 min", "4 days" (web formatSpan).
    public static func span(ms: Double) -> String {
        let s = max(0, Int((ms / 1000).rounded()))
        if s < 60 { return "\(s) s" }
        let m = s / 60
        if m < 60 { return "\(m) min" }
        let h = m / 60
        if h < 48 { return m % 60 != 0 ? "\(h) h \(m % 60) min" : "\(h) h" }
        return "\(h / 24) days"
    }

    /// "1 h 5 min", "3 min 12 s", "9 s" (web formatDuration).
    public static func duration(secs: Double) -> String {
        let s = max(0, Int(secs.rounded(.down)))
        let h = s / 3600
        let m = (s % 3600) / 60
        if h > 0 { return "\(h) h \(m) min" }
        if m > 0 { return "\(m) min \(s % 60) s" }
        return "\(s) s"
    }

    /// Bytes as KiB, or MiB from 1 MiB on (one decimal unless whole).
    public static func kib(_ n: UInt32) -> String {
        let mib = 1 << 20
        let v = Int(n)
        if v >= mib {
            return v % mib == 0 ? "\(v / mib) MiB" : String(format: "%.1f MiB", Double(v) / Double(mib))
        }
        return "\(Int((Double(v) / 1024).rounded())) KiB"
    }

    /// "AB:CD:…" for a hex fingerprint; anything that is not hex is returned as is.
    public static func fingerprint(_ hex: String) -> String {
        guard !hex.isEmpty, hex.count % 2 == 0, hex.allSatisfy(\.isHexDigit) else { return hex }
        let up = Array(hex.uppercased())
        return stride(from: 0, to: up.count, by: 2).map { String(up[$0..<$0 + 2]) }.joined(separator: ":")
    }

    /// A hex fingerprint in groups of four, eight groups to a line.
    public static func grouped(_ fp: String) -> String {
        var out = ""
        for (i, ch) in fp.enumerated() {
            if i > 0 && i % 4 == 0 { out += i % 32 == 0 ? "\n" : " " }
            out.append(ch)
        }
        return out
    }

    /// "0.3 %" of lost over received + lost, "–" when nothing was counted.
    public static func lossPercent(recv: UInt32, lost: UInt32) -> String {
        let total = Double(recv) + Double(lost)
        return total > 0 ? String(format: "%.1f %%", Double(lost) / total * 100) : "–"
    }

    /// A number with grouping separators ("12,345" in English).
    public static func count<T: BinaryInteger>(_ n: T) -> String {
        Int(n).formatted(.number.grouping(.automatic))
    }
}
