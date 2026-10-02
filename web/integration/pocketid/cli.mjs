/**
 * Run a populated Pocket ID for a test written in another language.
 *
 *   node web/integration/pocketid/cli.mjs --redirect-uri http://127.0.0.1:8080/auth/callback
 *
 * Prints ONE line of JSON to stdout once the provider is ready, then keeps it
 * running until stdin closes or the process gets SIGINT/SIGTERM, and removes the
 * container on the way out. A Go test spawns it with a pipe on stdin, reads the
 * line, and closes the pipe (or simply exits) when done:
 *
 *   {
 *     "issuer": "http://localhost:PORT", "apiBase": "http://127.0.0.1:PORT",
 *     "apiKey": "...", "clientId": "mumble-neo", "clientSecret": "...",
 *     "container": "mn-pocketid-...",
 *     "users": { "alice": { "id", "username", "email", "groups", "loginUrl" }, "bob": {...} }
 *   }
 *
 * `loginUrl` is a one-time sign-in link (valid one hour, single use). Visiting it
 * with `?redirect=/interaction?interaction=<id>` signs the browser in and returns
 * it to a pending authorization. More codes: POST {apiBase}/api/users/{id}/one-time-access-token
 * with header X-API-Key: {apiKey} and body {"ttl": 3600}.
 *
 * Flags: --redirect-uri (repeatable, required), --client-id, --public, --no-passkeys.
 * Progress goes to stderr; stdout carries only the JSON.
 */
import { startPocketId } from './pocketid.mjs'

const redirectUris = []
let clientId
let publicClient = false
let passkeys = true
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--redirect-uri') redirectUris.push(argv[++i])
  else if (a === '--client-id') clientId = argv[++i]
  else if (a === '--public') publicClient = true
  else if (a === '--no-passkeys') passkeys = false
  else {
    console.error(`unknown flag ${a}`)
    process.exit(64)
  }
}
if (redirectUris.length === 0) {
  console.error('usage: cli.mjs --redirect-uri URL [--redirect-uri URL...] [--client-id ID] [--public] [--no-passkeys]')
  process.exit(64)
}

const pid = await startPocketId({
  redirectUris,
  clientId,
  publicClient,
  passkeys,
  log: (m) => console.error(`==> ${m}`),
})

const users = {}
for (const [name, u] of Object.entries(pid.users)) {
  users[name] = { id: u.id, username: u.username, email: u.email, groups: u.groups, loginUrl: (await pid.loginCode(name)).url }
}
process.stdout.write(
  JSON.stringify({
    issuer: pid.issuer,
    apiBase: pid.apiBase,
    apiKey: pid.apiKey,
    clientId: pid.clientId,
    clientSecret: pid.clientSecret,
    container: pid.container,
    image: pid.image,
    users,
  }) + '\n',
)

const shutdown = async () => {
  await pid.stop()
  process.exit(0)
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.stdin.resume()
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
