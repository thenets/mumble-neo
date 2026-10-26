// The join form's one advanced field, "Admin token or account link code":
// which of the two a pasted value is. The server's account link codes are
// ten characters from an alphabet without look-alikes (ABCDEFGHJKMNPQRSTV
// WXYZ23456789), shown as XXXXX-XXXXX and matched ignoring case, dashes and
// spaces (server/internal/state/registration_support.go). Anything else is
// an admin bootstrap token (the generated one is 36 hex digits, which always
// fall outside that alphabet in practice: it has 0, 1, a-f).

const LINK_CODE = /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}$/

export type JoinCode = { adminToken: string } | { linkCode: string } | null

export function classifyJoinCode(raw: string): JoinCode {
  const v = raw.trim()
  if (!v) return null
  const norm = v.replace(/[-\s]/g, '').toUpperCase()
  return LINK_CODE.test(norm) ? { linkCode: v } : { adminToken: v }
}
