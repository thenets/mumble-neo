/**
 * Single sign-on, as the gateway describes it at GET /api/me.
 *
 * The gateway owns everything about identity: the session lives in an HttpOnly
 * cookie the page cannot read, and the Mumble username of a signed-in user is
 * locked to their account on the server side. All the browser does is ask who
 * it is, and navigate to the gateway's login and logout routes.
 *
 * An older gateway has no /api/me, and a gateway with SSO switched off answers
 * mode "off". Both must produce exactly today's UI, so every failure here —
 * 404, a network error, a body that is not the shape we expect — collapses to
 * mode "off" rather than to an error the user cannot do anything about.
 */

export type AuthMode = 'off' | 'optional' | 'required'

export interface AuthUser {
  username: string
  displayName?: string
  email?: string
  groups?: string[]
}

export interface Me {
  mode: AuthMode
  authenticated: boolean
  user?: AuthUser
  loginUrl: string
  logoutUrl: string
  providerName: string
}

const DEFAULT_LOGIN = '/auth/login'
const DEFAULT_LOGOUT = '/auth/logout'
const DEFAULT_PROVIDER = 'SSO'

/** What a gateway without SSO looks like. */
export const ME_OFF: Me = {
  mode: 'off',
  authenticated: false,
  loginUrl: DEFAULT_LOGIN,
  logoutUrl: DEFAULT_LOGOUT,
  providerName: DEFAULT_PROVIDER,
}

/** How long to wait before giving up and showing the ordinary join form. */
const TIMEOUT_MS = 5000

const isStr = (v: unknown): v is string => typeof v === 'string'

/**
 * Coerce an arbitrary payload into a Me.
 *
 * Same discipline as the settings store: a field that is missing or the wrong
 * type falls back to its default rather than leaking undefined into the UI.
 * "authenticated" without a usable username is treated as a guest, because a
 * signed-in form with an empty locked name would be a dead end.
 */
export function coerceMe(raw: unknown): Me {
  if (typeof raw !== 'object' || raw === null) return { ...ME_OFF }
  const o = raw as Record<string, unknown>
  const mode: AuthMode =
    o.mode === 'optional' || o.mode === 'required' ? o.mode : 'off'

  let user: AuthUser | undefined
  const u = o.user as Record<string, unknown> | undefined
  if (o.authenticated === true && u && typeof u === 'object' && isStr(u.username) && u.username) {
    user = {
      username: u.username,
      displayName: isStr(u.displayName) && u.displayName ? u.displayName : undefined,
      email: isStr(u.email) && u.email ? u.email : undefined,
      groups: Array.isArray(u.groups) ? u.groups.filter(isStr) : [],
    }
  }

  return {
    mode,
    // Identity only means something when SSO is on.
    authenticated: mode !== 'off' && !!user,
    user: mode !== 'off' ? user : undefined,
    loginUrl: sameOriginPath(o.loginUrl, DEFAULT_LOGIN),
    logoutUrl: sameOriginPath(o.logoutUrl, DEFAULT_LOGOUT),
    providerName: isStr(o.providerName) && o.providerName.trim() ? o.providerName.trim() : DEFAULT_PROVIDER,
  }
}

/**
 * Only follow a relative path. The URLs come from our own gateway, but a page
 * that would navigate anywhere a JSON body told it to is one bug away from an
 * open redirect.
 */
function sameOriginPath(v: unknown, fallback: string): string {
  return isStr(v) && v.startsWith('/') && !v.startsWith('//') ? v : fallback
}

export async function fetchMe(): Promise<Me> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch('/api/me', {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctrl.signal,
    })
    if (!res.ok) return { ...ME_OFF }
    return coerceMe(await res.json())
  } catch {
    return { ...ME_OFF }
  } finally {
    clearTimeout(timer)
  }
}

/** The name shown for a signed-in user. */
export function displayNameOf(user: AuthUser): string {
  return user.displayName || user.username
}

/**
 * Leave for the identity provider, coming back to where we are now.
 *
 * Only path and query go into `return`: the gateway rejects anything that is
 * not a same-origin relative path, and a full URL would be turned into "/".
 */
export function signIn(me: Pick<Me, 'loginUrl'>): void {
  const here = location.pathname + location.search
  location.assign(me.loginUrl + '?return=' + encodeURIComponent(here))
}

/**
 * Sign out by POSTing to the gateway, so the server can clear the cookie and
 * redirect. A form submission rather than fetch, because the response is a
 * navigation; GET is the fallback for the rare case the form cannot be built.
 */
export function signOut(me: Pick<Me, 'logoutUrl'>): void {
  try {
    const form = document.createElement('form')
    form.method = 'POST'
    form.action = me.logoutUrl
    form.style.display = 'none'
    document.body.appendChild(form)
    form.submit()
  } catch {
    location.assign(me.logoutUrl)
  }
}
