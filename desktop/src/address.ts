// Server addresses: what the picker, a deep link or DESKTOP_SERVER gives,
// normalised to the URL host the app keys everything by.
//
//   "voice.example.com:8443", "https://voice.example.com:8443/x",
//   "mumble-neo://voice.example.com:8443"      -> "voice.example.com:8443"
//   "voice.example.com"                         -> "voice.example.com" (443)
//
// No port means 443, as in the web client's address field (net/info.ts).

export const SCHEME = 'mumble-neo'

/** The normalised address ("host[:port]"), or null when it is not one. */
export function normalize(input: string): string | null {
  let s = input.trim()
  if (!s) return null
  s = s.replace(new RegExp(`^${SCHEME}:(//)?`, 'i'), '')
  if (!/^https:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null // http://, file://, …
    s = `https://${s}`
  }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return null
  }
  if (u.username || u.password || !u.hostname) return null
  return u.host
}

/** https://<address> as an origin string (no trailing slash). */
export function originOf(address: string): string {
  return new URL(`https://${address}`).origin
}

/** The page the window loads for a server. */
export function pageOf(address: string): string {
  return `${originOf(address)}/`
}

/** The mumble-neo:// URL in a command line (a second instance, a Linux/Windows protocol launch). */
export function deepLinkIn(argv: readonly string[]): string | null {
  const link = argv.find((a) => a.toLowerCase().startsWith(`${SCHEME}:`))
  return link ? normalize(link) : null
}
