// The join form's one advanced field, "Admin token or account link code":
// which of the two a pasted value is. A port of web/src/components/joinCode.ts.
// The server's account link codes are ten characters from an alphabet
// without look-alikes (ABCDEFGHJKMNPQRSTVWXYZ23456789), shown as XXXXX-XXXXX
// and matched ignoring case, dashes and spaces; anything else is an admin
// bootstrap token.

import Foundation

public enum JoinCode: Equatable, Sendable {
    case adminToken(String)
    case linkCode(String)

    static let alphabet = Set("ABCDEFGHJKMNPQRSTVWXYZ23456789")

    /// nil for an empty field.
    public static func classify(_ raw: String) -> JoinCode? {
        let v = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if v.isEmpty { return nil }
        let norm = v.filter { $0 != "-" && !$0.isWhitespace }.uppercased()
        return norm.count == 10 && norm.allSatisfy(alphabet.contains) ? .linkCode(v) : .adminToken(v)
    }
}
