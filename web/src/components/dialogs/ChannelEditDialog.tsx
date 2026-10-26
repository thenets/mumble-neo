// Create a channel (parent given) or edit one (channelId given): name,
// description (Markdown subset; long text goes up as a description blob),
// position, max users, temporary (create only), parent (edit), delete.

import { useMemo, useState } from 'react'
import { Perm, ROOT_CHANNEL, type ChannelId } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toastResult } from '../Toast'
import { createChannel, DEFAULT_INLINE, updateChannel, useChannelDescription } from './channelOps'
import { useEngine } from './engineContext'
import { MarkdownEditor } from './MarkdownEditor'
import { errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Select } from '../../vista'
import { Field, Notice, Switch, channelPath, channelTree, indent, selectProps, useBusy } from './ui'

export function ChannelEditDialog({ channelId, parent, onClose }: { channelId?: ChannelId; parent?: ChannelId; onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const existing = channelId !== undefined ? s.channels.get(channelId) : undefined
  const editing = channelId !== undefined
  const parentId = editing ? (existing?.parent ?? ROOT_CHANNEL) : (parent ?? ROOT_CHANNEL)

  const canWrite = useCan(editing ? channelId : undefined, Perm.Write)
  const canMake = useCan(editing ? undefined : parentId, Perm.MakeChannel)
  const canMakeTemp = useCan(editing ? undefined : parentId, Perm.MakeTempChannel)

  const [name, setName] = useState(existing?.name ?? '')
  // The description may live in a blob: the editor starts once it is known.
  const loadedDesc = useChannelDescription(engine, existing)
  const descLoaded = !editing || loadedDesc.loaded
  const [description, setDescription] = useState<string | null>(null)
  const shownDesc = description ?? (editing ? loadedDesc.text : '')
  const [position, setPosition] = useState(String(existing?.position ?? 0))
  const [maxUsers, setMaxUsers] = useState(String(existing?.maxUsers ?? 0))
  const [temporary, setTemporary] = useState(false)
  const [newParent, setNewParent] = useState<ChannelId>(parentId)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [nameError, setNameError] = useState<string>()
  const [busy, run] = useBusy()

  // Possible parents: anything but the channel itself and its descendants.
  const parents = useMemo(() => {
    const tree = channelTree(s.channels)
    if (!editing) return tree
    const banned = new Set<ChannelId>([channelId!])
    let grew = true
    while (grew) {
      grew = false
      for (const c of s.channels.values()) {
        if (c.parent !== null && banned.has(c.parent) && !banned.has(c.id)) {
          banned.add(c.id)
          grew = true
        }
      }
    }
    return tree.filter((t) => !banned.has(t.channel.id))
  }, [s.channels, editing, channelId])

  const ctx = errorContext(s)
  const inlineMax = s.config?.inlineTextThreshold || DEFAULT_INLINE
  const allowed = editing ? canWrite : temporary ? canMakeTemp : canMake
  const missing = editing && !existing
  const isRoot = editing && existing?.parent === null

  const save = () =>
    run(async () => {
      const n = name.trim()
      if (!n) {
        setNameError('A channel needs a name.')
        return
      }
      setNameError(undefined)
      const fields = { name: n, position: Number.parseInt(position, 10) || 0, maxUsers: Math.max(0, Number.parseInt(maxUsers, 10) || 0) }
      if (!editing) {
        if ((await createChannel(engine, ctx, parentId, { ...fields, description: shownDesc, temporary }, inlineMax)) !== null) onClose()
        return
      }
      // Send the description only when it was loaded and edited.
      const descChanged = descLoaded && description !== null && description.trim() !== loadedDesc.text.trim()
      const ok = await updateChannel(
        engine,
        ctx,
        existing!,
        { ...fields, ...(descChanged ? { description: description! } : {}), ...(!isRoot ? { parent: newParent } : {}) },
        inlineMax,
      )
      if (ok) onClose()
    })

  const remove = () =>
    run(async () => {
      const r = await engine.send({ type: 'channelRemove', channel: channelId! })
      if (toastResult(r, 'Deleting the channel', { ctx, success: `Deleted #${existing?.name ?? channelId}.` })) onClose()
    })

  const title = editing ? `Edit #${existing?.name ?? channelId}` : 'Create channel'
  const disabled = busy || allowed === false || missing

  return (
    <Modal
      title={title}
      description={editing ? channelPath(s.channels, channelId!) : `Inside ${channelPath(s.channels, parentId)}`}
      onClose={onClose}
      footer={
        <>
          {editing && !isRoot && (
            <button
              type="button"
              className={`v-btn dlg-btn ${confirmDelete ? 'is-danger' : 'is-danger-quiet'} dlg-footer-start`}
              disabled={disabled}
              onClick={() => (confirmDelete ? void remove() : setConfirmDelete(true))}
            >
              {confirmDelete ? 'Really delete?' : 'Delete channel'}
            </button>
          )}
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="channel-edit-form" className="v-btn dlg-btn is-primary" disabled={disabled}>
            {editing ? 'Save' : 'Create'}
          </button>
        </>
      }
    >
      {missing && <Notice tone="warn">This channel no longer exists.</Notice>}
      {allowed === false && (
        <Notice tone="warn">
          {editing
            ? 'You do not have Write permission on this channel.'
            : temporary
              ? 'You may not create temporary channels here.'
              : 'You may not create channels here.'}
        </Notice>
      )}
      <form
        id="channel-edit-form"
        className="dlg-form"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <Field label="Name" error={nameError}>
          {(p) => (
            <input
              {...p}
              className="v-field dlg-input"
              value={name}
              maxLength={128}
              autoComplete="off"
              data-autofocus=""
              disabled={missing}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <MarkdownEditor
          label="Description"
          value={shownDesc}
          onChange={setDescription}
          disabled={!descLoaded || missing}
          placeholder={descLoaded ? 'What is this channel for?' : 'Loading…'}
        />
        <div className="dlg-grid-2">
          <Field label="Position" hint="Lower sorts first.">
            {(p) => <input {...p} className="v-field dlg-input" type="number" inputMode="numeric" step={1} value={position} onChange={(e) => setPosition(e.target.value)} />}
          </Field>
          <Field label="Max users" hint="0 = unlimited.">
            {(p) => <input {...p} className="v-field dlg-input" type="number" inputMode="numeric" min={0} step={1} value={maxUsers} onChange={(e) => setMaxUsers(e.target.value)} />}
          </Field>
        </div>
        {editing && !isRoot && (
          <Field label="Parent channel">
            {(p) => (
              <Select
                {...selectProps(p)}
                className="dlg-select"
                value={String(newParent)}
                options={parents.map(({ channel, depth }) => ({ value: String(channel.id), label: indent(depth) + (channel.name || 'Root') }))}
                onChange={(v) => setNewParent(Number(v))}
              />
            )}
          </Field>
        )}
        {!editing && (
          <Switch
            label="Temporary"
            hint="Removed automatically when the last person leaves. You are moved into it."
            checked={temporary}
            onChange={setTemporary}
            disabled={canMakeTemp === false}
          />
        )}
      </form>
    </Modal>
  )
}
