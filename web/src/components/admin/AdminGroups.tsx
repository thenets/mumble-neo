// Administration > Groups & permissions, after the Admin mock: the groups of
// the chosen channel (defined there or inherited, then the automatic auth
// and all), the selected group's members, the channel its permissions apply
// in, and its Allow / Deny table with what each permission does. It edits
// the same draft as the ACL editor dialog (aclModel.ts) and saves it with
// AclSet; groupModel.ts maps a group's ticks to the channel's own entry for
// it. Anything the table cannot show (per-user entries, entries for here or
// subchannels only) stays one click away in the full ACL editor.

import { useEffect, useMemo, useState } from 'react'
import { ROOT_CHANNEL, type ChannelId, type UserId } from '../../contracts/domain'
import { openDialog } from '../../state/dialogs'
import { Select } from '../../vista'
import { addGroup, addMember, draftFromState, effectiveMembers, isDirty, referencedUserIds, removeMember } from '../dialogs/aclModel'
import { saveAcl, useAcl } from '../dialogs/aclOps'
import { useEngine } from '../dialogs/engineContext'
import { PERMISSIONS } from '../dialogs/permissions'
import { errorContext } from '../dialogs/resultText'
import { useServerState } from '../dialogs/serverState'
import { channelTree, indent, lookupUserIds, useBusy, useUserNames } from '../dialogs/ui'
import { Group } from '../settingsLayout'
import { channelLabel } from './channelModel'
import { AUTO_GROUPS, groupBit, inheritedGroupBit, listedGroups, otherGroupEntries, toggleGroupBit } from './groupModel'
import { AdminIcons, ApplyBar, Chip, Strip, StripButton } from './parts'
import './admin.css'

export function AdminGroups({ channel, onChannel, touch }: { channel: ChannelId; onChannel: (c: ChannelId) => void; touch: boolean }) {
  const engine = useEngine()
  const s = useServerState()
  const ctx = errorContext(s)
  const acl = useAcl(s.channels.has(channel) ? channel : ROOT_CHANNEL, ctx)
  const d = acl.draft
  const [selName, setSelName] = useState('admin')
  const [creating, setCreating] = useState<string | null>(null)
  const [member, setMember] = useState<string | null>(null)
  const [memberError, setMemberError] = useState<string>()
  const [busy, run] = useBusy()
  const names = useUserNames(d ? referencedUserIds(d) : [])

  const groups = d ? listedGroups(d) : []
  const cur = groups.find((g) => g.name === selName) ?? groups[0]
  useEffect(() => {
    if (cur && cur.name !== selName) setSelName(cur.name)
  }, [cur, selName])

  const dirty = !!(acl.original && d && isDirty(acl.original, d))
  const isRoot = channel === ROOT_CHANNEL
  const perms = PERMISSIONS.filter((p) => isRoot || !p.rootOnly)
  const chOptions = useMemo(
    () => channelTree(s.channels).map(({ channel: c, depth }) => ({ value: String(c.id), label: `${indent(depth)}${channelLabel(c)}${c.id === ROOT_CHANNEL ? ' and all subchannels' : ''}` })),
    [s.channels],
  )
  const label = (id: UserId) => names.get(id) ?? `user #${id}`

  const apply = () =>
    run(async () => {
      if (!d) return
      if (await saveAcl(engine, d, ctx, `Saved the permissions of #${channelLabel(s.channels.get(channel))}.`)) acl.reload()
    })

  const addByName = async () => {
    const n = (member ?? '').trim()
    if (!n || !d || !cur?.group) return
    const ids = await lookupUserIds(engine, [n])
    const id = ids.get(n.toLowerCase())
    if (id === undefined) return setMemberError(`No registered user is called “${n}”.`)
    setMemberError(undefined)
    acl.setDraft(addMember(d, cur.name, id))
    setMember(null)
  }

  const others = d && cur ? otherGroupEntries(d, cur.name) : 0
  const auto = cur ? AUTO_GROUPS.find((a) => a.name === cur.name) : undefined

  return (
    <div className="adm-split">
      <div className="adm-split__side adm-split__side--narrow">
        <Strip label="Group commands">
          <StripButton icon={AdminIcons.newGroup} label="New group" disabled={!d || creating !== null} onClick={() => setCreating('')} />
        </Strip>
        <ul className="adm-tree adm-tree--short" role="listbox" aria-label="Groups">
          {groups.map((g) => (
            <li
              key={g.name}
              role="option"
              className="v-row adm-trow adm-trow--tall"
              aria-selected={g.name === cur?.name}
              tabIndex={g.name === cur?.name ? 0 : -1}
              onClick={() => setSelName(g.name)}
              onKeyDown={(e) => {
                const i = groups.indexOf(g)
                const to = e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : -1
                if (to < 0 || to >= groups.length) return
                e.preventDefault()
                setSelName(groups[to]!.name)
                ;(e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus()
              }}
            >
              {AdminIcons.group}
              <span className="adm-trow__name">
                {g.name}
                <span className="adm-trow__sub">{g.note}</span>
              </span>
            </li>
          ))}
          {!d ? <li className="adm-note">{acl.loadError ?? 'Loading…'}</li> : null}
        </ul>
        {creating !== null && d ? (
          <form
            className="adm-pair"
            style={{ marginTop: 8 }}
            onSubmit={(e) => {
              e.preventDefault()
              const n = creating.trim()
              const next = addGroup(d, n)
              if (next === d) return
              acl.setDraft(next)
              setSelName(n)
              setCreating(null)
            }}
          >
            <input className="v-field" style={{ flex: 1 }} aria-label="New group name" placeholder="Group name" value={creating} autoFocus onChange={(e) => setCreating(e.currentTarget.value)} />
            <button type="submit" className="v-btn" disabled={!creating.trim() || addGroup(d, creating.trim()) === d}>
              Add
            </button>
            <button type="button" className="v-btn" onClick={() => setCreating(null)}>
              Cancel
            </button>
          </form>
        ) : null}
      </div>

      <div className="adm-split__main">
        <Group title={cur ? `Group “${cur.name}”` : 'Group'}>
          <div className="adm-props">
            <span className="adm-props__label">Members:</span>
            <div className="adm-props__inline">
              {auto ? (
                <span className="adm-note">{auto.note}</span>
              ) : cur?.group ? (
                <>
                  {effectiveMembers(cur.group).map((id) => (
                    <Chip key={id} removeLabel={`Remove ${label(id)} from ${cur.name}`} onRemove={() => d && acl.setDraft(removeMember(d, cur.name, id))}>
                      {label(id)}
                    </Chip>
                  ))}
                  {effectiveMembers(cur.group).length === 0 ? <span className="adm-note">Nobody yet.</span> : null}
                  {member === null ? (
                    <button type="button" className="v-btn" onClick={() => setMember('')}>
                      Add member…
                    </button>
                  ) : (
                    <form
                      className="adm-pair"
                      onSubmit={(e) => {
                        e.preventDefault()
                        void addByName()
                      }}
                    >
                      <input
                        className="v-field"
                        aria-label={`Registered user to add to ${cur.name}`}
                        placeholder="Registered name"
                        value={member}
                        autoFocus
                        autoComplete="off"
                        onChange={(e) => setMember(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault()
                            e.stopPropagation()
                            setMember(null)
                            setMemberError(undefined)
                          }
                        }}
                      />
                      <button type="submit" className="v-btn" disabled={!member.trim()}>
                        Add
                      </button>
                    </form>
                  )}
                  {memberError ? (
                    <p className="adm-error" role="alert" style={{ flexBasis: '100%' }}>
                      {memberError}
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
            <label className="adm-props__label" id="gr-scope-l" htmlFor="gr-scope">
              Applies in:
            </label>
            <Select
              id="gr-scope"
              labelledBy="gr-scope-l"
              className="set-select"
              touch={touch}
              value={String(channel)}
              options={chOptions}
              onChange={(v) => onChannel(Number(v))}
            />
          </div>
          {cur?.group?.inherited ? <p className="adm-note">Defined in a parent channel. Changing its members here gives this channel its own copy of the group.</p> : null}
          <div className="adm-lvbox">
            <table className="adm-lv" aria-label={cur ? `Permissions of ${cur.name} in ${channelLabel(s.channels.get(channel))}` : 'Permissions'}>
              <thead>
                <tr>
                  <th scope="col">Permission</th>
                  <th scope="col" className="adm-lv__center">
                    Allow
                  </th>
                  <th scope="col" className="adm-lv__center">
                    Deny
                  </th>
                  <th scope="col" className="adm-lv__fill">
                    What it lets people do
                  </th>
                </tr>
              </thead>
              <tbody>
                {d && cur
                  ? perms.map((p) => {
                      const st = groupBit(d, cur.name, p.bit)
                      const inh = inheritedGroupBit(d, cur.name, p.bit)
                      return (
                        <tr key={p.bit}>
                          <th scope="row">{p.name}</th>
                          <td className="adm-lv__center">
                            <input
                              type="checkbox"
                              aria-label={`Allow ${p.name}`}
                              checked={st === 'allow'}
                              onChange={() => acl.setDraft(toggleGroupBit(d, cur.name, p.bit, 'allow'))}
                            />
                          </td>
                          <td className="adm-lv__center">
                            <input
                              type="checkbox"
                              className="adm-deny"
                              aria-label={`Deny ${p.name}`}
                              checked={st === 'deny'}
                              onChange={() => acl.setDraft(toggleGroupBit(d, cur.name, p.bit, 'deny'))}
                            />
                          </td>
                          <td className="adm-lv__muted">
                            {p.hint}
                            {inh !== 'unset' ? ` · inherited: ${inh === 'allow' ? 'allowed' : 'denied'}` : ''}
                          </td>
                        </tr>
                      )
                    })
                  : null}
              </tbody>
            </table>
          </div>
          <p className="adm-note">
            {others > 0 ? `${channelLabel(s.channels.get(channel))} has ${others} more rule${others === 1 ? '' : 's'} for ${cur?.name} (here only or in subchannels only). ` : ''}
            Rules for single people, and their order, are in the{' '}
            <button type="button" className="set-link" onClick={() => openDialog({ kind: 'acl', channelId: channel })}>
              full access control editor
            </button>
            .
          </p>
        </Group>
        <ApplyBar
          dirty={dirty}
          what={`#${channelLabel(s.channels.get(channel))}`}
          busy={busy}
          onRevert={() => acl.original && acl.setDraft(draftFromState(acl.original))}
          onApply={() => void apply()}
        />
      </div>
    </div>
  )
}
