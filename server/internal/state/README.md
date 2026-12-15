# state: actor helper API for handler authors

Everything in this package runs on **one goroutine** (the actor). Handlers
are methods `func (a *Actor) handleX(k *call, m *pb.X) *Status` wired in
`dispatch.go`. Never block, never start goroutines that touch actor state,
never call `Submit` from the actor.

## Handler contract

- Return `nil` on success, a `*Status` on failure (`statusf(code, ...)`,
  `denied(perm, ch)`, or a helper below). `finish` turns it into `Result`.
- Typed replies (`Pong`, `AclState`, `BanList`, ...): `k.reply(a, msg)`;
  `finish` then sends nothing else. Custom OK result: set `k.result`.
- Validate everything first, persist second, mutate memory and broadcast last.
- `k.c` is the calling `*client`; `k.req` the request id.

## Sending

| Helper | Use |
| --- | --- |
| `a.send(c, msg)` / `a.sendTo(c, req, msg)` | non-state message, `state_version` 0 (PermissionInfo, TextMessage, PluginData) |
| `a.encodeMsg(msg)` + `a.sendFrame(c, frame)` | encode a non-state message once, send to many |
| `a.broadcast(msg)` / `a.broadcastExcept(c, msg)` | state delta to everyone, new `state_version`, encoded once |
| `a.deltaEach(func(viewer *client) *pb.ServerMessage)` | per-recipient delta (all share one new version; return nil to skip) |
| `a.deltaTo(c, msg)` | state delta for one client only (its own new version) |
| `a.broadcastUser(c, us)` | UserState delta about `c` (strips `listening_volume` for others) |
| `userMsg(us)`, `channelMsg(cs)` | wrap in a ServerMessage |

A full outbound queue marks the client slow; it is removed with
`SLOW_CONSUMER` after the drain. Versions are global: a session may see
gaps, never a decrease.

## Lookups

`a.clients` (map), `a.clientList()` (sorted, safe to mutate during),
`a.target(k, session)` (0 = caller, else NOT_FOUND status),
`a.clientByFingerprint(fp)`, `a.clientsOfUser(uid)`, `a.usersIn(ch)`,
`a.channel(id)` (NOT_FOUND status), `a.chans[id]` (`*channel`:
`.Channel` model fields, `.acl` own entries/groups, `.children`, `.links`),
`a.subtree(id)` (parents first), `a.depth(id)`, `a.isDescendant(ch, anc)`.

Client fields feature handlers use: `session, name, fingerprint, publicKey, userID,
channel, tokens, superUser, joined, addr, hello, lastActive, comment,
commentHash, avatarHash, lastPing (*pb.Ping, for stats), extra
(map[string]any scratch)`, `conn.Stats()`. `a.voiceBucket(session)` is the
live bandwidth bucket.

## Permissions (ACL cache)

| Helper | Use |
| --- | --- |
| `a.permIn(c, ch)` | effective mask |
| `a.has(c, ch, perm)` | all bits; root-only bits checked in root |
| `a.need(c, ch, perm)` | `*Status` PERMISSION_DENIED (with bit and channel) or nil |
| `protected(actor, target)` | ADMIN_PROTECTED for an -admin-fingerprints superuser |
| `a.isMember(c, ch, group)` | group expression in ch |
| `acl.Effective(a.chans, ch)` | AclGet view (`a.chans` implements `acl.Tree`) |

**Invalidation hooks** (call after mutating):

- `a.aclChanged()`: any ACL / group / tree / registration change affecting
  others. Bumps the cache generation, sends everyone `PermissionInfo{flush}`,
  re-evaluates `enter_restricted`, suppress (Speak) and per-client
  `can_enter`, rebuilds voice routes.
- `a.sessionPermsChanged(c)`: only `c`'s inputs changed (tokens, it just got
  registered). Same, for one session.
- Both advance `a.permEpoch`; the voice builder reuses resolved voice
  targets until it (or the tree, a membership or a definition) changes, so
  any permission or group input change **must** go through one of them.
- Setting a channel ACL: `ch.acl = newACL; ch.InheritACL = newACL.InheritACL`
  after `a.store().SetACL(ctx, id, newACL)` succeeds, then `a.aclChanged()`.
- `a.computeEnterRestricted(id)` if you need the value directly.

## State mutation

- `a.moveUser(c, ch, actor)`: move without checks (delta + suppress + temp
  cleanup). `a.setChannel` / `a.afterMove` split it when you build a larger delta.
- `a.removeBy(c, reason, msg, actorSession, 0)`: remove a session (kick/ban);
  sends UserRemoved to everyone incl. `c`, closes with `200+reason`, records
  last-seen, cleans temp channels. `a.remove(c, reason, msg, 0)` for actor 0.
- `a.removeChannel(id, actor)`: delete a subtree (users move to the parent).
- `a.cleanupTemp(id)`: drop empty temporary channels walking up.
- `a.storeUser(c)`: persist comment/avatar of a registered client; for a
  guest, remember the avatar by key (evicting past `-guest-avatar-max`).
- `a.touchGuestAvatar(c)`: mark a guest's remembered avatar used now (join
  and leave do it; `PruneBlobs` forgets ones unused for
  `-guest-avatar-retention`).
- `a.putBlob(data, mime)` / `a.textAsBlob(text)`: content-addressed blobs.
- `a.voiceDirty = true`: anything affecting routing (bumps do it implicitly).

## Configuration (handle_settings.go)

`a.cfg` is the configuration in effect: the flags (`a.base`) with the
runtime settings an admin stored (`config.Settings`, the store's config
table) laid over them at start. `ServerConfigSet` never modifies it: it
builds a new one and `a.applyConfig` swaps it in, publishes it for other
goroutines (`a.Config()`, what `session.Manager.Config` returns) and
re-sends `ServerConfig` to everyone. So always read `a.cfg.X` where you
need it (never keep a copy of a value), and outside the actor read
`Config()` per use. Something that sizes itself from a setting once (a
rate limit bucket, a cap) must notice a new pointer and adjust.

## Store

`a.store()` (or `a.opts.Store`) with `ctx, cancel := a.storeCtx()`. Writes are
synchronous on the actor; structural changes must be persisted before memory
is mutated. Last-seen goes through `a.seen.Record(model.UserSeen{...})`.

## Admission hooks (handle_auth.go)

- Order: bans → `CredentialHook` → registered key → password →
  registered-only → username → max users → replace same fingerprint/account.
- `CredentialHook func(a *Actor, adm *Admission) *pb.Reject`: registration
  sets it in an `init()` in handle_registration.go. Called only when
  `key_link_code` or `admin_bootstrap_token` is set. Set `adm.User` when the
  key ends up registered. Nil hook ⇒ `INVALID_LINK_CODE`.
- Bootstrap token: `a.bootstrapTokenOK(tok)`, `a.spendBootstrapToken()`
  (armed in `New` on a fresh database; `a.BootstrapToken()` for tests).
- Bans: `a.bans` in memory; after `store.SetBans` call `a.setBans(list)`.
  `a.banFor(fp, addr)` matches. Expired bans are pruned hourly.
- `store.AdminGroup` is the root admin group name.

## Other commands

- `&Func{Fn: func(a *Actor){...}}` runs code on the actor (tests, blob
  handlers reading state via `Actor.Submit`).
- `BlobCheck` → `handleBlobCheck` (handle_blobs.go): the upload permission
  check (`checkBlobPurpose`), asked before the body is read.
- `BlobUploaded` → `handleBlobUploaded` (handle_blobs.go) applies the upload and
  returns the Result. A refused `Fresh` upload is deleted while it is still pending.
- The session layer rate-limits text (`message_limit/burst`), plugin data
  (`plugin_message_limit/burst`), Ping (5/s, burst 20), VoiceTargetSet (2/s,
  burst 32), QueryUsers (2/s, burst 10), the four ScreenShare* requests
  (2/s, burst 10, shared), ServerStatusGet (2/s, burst 5) and everything else (20/s, burst 100) before
  requests reach the actor, answering `RATE_LIMITED`.
- `ShareKeyframe` / `ShareStruckOut` (handle_screenshare.go): the video
  relay asking for a coalesced KeyframeRequest, or reporting a share that
  hit the strike rule.

## Server status (handle_status.go)

`ServerStatusGet` (Write in root) is answered from `a.opts.Monitor`
(internal/monitor: traffic, load, probes, log) plus what the actor knows:
users, channels, session names, and each share's layers, viewers (with the
relay's `ViewerState`) and `a.shareStats` (start time, keyframe asks;
kept by `trackShares` in afterDrain and `countKeyframe`).

## Screen sharing (handle_screenshare.go)

`c.share` is the live share (`a.shares` maps ids to sharers),
`c.screenShareV2` the capability. `a.endShare(c, us, actor)` ends a share
(in `us` when given, else its own broadcast); `setChannel` calls
`a.leaveShares` (a move ends the share and drops the mover's
subscriptions elsewhere); `aclChanged` / `sessionPermsChanged` call
`a.checkSharePerms`; `removeBy` drops the share and subscriptions without a
delta. Set `a.videoDirty` after any change the relay must see;
`publishVideo` runs in `afterDrain`, as does `flushKeyframes`
(`a.requestKeyframe(sharer)` coalesces to 1/s).

## Tests

`harness_test.go`: `newHarness(t, tweak)`, `h.join(name, opts...)`,
`h.tryJoin`, `h.do(c, body)` / `h.code` / `h.mustOK`, `h.admin(c)`,
`h.newChannel`, fake clock `h.now`, decoded per-client messages in
`c.conn.(*tconn).all()`. Extend `wrap` for new request types.
