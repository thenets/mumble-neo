// Administration > Channels, after the Admin mock: the channel tree with
// New channel / New subchannel / Rename / Move up / Move down / Delete, and
// the properties of the selected channel (or of the one being created) with
// Revert / Apply. The requests are the channel dialogs' (channelOps.ts):
// ChannelCreate / ChannelUpdate (links too), the description blob for long
// text, ChannelRemove, and the channel's AclSet for "inherit permissions".
// A channel's temporariness is chosen when it is created; ChannelUpdate
// cannot change it afterwards.
//
// Drag a row onto another to nest it there (last among its children), or onto
// the top or bottom edge of a row to put it before or after that row: one
// ChannelUpdate with the new parent and position, then the new siblings
// renumbered (channelModel.dropUpdates). From the keyboard: Move up / Move
// down, and Move into… (a menu of the channels it can go under). The server
// checks Write on the channel and on its new parent, and refuses cycles.

import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { ROOT_CHANNEL, type ChannelId } from '../../contracts/domain'
import { Menu, type MenuEntry } from '../../vista'
import { editAcl, useAcl } from '../dialogs/aclOps'
import { createChannel, DEFAULT_INLINE, updateChannel, useChannelDescription } from '../dialogs/channelOps'
import { useEngine } from '../dialogs/engineContext'
import { errorContext } from '../dialogs/resultText'
import { useServerState } from '../dialogs/serverState'
import { useBusy } from '../dialogs/ui'
import { toast, toastResult } from '../Toast'
import {
  canDrop,
  canMove,
  channelLabel,
  dropPlace,
  dropUpdates,
  formFromChannel,
  isChannelFormDirty,
  linkChanges,
  moveTargets,
  moveUpdates,
  newChannelForm,
  peopleIn,
  subtree,
  treeRows,
  validateChannelForm,
  type ChannelForm,
  type DropPlace,
} from './channelModel'
import { AdminIcons, ApplyBar, Chip, Strip, StripButton, StripSep, Twisty } from './parts'
import './admin.css'

type Mode = { kind: 'edit'; id: ChannelId } | { kind: 'new'; parent: ChannelId }

export function AdminChannels({ onAccess }: { onAccess: (channel: ChannelId) => void }) {
  const engine = useEngine()
  const s = useServerState()
  const ctx = errorContext(s)
  const [mode, setMode] = useState<Mode>({ kind: 'edit', id: ROOT_CHANNEL })
  const [collapsed, setCollapsed] = useState<ReadonlySet<ChannelId>>(new Set())
  const [edits, setEdits] = useState<Partial<ChannelForm>>({})
  const [tried, setTried] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, run] = useBusy()
  const nameRef = useRef<HTMLInputElement | null>(null)
  const treeRef = useRef<HTMLUListElement | null>(null)
  const [dragId, setDragId] = useState<ChannelId | null>(null)
  const [dropAt, setDropAt] = useState<{ target: ChannelId; place: DropPlace } | null>(null)

  // The selected channel went away (deleted here or by someone else): back to its parent or root.
  const editId = mode.kind === 'edit' ? mode.id : null
  const ch = editId !== null ? s.channels.get(editId) : undefined
  useEffect(() => {
    if (mode.kind === 'edit' && !s.channels.has(mode.id)) setMode({ kind: 'edit', id: ROOT_CHANNEL })
    if (mode.kind === 'new' && !s.channels.has(mode.parent)) setMode({ kind: 'edit', id: ROOT_CHANNEL })
  }, [mode, s.channels])

  const desc = useChannelDescription(engine, ch)
  const acl = useAcl(editId, ctx)
  const base: ChannelForm | null =
    mode.kind === 'new' ? newChannelForm(s.channels, mode.parent) : ch ? formFromChannel(ch, desc.text, acl.original?.inheritAcls ?? true) : null
  const form: ChannelForm | null = base ? { ...base, ...edits } : null
  const dirty = !!(base && form && (mode.kind === 'new' || isChannelFormDirty(base, form)))
  const errors = form ? validateChannelForm(form) : {}
  const valid = Object.keys(errors).length === 0
  const set = (patch: Partial<ChannelForm>) => setEdits((e) => ({ ...e, ...patch }))

  const select = (next: Mode) => {
    setMode(next)
    setEdits({})
    setTried(false)
    setConfirmDelete(false)
  }

  const focusName = () =>
    setTimeout(() => {
      nameRef.current?.focus()
      nameRef.current?.select()
    }, 0)

  const rows = treeRows(s.channels, s.users, collapsed)
  const selectedId = mode.kind === 'edit' ? mode.id : null
  const moves = selectedId !== null ? canMove(s.channels, selectedId) : { up: false, down: false }
  const inlineMax = s.config?.inlineTextThreshold || DEFAULT_INLINE
  const parentOf = mode.kind === 'new' ? s.channels.get(mode.parent) : ch?.parent != null ? s.channels.get(ch.parent) : undefined
  const isRoot = mode.kind === 'edit' && ch?.parent === null
  const title = mode.kind === 'new' ? `a new channel in ${channelLabel(parentOf)}` : channelLabel(ch)

  const move = (dir: -1 | 1) =>
    run(async () => {
      if (selectedId === null) return
      for (const u of moveUpdates(s.channels, selectedId, dir)) {
        const r = await engine.send({ type: 'channelUpdate', channel: u.channel, position: u.position })
        if (!toastResult(r, 'Moving the channel', { ctx })) return
      }
    })

  /** Move `id` before / after / into `target` (a drop, or Move into…). */
  const moveTo = (id: ChannelId, target: ChannelId, place: DropPlace) =>
    run(async () => {
      for (const u of dropUpdates(s.channels, id, target, place)) {
        const r = await engine.send({ type: 'channelUpdate', channel: u.channel, position: u.position, ...(u.parent !== undefined ? { parent: u.parent } : {}) })
        if (!toastResult(r, 'Moving the channel', { ctx })) return
      }
      // Show where it went.
      const parent = place === 'into' ? target : s.channels.get(target)?.parent
      if (parent != null) setCollapsed((c) => new Set([...c].filter((x) => x !== parent)))
    })

  const dropTarget = (e: DragEvent<HTMLLIElement>, target: ChannelId): DropPlace | null => {
    if (dragId === null || busy) return null
    const r = e.currentTarget.getBoundingClientRect()
    const place = dropPlace(e.clientY - r.top, r.height)
    return canDrop(s.channels, dragId, target, place) ? place : null
  }

  const endDrag = () => {
    setDragId(null)
    setDropAt(null)
  }

  const intoItems: MenuEntry[] =
    selectedId !== null
      ? moveTargets(s.channels, selectedId).map((c) => ({ label: channelLabel(c), onSelect: () => void moveTo(selectedId, c.id, 'into') }))
      : []

  const remove = () =>
    run(async () => {
      if (!ch || ch.parent === null) return
      const parent = ch.parent
      const r = await engine.send({ type: 'channelRemove', channel: ch.id })
      if (toastResult(r, 'Deleting the channel', { ctx, success: `Deleted #${channelLabel(ch)}.` })) select({ kind: 'edit', id: parent })
    })

  const apply = () =>
    run(async () => {
      setTried(true)
      if (!form || !base || !valid) return
      const fields = { name: form.name.trim(), position: Number(form.position.trim()), maxUsers: Number(form.maxUsers.trim()) }
      if (mode.kind === 'new') {
        const id = await createChannel(engine, ctx, mode.parent, { ...fields, description: form.description, temporary: form.temporary }, inlineMax)
        if (id === null) return
        if (form.links.length) {
          const r = await engine.send({ type: 'channelUpdate', channel: id, linksAdd: form.links })
          toastResult(r, 'Linking the channel', { ctx })
        }
        if (!form.inheritAcls) await editAcl(engine, id, (d) => ({ ...d, inheritAcls: false }), ctx)
        select({ kind: 'edit', id })
        return
      }
      if (!ch) return
      const links = linkChanges(base.links, form.links)
      const descChanged = desc.loaded && form.description.trim() !== base.description.trim()
      const ok = await updateChannel(
        engine,
        ctx,
        ch,
        { ...fields, ...(descChanged ? { description: form.description } : {}), linksAdd: links.add, linksRemove: links.remove },
        inlineMax,
        { quiet: true },
      )
      if (!ok) return
      if (form.inheritAcls !== base.inheritAcls) {
        if (!(await editAcl(engine, ch.id, (d) => ({ ...d, inheritAcls: form.inheritAcls }), ctx))) return
        acl.reload()
      }
      toast(`Saved #${fields.name}.`, { kind: 'success' })
      setEdits({})
      setTried(false)
    })

  const onTreeKey = (e: KeyboardEvent<HTMLLIElement>, i: number) => {
    const row = rows[i]!
    let to = -1
    if (e.key === 'ArrowDown') to = i + 1
    else if (e.key === 'ArrowUp') to = i - 1
    else if (e.key === 'Home') to = 0
    else if (e.key === 'End') to = rows.length - 1
    else if (e.key === 'ArrowRight' && row.hasChildren && collapsed.has(row.channel.id)) {
      e.preventDefault()
      setCollapsed((c) => new Set([...c].filter((x) => x !== row.channel.id)))
      return
    } else if (e.key === 'ArrowLeft' && row.hasChildren && !collapsed.has(row.channel.id)) {
      e.preventDefault()
      setCollapsed((c) => new Set([...c, row.channel.id]))
      return
    } else if (e.key === 'F2') {
      e.preventDefault()
      focusName()
      return
    } else return
    if (to < 0 || to >= rows.length) return
    e.preventDefault()
    select({ kind: 'edit', id: rows[to]!.channel.id })
    ;(treeRef.current?.children[to] as HTMLElement | undefined)?.focus()
  }

  const linkItems: MenuEntry[] = [...s.channels.values()]
    .filter((c) => c.id !== editId)
    .sort((a, b) => channelLabel(a).localeCompare(channelLabel(b)))
    .map((c) => ({
      kind: 'checkbox' as const,
      label: channelLabel(c),
      checked: !!form?.links.includes(c.id),
      onChange: (on: boolean) => form && set({ links: on ? [...form.links, c.id].sort((a, b) => a - b) : form.links.filter((x) => x !== c.id) }),
    }))

  const aclNote = isRoot
    ? 'The base rules for every channel'
    : form?.inheritAcls
      ? `Inherits from ${channelLabel(parentOf)}, plus its own rules`
      : 'Own rules only'
  const subCount = ch ? subtree(s.channels, ch.id).size - 1 : 0

  return (
    <div className="adm-split">
      <div className="adm-split__side">
        <Strip label="Channel commands">
          <StripButton
            icon={AdminIcons.newChannel}
            label="New channel"
            onClick={() => {
              select({ kind: 'new', parent: ROOT_CHANNEL })
              focusName()
            }}
          />
          <StripButton
            icon={AdminIcons.newSub}
            label="New subchannel"
            disabled={selectedId === null}
            onClick={() => {
              if (selectedId === null) return
              setCollapsed((c) => new Set([...c].filter((x) => x !== selectedId)))
              select({ kind: 'new', parent: selectedId })
              focusName()
            }}
          />
          <StripButton icon={AdminIcons.rename} label="Rename" onClick={focusName} />
          <StripSep />
          <StripButton icon={AdminIcons.up} label="Move up" iconOnly disabled={!moves.up || busy} onClick={() => void move(-1)} />
          <StripButton icon={AdminIcons.down} label="Move down" iconOnly disabled={!moves.down || busy} onClick={() => void move(1)} />
          <Menu
            label="Move into"
            items={intoItems}
            className="adm-into-menu v-menu--scroll"
            trigger={(p) => (
              <button type="button" className="adm-tbtn" aria-label="Move into…" title="Move into another channel" disabled={!intoItems.length || busy} {...p}>
                {AdminIcons.moveInto}
              </button>
            )}
          />
          <StripButton
            icon={AdminIcons.remove}
            label="Delete channel"
            iconOnly
            title={isRoot || !ch ? 'Root cannot be deleted' : `Delete ${channelLabel(ch)} and its subchannels`}
            disabled={isRoot || !ch || busy}
            onClick={() => setConfirmDelete(true)}
          />
        </Strip>
        <ul className="adm-tree" role="tree" aria-label="Channels" ref={treeRef}>
          {rows.map((r, i) => {
            const c = r.channel
            const sel = mode.kind === 'edit' && mode.id === c.id
            const drop = dropAt?.target === c.id ? ` is-drop-${dropAt.place}` : ''
            return (
              <li
                key={c.id}
                role="treeitem"
                className={`v-row adm-trow${drop}${dragId === c.id ? ' is-dragging' : ''}`}
                draggable={c.parent !== null && !busy}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/plain', channelLabel(c))
                  setDragId(c.id)
                }}
                onDragOver={(e) => {
                  const place = dropTarget(e, c.id)
                  if (!place) {
                    if (dropAt?.target === c.id) setDropAt(null)
                    return
                  }
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  if (dropAt?.target !== c.id || dropAt.place !== place) setDropAt({ target: c.id, place })
                }}
                onDragLeave={(e) => {
                  if (dropAt?.target === c.id && !e.currentTarget.contains(e.relatedTarget as Node | null)) setDropAt(null)
                }}
                onDrop={(e) => {
                  const place = dropTarget(e, c.id)
                  const id = dragId
                  endDrag()
                  if (!place || id === null) return
                  e.preventDefault()
                  void moveTo(id, c.id, place)
                }}
                onDragEnd={endDrag}
                tabIndex={sel || (selectedId === null && i === 0) ? 0 : -1}
                aria-level={r.depth + 1}
                aria-selected={sel}
                aria-expanded={r.hasChildren ? !collapsed.has(c.id) : undefined}
                data-channel-id={c.id}
                style={{ paddingLeft: 4 + r.depth * 18 }}
                onClick={() => select({ kind: 'edit', id: c.id })}
                onKeyDown={(e) => onTreeKey(e, i)}
              >
                <span
                  className="adm-twisty"
                  aria-hidden="true"
                  onClick={(e) => {
                    if (!r.hasChildren) return
                    e.stopPropagation()
                    setCollapsed((cs) => (cs.has(c.id) ? new Set([...cs].filter((x) => x !== c.id)) : new Set([...cs, c.id])))
                  }}
                >
                  {r.hasChildren ? <Twisty open={!collapsed.has(c.id)} /> : null}
                </span>
                {c.parent === null ? AdminIcons.root : AdminIcons.channel(c.temporary)}
                <span className="adm-trow__name">{channelLabel(c)}</span>
                {c.links.length ? (
                  <span role="img" aria-label="Linked" title="Linked to another channel">
                    {AdminIcons.link}
                  </span>
                ) : null}
                {c.temporary ? <span className="adm-tag">temporary</span> : null}
                <span className="adm-count">{r.count ? `(${r.count})` : ''}</span>
              </li>
            )
          })}
        </ul>
        <p className="adm-hint">
          {AdminIcons.pointer}
          <span>Drag a channel onto another to nest it, or between two rows to reorder.</span>
        </p>
        {confirmDelete && ch ? (
          <div className="adm-confirm" role="alert">
            <span>
              Delete {channelLabel(ch)}
              {subCount ? ` and its ${subCount} subchannel${subCount === 1 ? '' : 's'}` : ''}? People in it move to {channelLabel(parentOf)}.
            </span>
            <span className="adm-applybar__spacer" />
            <button type="button" className="v-btn" onClick={() => setConfirmDelete(false)}>
              Cancel
            </button>
            <button type="button" className="v-btn v-btn--default" disabled={busy} onClick={() => void remove()}>
              Delete
            </button>
          </div>
        ) : null}
      </div>

      <section className="adm-split__main" aria-labelledby="ch-props">
        <h2 id="ch-props" className="v-group-head" style={{ marginBottom: 10 }}>
          Properties of {title}
        </h2>
        {form ? (
          <div className="adm-props">
            <label className="adm-props__label" htmlFor="ch-name">
              Name:
            </label>
            <div>
              <input
                id="ch-name"
                ref={nameRef}
                className="v-field adm-field"
                type="text"
                maxLength={128}
                autoComplete="off"
                value={form.name}
                placeholder={mode.kind === 'new' ? 'New channel' : undefined}
                aria-invalid={tried && errors.name ? true : undefined}
                onChange={(e) => set({ name: e.currentTarget.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void apply()
                  }
                }}
              />
              {tried && errors.name ? (
                <p className="adm-error" role="alert">
                  {errors.name}
                </p>
              ) : null}
            </div>
            <label className="adm-props__label" htmlFor="ch-desc">
              Description:
            </label>
            <div>
              <textarea
                id="ch-desc"
                className="v-field adm-field"
                rows={4}
                value={form.description}
                disabled={mode.kind === 'edit' && !desc.loaded}
                placeholder={mode.kind === 'edit' && !desc.loaded ? 'Loading…' : undefined}
                onChange={(e) => set({ description: e.currentTarget.value })}
              />
              <p className="adm-note">Shown as the channel&apos;s topic. Markdown works.</p>
            </div>
            <label className="adm-props__label" htmlFor="ch-pos">
              Position:
            </label>
            <div>
              <div className="adm-pair">
                <input
                  id="ch-pos"
                  className="v-field adm-num"
                  type="text"
                  inputMode="numeric"
                  value={form.position}
                  aria-invalid={errors.position ? true : undefined}
                  onChange={(e) => set({ position: e.currentTarget.value })}
                />
                <span className="adm-unit">
                  Lower numbers sort first among {parentOf ? `the channels in ${channelLabel(parentOf)}` : 'top-level channels'}.
                </span>
              </div>
              {errors.position ? <p className="adm-error">{errors.position}</p> : null}
            </div>
            <label className="adm-props__label" htmlFor="ch-max">
              Max users:
            </label>
            <div>
              <div className="adm-pair">
                <input
                  id="ch-max"
                  className="v-field adm-num"
                  type="text"
                  inputMode="numeric"
                  value={form.maxUsers}
                  aria-invalid={errors.maxUsers ? true : undefined}
                  onChange={(e) => set({ maxUsers: e.currentTarget.value })}
                />
                <span className="adm-unit">0 means no limit</span>
              </div>
              {errors.maxUsers ? <p className="adm-error">{errors.maxUsers}</p> : null}
            </div>
            <span className="adm-props__label">Options:</span>
            <div className="adm-props__stack">
              <label className="v-check v-check--top set-check">
                <input type="checkbox" checked={form.temporary} disabled={mode.kind === 'edit'} onChange={(e) => set({ temporary: e.currentTarget.checked })} />
                <span>
                  <span className="set-check__label">Temporary</span>
                  <span className="set-check__hint">
                    Removed when the last person leaves.{mode.kind === 'edit' ? ' Chosen when a channel is created.' : ' You are moved into it.'}
                  </span>
                </span>
              </label>
              <label className="v-check v-check--top set-check">
                <input
                  type="checkbox"
                  checked={isRoot ? false : form.inheritAcls}
                  disabled={isRoot || (mode.kind === 'edit' && !acl.original)}
                  onChange={(e) => set({ inheritAcls: e.currentTarget.checked })}
                />
                <span>
                  <span className="set-check__label">Inherit permissions from {isRoot ? 'the parent channel' : channelLabel(parentOf)}</span>
                  <span className="set-check__hint">Turn off to give this channel its own rules only.</span>
                </span>
              </label>
            </div>
            <span className="adm-props__label">Linked channels:</span>
            <div className="adm-props__inline">
              {form.links.map((id) => {
                const c = s.channels.get(id)
                return (
                  <Chip key={id} icon={AdminIcons.link} removeLabel={`Unlink ${channelLabel(c)}`} onRemove={() => set({ links: form.links.filter((x) => x !== id) })}>
                    {channelLabel(c)}
                  </Chip>
                )
              })}
              {form.links.length === 0 ? <span className="adm-note">None — people here hear only this channel.</span> : null}
              <Menu
                label="Link to"
                items={linkItems}
                trigger={(p) => (
                  <button type="button" className="v-btn" {...p}>
                    Link…
                  </button>
                )}
              />
            </div>
            {mode.kind === 'edit' && ch ? (
              <>
                <span className="adm-props__label">In this channel now:</span>
                <span>{peopleIn(s.users, ch.id)}</span>
                <span className="adm-props__label">Access:</span>
                <div className="adm-pair">
                  <button type="button" className="v-btn" onClick={() => onAccess(ch.id)}>
                    Access control…
                  </button>
                  <span className="adm-unit">{aclNote}</span>
                </div>
              </>
            ) : null}
          </div>
        ) : null}
        <ApplyBar
          dirty={dirty}
          what={mode.kind === 'new' ? 'the new channel' : channelLabel(ch)}
          busy={busy}
          canApply={valid}
          applyLabel={mode.kind === 'new' ? 'Create' : 'Apply'}
          onRevert={() => (mode.kind === 'new' ? select({ kind: 'edit', id: mode.parent }) : select(mode))}
          onApply={() => void apply()}
        />
      </section>
    </div>
  )
}
