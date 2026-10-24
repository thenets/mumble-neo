// Registered users: list with last seen / last channel, rename, remove, and
// each account's identity keys (remove one).

import { useEffect, useState } from 'react'
import { Perm, type RegisteredUser, type UserId } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toastResult } from '../Toast'
import { useEngine } from './engineContext'
import { describeError, errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Notice, channelPath, formatAgo, rememberUserNames, useBusy } from './ui'

export function RegisteredUsersDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const can = useCan(undefined, Perm.Register)
  const [users, setUsers] = useState<RegisteredUser[] | null>(null)
  const [loadError, setLoadError] = useState<string>()
  const [filter, setFilter] = useState('')
  const [open, setOpen] = useState<UserId | null>(null)

  const load = async () => {
    const r = await engine.send({ type: 'userListGet' })
    if (!r.ok) return setLoadError(describeError(r.error, 'Loading registered users'))
    setLoadError(undefined)
    rememberUserNames(engine, r.value.map((u) => [u.userId, u.name]))
    setUsers([...r.value].sort((a, b) => a.name.localeCompare(b.name)))
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  const online = new Set([...s.users.values()].flatMap((u) => (u.userId !== undefined ? [u.userId] : [])))
  const q = filter.trim().toLowerCase()
  const shown = (users ?? []).filter((u) => !q || u.name.toLowerCase().includes(q))

  return (
    <Modal
      size="lg"
      title="Registered users"
      description={users ? `${users.length} account${users.length === 1 ? '' : 's'}` : undefined}
      onClose={onClose}
      footer={
        <button type="button" className="v-btn dlg-btn" onClick={onClose}>
          Close
        </button>
      }
    >
      {can === false && <Notice tone="warn">You do not have Register permission on this server.</Notice>}
      {loadError && <Notice tone="warn">{loadError}</Notice>}
      {!users && !loadError && <p className="dlg-hint">Loading…</p>}
      {users && (
        <>
          <input className="v-field dlg-input dlg-search" type="search" placeholder="Filter by name" aria-label="Filter registered users" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <ul className="dlg-list" aria-label="Registered users">
            {shown.map((u) => (
              <UserRow
                key={u.userId}
                user={u}
                online={online.has(u.userId)}
                lastChannel={s.channels.has(u.lastChannel) ? channelPath(s.channels, u.lastChannel) : undefined}
                readOnly={can === false}
                expanded={open === u.userId}
                onToggle={() => setOpen(open === u.userId ? null : u.userId)}
                onChanged={(next) => setUsers((list) => (list ?? []).flatMap((x) => (x.userId !== u.userId ? [x] : next ? [next] : [])))}
                ctx={errorContext(s)}
              />
            ))}
            {shown.length === 0 && <li className="dlg-empty">{users.length ? 'No names match.' : 'Nobody is registered yet.'}</li>}
          </ul>
        </>
      )}
    </Modal>
  )
}

function UserRow({
  user,
  online,
  lastChannel,
  readOnly,
  expanded,
  onToggle,
  onChanged,
  ctx,
}: {
  user: RegisteredUser
  online: boolean
  lastChannel?: string | undefined
  readOnly: boolean
  expanded: boolean
  onToggle: () => void
  /** null = removed. */
  onChanged: (u: RegisteredUser | null) => void
  ctx: ReturnType<typeof errorContext>
}) {
  const engine = useEngine()
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(user.name)
  const [confirm, setConfirm] = useState(false)
  const [busy, run] = useBusy()

  const rename = () =>
    run(async () => {
      const n = name.trim()
      if (!n || n === user.name) return setRenaming(false)
      const r = await engine.send({ type: 'userListUpdate', userId: user.userId, name: n })
      if (toastResult(r, 'Renaming', { ctx, success: `Renamed to ${n}.` })) {
        rememberUserNames(engine, [[user.userId, n]])
        onChanged({ ...user, name: n })
        setRenaming(false)
      }
    })

  const remove = () =>
    run(async () => {
      const r = await engine.send({ type: 'userListUpdate', userId: user.userId, remove: true })
      if (toastResult(r, 'Removing the registration', { ctx, success: `Unregistered ${user.name}.` })) onChanged(null)
    })

  const keysId = `keys-${user.userId}`
  return (
    <li className="dlg-list-row reg-row">
      <div className="reg-main">
        {renaming ? (
          <form
            className="dlg-inline-form"
            onSubmit={(e) => {
              e.preventDefault()
              void rename()
            }}
          >
            <input
              className="v-field dlg-input"
              aria-label={`New name for ${user.name}`}
              value={name}
              autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setRenaming(false)
                  setName(user.name)
                }
              }}
            />
            <button type="submit" className="v-btn dlg-btn is-small is-primary" disabled={busy}>
              Save
            </button>
          </form>
        ) : (
          <div className="reg-title">
            <span className="dlg-truncate">{user.name}</span>
            <span className="dlg-tag is-quiet">#{user.userId}</span>
            {online && <span className="dlg-tag is-accent">online</span>}
          </div>
        )}
        <p className="dlg-hint">
          {online ? 'Connected now' : user.lastSeen ? `Last seen ${formatAgo(user.lastSeen)}` : 'Never seen'}
          {lastChannel && ` · ${lastChannel}`} · {user.keyCount} key{user.keyCount === 1 ? '' : 's'}
        </p>
        {expanded && <KeyList id={keysId} userId={user.userId} readOnly={readOnly} ctx={ctx} onCount={(n) => n !== user.keyCount && onChanged({ ...user, keyCount: n })} />}
      </div>
      <div className="dlg-row-actions">
        <button type="button" className="v-btn dlg-btn is-small" aria-expanded={expanded} aria-controls={keysId} onClick={onToggle}>
          Keys
        </button>
        {!readOnly && !renaming && (
          <button type="button" className="v-btn dlg-btn is-small" aria-label={`Rename ${user.name}`} onClick={() => setRenaming(true)}>
            Rename
          </button>
        )}
        {!readOnly && (
          <button
            type="button"
            className={`v-btn dlg-btn is-small ${confirm ? 'is-danger' : 'is-danger-quiet'}`}
            aria-label={confirm ? `Really unregister ${user.name}?` : `Unregister ${user.name}`}
            disabled={busy}
            onClick={() => (confirm ? void remove() : setConfirm(true))}
            onBlur={() => setConfirm(false)}
          >
            {confirm ? 'Really?' : 'Remove'}
          </button>
        )}
      </div>
    </li>
  )
}

function KeyList({ id, userId, readOnly, ctx, onCount }: { id: string; userId: UserId; readOnly: boolean; ctx: ReturnType<typeof errorContext>; onCount: (n: number) => void }) {
  const engine = useEngine()
  const [keys, setKeys] = useState<string[] | null>(null)
  const [error, setError] = useState<string>()
  const [busy, run] = useBusy()

  useEffect(() => {
    let live = true
    void engine.send({ type: 'keyList', userId }).then((r) => {
      if (!live) return
      if (!r.ok) return setError(describeError(r.error, 'Loading keys', ctx))
      setKeys(r.value)
      onCount(r.value.length)
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, userId])

  const remove = (fp: string) =>
    run(async () => {
      const r = await engine.send({ type: 'keyRemove', fingerprint: fp })
      if (toastResult(r, 'Removing the key', { ctx, success: 'Key removed.' })) {
        const next = (keys ?? []).filter((k) => k !== fp)
        setKeys(next)
        onCount(next.length)
      }
    })

  return (
    <div id={id} className="key-list">
      {error && <p className="dlg-error">{error}</p>}
      {!keys && !error && <p className="dlg-hint">Loading keys…</p>}
      {keys && (
        <ul className="dlg-list is-nested" aria-label="Identity keys">
          {keys.map((k) => (
            <li key={k} className="dlg-list-row">
              <span className="mono dlg-truncate" title={k}>
                {k}
              </span>
              {!readOnly && (
                <button type="button" className="v-btn dlg-btn is-small is-danger-quiet" aria-label={`Remove key ${k.slice(0, 12)}`} disabled={busy} onClick={() => void remove(k)}>
                  Remove
                </button>
              )}
            </li>
          ))}
          {keys.length === 0 && <li className="dlg-empty">No keys.</li>}
        </ul>
      )}
    </div>
  )
}
