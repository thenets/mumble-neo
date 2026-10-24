// The ACL editor: the channel's groups (inherit / inheritable, members by
// registered user) and its ordered ACL entries (apply here / in subchannels,
// user or group target, allow/deny per permission). Inherited groups,
// members and entries are shown read only. Saved with AclSet.

import { useEffect, useId, useMemo, useState } from 'react'
import type { AclEntry, AclState, ChannelId, Group, UserId } from '../../contracts/domain'
import { Perm, ROOT_CHANNEL } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toastResult } from '../Toast'
import {
  addEntry,
  addGroup,
  addMember,
  bitState,
  describeGroupExpr,
  draftFromState,
  effectiveMembers,
  isDirty,
  isValidGroupExpr,
  moveEntry,
  referencedUserIds,
  removeEntry,
  removeGroup,
  removeMember,
  setBit,
  setGroupFlags,
  toAclSet,
  updateEntry,
  type AclDraft,
  type BitState,
} from './aclModel'
import { useEngine } from './engineContext'
import { PERMISSIONS } from './permissions'
import { describeError, errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Field, Notice, Switch, Tabs, channelPath, lookupUserIds, tabPanelProps, useBusy, useUserNames } from './ui'

type Tab = 'acl' | 'groups'

export function AclEditorDialog({ channelId, onClose }: { channelId: ChannelId; onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const ch = s.channels.get(channelId)
  const canWrite = useCan(channelId, Perm.Write)
  const [original, setOriginal] = useState<AclState | null>(null)
  const [draft, setDraft] = useState<AclDraft | null>(null)
  const [loadError, setLoadError] = useState<string>()
  const [tab, setTab] = useState<Tab>('acl')
  const [busy, run] = useBusy()
  const idBase = useId()

  useEffect(() => {
    let live = true
    void engine.send({ type: 'aclGet', channel: channelId }).then((r) => {
      if (!live) return
      if (!r.ok) {
        setLoadError(describeError(r.error, 'Loading the ACL', errorContext(s)))
        return
      }
      setOriginal(r.value)
      setDraft(draftFromState(r.value))
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, channelId])

  const names = useUserNames(draft ? referencedUserIds(draft) : [])
  const readOnly = canWrite === false
  const dirty = original && draft ? isDirty(original, draft) : false

  const save = () =>
    run(async () => {
      if (!draft) return
      const r = await engine.send(toAclSet(draft))
      if (toastResult(r, 'Saving the ACL', { ctx: errorContext(s), success: `Saved the ACL of #${ch?.name ?? channelId}.` })) onClose()
    })

  return (
    <Modal
      size="lg"
      title={`ACL of #${ch?.name ?? channelId}`}
      description={channelPath(s.channels, channelId)}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            {readOnly ? 'Close' : 'Cancel'}
          </button>
          {!readOnly && (
            <button type="button" className="v-btn dlg-btn is-primary" disabled={busy || !draft || !dirty} onClick={() => void save()}>
              Save
            </button>
          )}
        </>
      }
    >
      {loadError && <Notice tone="warn">{loadError}</Notice>}
      {readOnly && <Notice tone="warn">You do not have Write permission on this channel; the ACL is read only.</Notice>}
      {!draft && !loadError && <p className="dlg-hint">Loading…</p>}
      {draft && (
        <>
          <Switch
            label="Inherit ACLs from the parent"
            hint={channelId === ROOT_CHANNEL ? 'The root channel has no parent.' : 'Entries from parent channels that apply to subchannels also apply here.'}
            checked={draft.inheritAcls}
            disabled={readOnly || channelId === ROOT_CHANNEL}
            onChange={(v) => setDraft({ ...draft, inheritAcls: v })}
          />
          <Tabs
            idBase={idBase}
            label="ACL sections"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'acl', label: `Entries (${draft.acls.length})` },
              { id: 'groups', label: `Groups (${draft.groups.length})` },
            ]}
          />
          <div {...tabPanelProps(idBase, 'acl')} hidden={tab !== 'acl'}>
            <AclEntries draft={draft} setDraft={setDraft} names={names} readOnly={readOnly} root={channelId === ROOT_CHANNEL} />
          </div>
          <div {...tabPanelProps(idBase, 'groups')} hidden={tab !== 'groups'}>
            <AclGroups draft={draft} original={original!} setDraft={setDraft} names={names} readOnly={readOnly} />
          </div>
        </>
      )}
    </Modal>
  )
}

// ─── entries ────────────────────────────────────────────────────────────────

function entryLabel(e: AclEntry, names: ReadonlyMap<UserId, string>): string {
  if (e.userId !== undefined) return names.get(e.userId) ?? `user #${e.userId}`
  return `@${e.group ?? 'all'}`
}

function AclEntries({
  draft,
  setDraft,
  names,
  readOnly,
  root,
}: {
  draft: AclDraft
  setDraft: (d: AclDraft) => void
  names: ReadonlyMap<UserId, string>
  readOnly: boolean
  root: boolean
}) {
  const [sel, setSel] = useState(() => Math.max(0, draft.acls.findIndex((a) => !a.inherited)))
  const entry = draft.acls[sel]
  const listId = useId()

  const select = (i: number) => setSel(Math.max(0, Math.min(i, draft.acls.length - 1)))

  return (
    <div className="acl-split">
      <div className="acl-side">
        <ul className="dlg-list acl-entry-list" role="listbox" aria-label="ACL entries, in evaluation order" id={listId}>
          {draft.acls.map((a, i) => (
            <li
              key={i}
              role="option"
              aria-selected={i === sel}
              tabIndex={i === sel ? 0 : -1}
              className={`dlg-list-row is-selectable${i === sel ? ' is-selected' : ''}${a.inherited ? ' is-inherited' : ''}`}
              onClick={() => select(i)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  const to = i + (e.key === 'ArrowDown' ? 1 : -1)
                  if (to >= 0 && to < draft.acls.length) {
                    select(to)
                    ;(e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus()
                  }
                }
              }}
            >
              <span className="dlg-truncate">{entryLabel(a, names)}</span>
              <span className="acl-entry-flags">
                {a.inherited && <span className="dlg-tag">inherited</span>}
                <span className="dlg-tag is-quiet" title={`Applies ${a.applyHere ? 'here' : ''}${a.applyHere && a.applySubs ? ' and ' : ''}${a.applySubs ? 'in subchannels' : ''}`}>
                  {a.applyHere ? 'here' : ''}
                  {a.applyHere && a.applySubs ? '+' : ''}
                  {a.applySubs ? 'subs' : ''}
                  {!a.applyHere && !a.applySubs ? 'off' : ''}
                </span>
              </span>
            </li>
          ))}
          {draft.acls.length === 0 && <li className="dlg-empty">No entries: the defaults apply.</li>}
        </ul>
        {!readOnly && (
          <div className="dlg-row-actions">
            <button
              type="button"
              className="v-btn dlg-btn is-small"
              onClick={() => {
                setDraft(addEntry(draft))
                setSel(draft.acls.length)
              }}
            >
              Add
            </button>
            <button type="button" className="v-btn dlg-btn is-small" disabled={!entry || entry.inherited} onClick={() => { setDraft(removeEntry(draft, sel)); select(sel - 1) }}>
              Remove
            </button>
            <button
              type="button"
              className="v-btn dlg-btn is-small"
              aria-label="Move entry up"
              disabled={!entry || entry.inherited || draft.acls[sel - 1]?.inherited !== false}
              onClick={() => {
                setDraft(moveEntry(draft, sel, -1))
                setSel(sel - 1)
              }}
            >
              ↑
            </button>
            <button
              type="button"
              className="v-btn dlg-btn is-small"
              aria-label="Move entry down"
              disabled={!entry || entry.inherited || draft.acls[sel + 1]?.inherited !== false}
              onClick={() => {
                setDraft(moveEntry(draft, sel, 1))
                setSel(sel + 1)
              }}
            >
              ↓
            </button>
          </div>
        )}
      </div>
      <div className="acl-main">
        {entry ? (
          <EntryEditor
            key={sel}
            entry={entry}
            groups={draft.groups}
            names={names}
            readOnly={readOnly || entry.inherited}
            root={root}
            onChange={(patch) => setDraft(updateEntry(draft, sel, patch))}
          />
        ) : (
          <p className="dlg-hint">Add an entry to grant or deny permissions.</p>
        )}
      </div>
    </div>
  )
}

function EntryEditor({
  entry,
  groups,
  names,
  readOnly,
  root,
  onChange,
}: {
  entry: AclEntry
  groups: Group[]
  names: ReadonlyMap<UserId, string>
  readOnly: boolean
  root: boolean
  onChange: (patch: Partial<Omit<AclEntry, 'inherited'>>) => void
}) {
  const engine = useEngine()
  const [mode, setMode] = useState<'group' | 'user'>(entry.userId !== undefined ? 'user' : 'group')
  const [groupText, setGroupText] = useState(entry.group ?? 'all')
  const [userText, setUserText] = useState(entry.userId !== undefined ? (names.get(entry.userId) ?? '') : '')
  const [userError, setUserError] = useState<string>()
  const datalist = useId()
  const radio = useId()
  const groupValid = isValidGroupExpr(groupText)

  // The name arrives asynchronously (QueryUsers).
  const knownName = entry.userId !== undefined ? names.get(entry.userId) : undefined
  useEffect(() => {
    if (knownName && !userText) setUserText(knownName)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [knownName])

  const resolveUser = async () => {
    const n = userText.trim()
    if (!n) return
    if (entry.userId !== undefined && names.get(entry.userId)?.toLowerCase() === n.toLowerCase()) return
    const ids = await lookupUserIds(engine, [n])
    const id = ids.get(n.toLowerCase())
    if (id === undefined) setUserError(`No registered user is called “${n}”.`)
    else {
      setUserError(undefined)
      onChange({ userId: id })
    }
  }

  const perms = PERMISSIONS.filter((p) => root || !p.rootOnly)

  return (
    <div className="acl-entry-editor">
      {entry.inherited && <Notice>Inherited from a parent channel; edit it there.</Notice>}
      <fieldset className="dlg-fieldset" disabled={readOnly}>
        <legend className="dlg-label">Applies to</legend>
        <div className="dlg-inline">
          <label className="dlg-check">
            <input type="checkbox" checked={entry.applyHere} onChange={(e) => onChange({ applyHere: e.target.checked })} />
            This channel
          </label>
          <label className="dlg-check">
            <input type="checkbox" checked={entry.applySubs} onChange={(e) => onChange({ applySubs: e.target.checked })} />
            Subchannels
          </label>
        </div>
      </fieldset>
      <fieldset className="dlg-fieldset" disabled={readOnly}>
        <legend className="dlg-label">Who</legend>
        <div className="dlg-segmented">
          <label>
            <input
              type="radio"
              name={radio}
              checked={mode === 'group'}
              onChange={() => {
                setMode('group')
                onChange({ group: groupValid ? groupText.trim() : 'all' })
              }}
            />
            <span>Group</span>
          </label>
          <label>
            <input
              type="radio"
              name={radio}
              checked={mode === 'user'}
              onChange={() => {
                setMode('user')
                void resolveUser()
              }}
            />
            <span>Registered user</span>
          </label>
        </div>
        {mode === 'group' ? (
          <Field
            label="Group expression"
            error={groupValid ? undefined : 'Not a valid group expression.'}
            hint={groupValid ? describeGroupExpr(groupText) : 'Prefix ! to invert, ~ to evaluate in the ACL’s channel; #token, $fingerprint, sub,a,b,c.'}
          >
            {(p) => (
              <>
                <input
                  {...p}
                  className="v-field dlg-input"
                  list={datalist}
                  value={groupText}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setGroupText(e.target.value)
                    if (isValidGroupExpr(e.target.value)) onChange({ group: e.target.value.trim() })
                  }}
                />
                <datalist id={datalist}>
                  {[...new Set(['all', 'auth', 'in', 'out', 'sub', '~in', '~sub', '!auth', ...groups.map((g) => g.name)])].map((g) => (
                    <option key={g} value={g} />
                  ))}
                </datalist>
              </>
            )}
          </Field>
        ) : (
          <Field
            label="Name"
            error={userError}
            hint={entry.userId !== undefined ? `User id ${entry.userId}. Type another name and press Enter to change.` : 'Type a registered name, then press Enter.'}
          >
            {(p) => (
              <input
                {...p}
                className="v-field dlg-input"
                value={userText}
                autoComplete="off"
                onChange={(e) => setUserText(e.target.value)}
                onBlur={() => void resolveUser()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void resolveUser()
                  }
                }}
              />
            )}
          </Field>
        )}
      </fieldset>
      <PermGrid entry={entry} perms={perms} readOnly={readOnly} onChange={(e) => onChange({ grant: e.grant, deny: e.deny })} />
    </div>
  )
}

function PermGrid({
  entry,
  perms,
  readOnly,
  onChange,
}: {
  entry: AclEntry
  perms: typeof PERMISSIONS
  readOnly: boolean
  onChange: (e: AclEntry) => void
}) {
  const set = (bit: number, want: BitState) => onChange(setBit(entry, bit, bitState(entry, bit) === want ? 'unset' : want))
  return (
    <table className="perm-grid">
      <caption className="dlg-label">Permissions</caption>
      <thead>
        <tr>
          <th scope="col">Permission</th>
          <th scope="col">Allow</th>
          <th scope="col">Deny</th>
        </tr>
      </thead>
      <tbody>
        {perms.map((p) => {
          const st = bitState(entry, p.bit)
          return (
            <tr key={p.bit} className={`is-${st}`}>
              <th scope="row" title={p.hint}>
                {p.name}
                {p.rootOnly && <span className="dlg-tag is-quiet">root</span>}
              </th>
              <td>
                <input type="checkbox" aria-label={`Allow ${p.name}`} checked={st === 'allow'} disabled={readOnly} onChange={() => set(p.bit, 'allow')} />
              </td>
              <td>
                <input type="checkbox" aria-label={`Deny ${p.name}`} checked={st === 'deny'} disabled={readOnly} onChange={() => set(p.bit, 'deny')} />
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

// ─── groups ─────────────────────────────────────────────────────────────────

function AclGroups({
  draft,
  original,
  setDraft,
  names,
  readOnly,
}: {
  draft: AclDraft
  original: AclState
  setDraft: (d: AclDraft) => void
  names: ReadonlyMap<UserId, string>
  readOnly: boolean
}) {
  const engine = useEngine()
  const [selName, setSelName] = useState(draft.groups[0]?.name ?? '')
  const [newName, setNewName] = useState('')
  const [member, setMember] = useState('')
  const [memberError, setMemberError] = useState<string>()
  const g = draft.groups.find((x) => x.name === selName)
  const inheritedOriginal = useMemo(() => original.groups.find((x) => x.name === selName && x.inherited), [original, selName])

  const create = () => {
    const n = newName.trim()
    const next = addGroup(draft, n)
    if (next === draft) {
      setMemberError(undefined)
      return
    }
    setDraft(next)
    setSelName(n)
    setNewName('')
  }

  const addByName = async () => {
    const n = member.trim()
    if (!n || !g) return
    const ids = await lookupUserIds(engine, [n])
    const id = ids.get(n.toLowerCase())
    if (id === undefined) {
      setMemberError(`No registered user is called “${n}”.`)
      return
    }
    setMemberError(undefined)
    setDraft(addMember(draft, g.name, id))
    setMember('')
  }

  const members = g ? effectiveMembers(g) : []
  const label = (id: UserId) => names.get(id) ?? `user #${id}`

  return (
    <div className="acl-split">
      <div className="acl-side">
        <ul className="dlg-list" role="listbox" aria-label="Groups">
          {draft.groups.map((x) => (
            <li
              key={x.name}
              role="option"
              aria-selected={x.name === selName}
              tabIndex={x.name === selName ? 0 : -1}
              className={`dlg-list-row is-selectable${x.name === selName ? ' is-selected' : ''}${x.inherited ? ' is-inherited' : ''}`}
              onClick={() => setSelName(x.name)}
              onKeyDown={(e) => {
                const i = draft.groups.indexOf(x)
                const to = e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : -1
                if (to < 0 || to >= draft.groups.length) return
                e.preventDefault()
                setSelName(draft.groups[to]!.name)
                ;(e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus()
              }}
            >
              <span className="dlg-truncate">{x.name}</span>
              {x.inherited && <span className="dlg-tag">inherited</span>}
            </li>
          ))}
          {draft.groups.length === 0 && <li className="dlg-empty">No groups.</li>}
        </ul>
        {!readOnly && (
          <form
            className="dlg-inline-form"
            onSubmit={(e) => {
              e.preventDefault()
              create()
            }}
          >
            <input className="v-field dlg-input" aria-label="New group name" placeholder="New group" value={newName} onChange={(e) => setNewName(e.target.value)} />
            <button type="submit" className="v-btn dlg-btn is-small" disabled={!newName.trim()}>
              Add
            </button>
          </form>
        )}
      </div>
      <div className="acl-main">
        {!g ? (
          <p className="dlg-hint">Select or create a group.</p>
        ) : (
          <div className="acl-group-editor">
            {g.inherited && <Notice>Defined in a parent channel. Changing it here gives this channel its own copy.</Notice>}
            <Switch
              label="Inherit members"
              hint="Start from the parent channel’s members of this group."
              checked={g.inherit}
              disabled={readOnly}
              onChange={(v) => setDraft(setGroupFlags(draft, g.name, { inherit: v }))}
            />
            <Switch
              label="Inheritable"
              hint="Subchannels may inherit this group."
              checked={g.inheritable}
              disabled={readOnly}
              onChange={(v) => setDraft(setGroupFlags(draft, g.name, { inheritable: v }))}
            />
            <h3 className="dlg-subhead">Members</h3>
            <ul className="dlg-list" aria-label={`Members of ${g.name}`}>
              {members.map((id) => {
                const inherited = g.inherit && g.inheritedMembers.includes(id) && !g.add.includes(id)
                return (
                  <li key={id} className="dlg-list-row">
                    <span className="dlg-truncate">{label(id)}</span>
                    {inherited && <span className="dlg-tag">inherited</span>}
                    {!readOnly && (
                      <button
                        type="button"
                        className="v-btn dlg-btn is-small is-danger-quiet"
                        aria-label={`${inherited ? 'Exclude' : 'Remove'} ${label(id)}`}
                        onClick={() => setDraft(removeMember(draft, g.name, id))}
                      >
                        {inherited ? 'Exclude' : 'Remove'}
                      </button>
                    )}
                  </li>
                )
              })}
              {members.length === 0 && <li className="dlg-empty">No members.</li>}
            </ul>
            {g.remove.length > 0 && (
              <>
                <h3 className="dlg-subhead">Excluded here</h3>
                <ul className="dlg-list" aria-label={`Excluded from ${g.name}`}>
                  {g.remove.map((id) => (
                    <li key={id} className="dlg-list-row is-inherited">
                      <span className="dlg-truncate">{label(id)}</span>
                      {!readOnly && (
                        <button type="button" className="v-btn dlg-btn is-small" aria-label={`Restore ${label(id)}`} onClick={() => setDraft(addMember(draft, g.name, id))}>
                          Restore
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {!readOnly && (
              <form
                className="dlg-inline-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void addByName()
                }}
              >
                <Field label="Add a registered user" error={memberError} className="dlg-grow">
                  {(p) => <input {...p} className="v-field dlg-input" value={member} autoComplete="off" placeholder="Name" onChange={(e) => setMember(e.target.value)} />}
                </Field>
                <button type="submit" className="v-btn dlg-btn is-small" disabled={!member.trim()}>
                  Add member
                </button>
              </form>
            )}
            {!readOnly && !g.inherited && (
              <button
                type="button"
                className="v-btn dlg-btn is-small is-danger-quiet"
                onClick={() => {
                  const next = removeGroup(draft, g.name, inheritedOriginal)
                  setDraft(next)
                  if (!inheritedOriginal) setSelName(next.groups[0]?.name ?? '')
                }}
              >
                {inheritedOriginal ? 'Revert to inherited group' : 'Delete group'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
