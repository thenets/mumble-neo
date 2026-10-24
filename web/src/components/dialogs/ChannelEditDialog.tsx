// Create a channel (parent given) or edit one (channelId given): name,
// description (Markdown subset; long text goes up as a description blob),
// position, max users, temporary (create only), parent (edit), delete.

import { useEffect, useMemo, useState } from 'react'
import { Perm, ROOT_CHANNEL, type ChannelId } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toast, toastError, toastResult } from '../Toast'
import { useEngine } from './engineContext'
import { MarkdownEditor } from './MarkdownEditor'
import { errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Select } from '../../vista'
import { Field, Notice, Switch, channelPath, channelTree, indent, selectProps, useBusy, utf8Length } from './ui'

const DEFAULT_INLINE = 128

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
  const [description, setDescription] = useState(existing?.description ?? '')
  const [origDesc, setOrigDesc] = useState(existing?.description ?? '')
  const [descLoaded, setDescLoaded] = useState(!existing?.descriptionHash || existing.description !== undefined)
  const [position, setPosition] = useState(String(existing?.position ?? 0))
  const [maxUsers, setMaxUsers] = useState(String(existing?.maxUsers ?? 0))
  const [temporary, setTemporary] = useState(false)
  const [newParent, setNewParent] = useState<ChannelId>(parentId)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [nameError, setNameError] = useState<string>()
  const [busy, run] = useBusy()

  // Long descriptions live in a blob; fetch it once.
  useEffect(() => {
    if (descLoaded || !existing?.descriptionHash) return
    let live = true
    engine
      .fetchBlob(existing.descriptionHash)
      .then((b) => b.text())
      .then((t) => {
        if (live) {
          setDescription(t)
          setOrigDesc(t)
          setDescLoaded(true)
        }
      })
      .catch((e) => {
        if (live) setDescLoaded(true)
        toastError(e, 'Loading the description')
      })
    return () => {
      live = false
    }
  }, [engine, existing?.descriptionHash, descLoaded])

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
      const pos = Number.parseInt(position, 10) || 0
      const max = Math.max(0, Number.parseInt(maxUsers, 10) || 0)
      const desc = description.trim() ? description : ''
      const long = utf8Length(desc) > inlineMax
      let id: ChannelId
      if (!editing) {
        const r = await engine.send({
          type: 'channelCreate',
          parent: parentId,
          name: n,
          ...(desc && !long ? { description: desc } : {}),
          position: pos,
          temporary,
          maxUsers: max,
        })
        if (!toastResult(r, 'Creating the channel', { ctx })) return
        id = r.value.channel
      } else {
        id = channelId!
        const cur = existing!
        const patch: { name?: string; description?: string; position?: number; maxUsers?: number; parent?: ChannelId } = {}
        if (n !== cur.name) patch.name = n
        if (pos !== cur.position) patch.position = pos
        if (max !== cur.maxUsers) patch.maxUsers = max
        if (newParent !== cur.parent && !isRoot) patch.parent = newParent
        const descChanged = descLoaded && desc !== (origDesc.trim() ? origDesc : '')
        if (descChanged && !long) patch.description = desc
        if (Object.keys(patch).length) {
          const r = await engine.send({ type: 'channelUpdate', channel: id, ...patch })
          if (!toastResult(r, 'Saving the channel', { ctx })) return
        }
        if (!(descChanged && long)) {
          toast(`Saved #${n}.`, { kind: 'success' })
          onClose()
          return
        }
      }
      if (desc && long) {
        try {
          await engine.putBlob('description', new TextEncoder().encode(desc), 'text/markdown', id)
        } catch (e) {
          toastError(e, 'Uploading the description')
          if (editing) return
        }
      }
      toast(editing ? `Saved #${n}.` : `Created #${n}.`, { kind: 'success' })
      onClose()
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
          value={description}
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
