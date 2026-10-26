// Administration > Registered users: name, key fingerprint, last seen, admin
// and groups for every registration, with Rename…, Grant admin / Revoke admin
// and Unregister, after the Admin mock. Admin is membership of the root
// channel's "admin" group, changed with the root's AclSet (groupModel.ts);
// groups are the root channel's. Keys come from KeyList, one request per
// registration. Your own admin box is locked: unticking it would lock you
// out of this page.

import { useEffect, useState } from 'react'
import { ROOT_CHANNEL, type RegisteredUser, type UserId } from '../../contracts/domain'
import { formatFingerprint } from '../../net/identity'
import { useEngine } from '../dialogs/engineContext'
import { editAcl, useAcl } from '../dialogs/aclOps'
import { loadRegisteredUsers, renameRegistration, unregister } from '../dialogs/registryOps'
import { errorContext } from '../dialogs/resultText'
import { useServerState } from '../dialogs/serverState'
import { formatAgo, useBusy } from '../dialogs/ui'
import { groupsOfUser, isAdminMember, setAdminMember } from './groupModel'
import { AdminIcons, Strip, StripButton, StripSep } from './parts'
import './admin.css'

export function AdminUsers() {
  const engine = useEngine()
  const s = useServerState()
  const ctx = errorContext(s)
  const [users, setUsers] = useState<RegisteredUser[] | null>(null)
  const [error, setError] = useState<string>()
  const [keys, setKeys] = useState<ReadonlyMap<UserId, string[]>>(new Map())
  const [sel, setSel] = useState<UserId | null>(null)
  const [renaming, setRenaming] = useState<{ id: UserId; name: string } | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, run] = useBusy()
  const root = useAcl(ROOT_CHANNEL, ctx)

  const reload = async () => {
    const r = await loadRegisteredUsers(engine)
    if ('error' in r) return setError(r.error)
    setError(undefined)
    setUsers(r.users)
    // Keep a row selected (the first, to begin with) so the commands are live, as the design shows.
    setSel((cur) => (cur !== null && r.users.some((u) => u.userId === cur) ? cur : (r.users[0]?.userId ?? null)))
    const ks = await Promise.all(r.users.map((u) => engine.send({ type: 'keyList', userId: u.userId })))
    setKeys(new Map(r.users.map((u, i) => [u.userId, ks[i]!.ok ? (ks[i] as { ok: true; value: string[] }).value : []])))
  }
  useEffect(() => {
    void reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  const me = s.session !== null ? s.users.get(s.session) : undefined
  const online = new Set([...s.users.values()].flatMap((u) => (u.userId !== undefined ? [u.userId] : [])))
  const selected = users?.find((u) => u.userId === sel)
  const isAdmin = (id: UserId) => (root.original ? isAdminMember(root.original, id) : false)

  const toggleAdmin = (u: RegisteredUser) =>
    run(async () => {
      const on = !isAdmin(u.userId)
      const ok = await editAcl(engine, ROOT_CHANNEL, (d) => setAdminMember(d, u.userId, on), ctx, on ? `${u.name} is now an admin.` : `${u.name} is no longer an admin.`)
      if (ok) root.reload()
    })

  const rename = (u: RegisteredUser, name: string) =>
    run(async () => {
      const n = name.trim()
      setRenaming(null)
      if (!n || n === u.name) return
      if (await renameRegistration(engine, u, n, ctx)) await reload()
    })

  const remove = (u: RegisteredUser) =>
    run(async () => {
      setConfirm(false)
      if (await unregister(engine, u, ctx)) {
        setSel(null)
        await reload()
        root.reload()
      }
    })

  const self = (u: RegisteredUser | undefined) => !!u && me?.userId === u.userId
  const adminLabel = selected && isAdmin(selected.userId) ? 'Revoke admin' : 'Grant admin'

  return (
    <>
      <div className="adm-listpane">
        <Strip label="User commands">
          <StripButton icon={AdminIcons.rename} label="Rename…" disabled={!selected || busy} onClick={() => selected && setRenaming({ id: selected.userId, name: selected.name })} />
          <StripButton
            icon={AdminIcons.admin}
            label={adminLabel}
            disabled={!selected || busy || !root.original || self(selected)}
            title={self(selected) ? 'You cannot remove your own admin rights here.' : undefined}
            onClick={() => selected && void toggleAdmin(selected)}
          />
          <StripSep />
          <StripButton icon={AdminIcons.remove} label="Unregister" disabled={!selected || busy} onClick={() => setConfirm(true)} />
          <span className="adm-strip__spacer" />
          <span className="adm-strip__count">{users ? `${users.length} registered` : ''}</span>
        </Strip>
        <div className="adm-lvbox">
          <table className="adm-lv" aria-label="Registered users">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Key fingerprint</th>
                <th scope="col">Last seen</th>
                <th scope="col" className="adm-lv__center">
                  Admin
                </th>
                <th scope="col" className="adm-lv__fill">
                  Groups
                </th>
              </tr>
            </thead>
            <tbody>
              {(users ?? []).map((u) => {
                const ks = keys.get(u.userId)
                const isOn = online.has(u.userId)
                return (
                  <tr
                    key={u.userId}
                    className="is-pickable"
                    tabIndex={0}
                    aria-selected={sel === u.userId}
                    data-user-id={u.userId}
                    onClick={() => {
                      setSel(u.userId)
                      setConfirm(false)
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSel(u.userId)
                      } else if (e.key === 'F2') {
                        e.preventDefault()
                        setRenaming({ id: u.userId, name: u.name })
                      }
                    }}
                  >
                    <td>
                      {renaming?.id === u.userId ? (
                        <input
                          className="v-field"
                          type="text"
                          aria-label={`New name for ${u.name}`}
                          value={renaming.name}
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setRenaming({ id: u.userId, name: e.currentTarget.value })}
                          onBlur={() => void rename(u, renaming.name)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void rename(u, renaming.name)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              e.stopPropagation()
                              setRenaming(null)
                            }
                          }}
                        />
                      ) : (
                        u.name
                      )}
                    </td>
                    <td className="adm-mono" title={ks?.join('\n')}>
                      {ks === undefined ? '…' : ks.length ? `${formatFingerprint(ks[0]!).slice(0, 23)}…${ks.length > 1 ? ` +${ks.length - 1}` : ''}` : 'no key'}
                    </td>
                    <td>{isOn ? 'Online now' : u.lastSeen ? formatAgo(u.lastSeen) : 'Never'}</td>
                    <td className="adm-lv__center">
                      <input
                        type="checkbox"
                        aria-label={`${u.name} is an admin`}
                        checked={isAdmin(u.userId)}
                        disabled={!root.original || busy || self(u)}
                        title={self(u) ? 'You cannot remove your own admin rights here.' : undefined}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => void toggleAdmin(u)}
                      />
                    </td>
                    <td className="adm-lv__muted">{root.original ? groupsOfUser(root.original, u.userId).join(', ') : '…'}</td>
                  </tr>
                )
              })}
              {users && users.length === 0 ? (
                <tr>
                  <td colSpan={5} className="adm-lv__empty">
                    Nobody is registered yet.
                  </td>
                </tr>
              ) : null}
              {!users ? (
                <tr>
                  <td colSpan={5} className="adm-lv__empty">
                    {error ?? 'Loading…'}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
      {confirm && selected ? (
        <div className="adm-confirm" role="alert">
          <span>
            Unregister {selected.name}? Their name becomes free for anyone and {self(selected) ? 'you lose' : 'they lose'} everything tied to the registration.
          </span>
          <span className="adm-applybar__spacer" />
          <button type="button" className="v-btn" onClick={() => setConfirm(false)}>
            Cancel
          </button>
          <button type="button" className="v-btn v-btn--default" disabled={busy} onClick={() => void remove(selected)}>
            Unregister
          </button>
        </div>
      ) : null}
      <p className="adm-note">Fingerprints are the SHA-256 of each person&apos;s public key; hover one for the full value. Groups are the root channel&apos;s.</p>
    </>
  )
}
