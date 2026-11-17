// The channel rail: the server's channel tree with its users nested under
// the channel they are in, and listeners (ear icon) under the channels they
// listen to. Click a channel to join it; drag a user onto a channel to move
// them, or a channel onto another to reparent it; right-click (long-press on
// touch, Shift+F10 / the menu key on a keyboard) for everything else.
//
// Each row reads its own slice of the stores, so a talking edge re-renders
// one avatar and a user delta re-renders the tree once, not per row.

import { memo, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { Perm, type ChannelId, type SessionId, type User } from '../contracts/domain'
import { appStore, can, selfUser, useApp, useTree } from '../state/app'
import { showContextMenu } from '../state/contextMenu'
import { run, useEngine } from '../state/engine'
import { useTalking } from '../state/talking'
import { canReparent, type TreeNode } from '../state/tree'
import { useStats } from '../state/stats'
import { selectUser, setUi, toggleCollapsed, useUi } from '../state/ui'
import { Avatar } from './Avatar'
import { ClassicBadge } from './Classic'
import { Expander, Glyph } from './convIcons'
import { Icon } from './icons'
import { channelMenu, joinChannel, userMenu } from './menus'
import { ShareBadge } from './ShareBadge'
import { CameraBadge } from './Camera'
import { useLongPress } from './useLongPress'
import { pathLabel, tileStatus } from './UserTile'

/** What is being dragged (dataTransfer cannot be read during dragover). */
let dragging: { kind: 'user'; session: SessionId } | { kind: 'channel'; id: ChannelId } | null = null

interface Props {
  /** Called after a channel is joined: off-canvas, it closes the drawer. */
  onNavigate?: () => void
}

export function ChannelTree({ onNavigate }: Props) {
  const tree = useTree()

  return (
    <nav className="conv-rail rail" aria-label="Channels">
      <h2 className="conv-pane__title">Channels</h2>
      <div className="conv-rail__scroll" role="tree" aria-label="Channel tree">
        {tree.root ? <ChannelBranch node={tree.root} onNavigate={onNavigate} /> : <div className="conv-rail__empty">No channels</div>}
        {tree.orphans.length > 0 ? (
          <>
            <h3 className="v-group-head conv-rail__group">Unlinked</h3>
            {tree.orphans.map((n) => (
              <ChannelBranch key={n.channel.id} node={n} onNavigate={onNavigate} />
            ))}
          </>
        ) : null}
      </div>
      <ConnectionCard />
    </nav>
  )
}

/** The foot of the channel pane: how this browser is connected. Clicking it toggles the diagnostics bar. */
function ConnectionCard() {
  const status = useApp((s) => s.status)
  const stats = useStats()
  const diagnosticsOpen = useUi((s) => s.diagnosticsOpen)
  const st = tileStatus(status, stats, false)
  let text = st.label.charAt(0).toUpperCase() + st.label.slice(1)
  if (status.phase === 'connected' && stats) {
    const rtt = stats.rttMs !== undefined ? ` · ${Math.round(stats.rttMs)} ms` : ''
    text = `Connected · ${pathLabel(stats.transport)}${stats.fallbackStream ? ' (stream fallback)' : ''}${rtt}`
  }
  return (
    <button
      className="conv-conn"
      type="button"
      data-diagnostics-toggle
      aria-expanded={diagnosticsOpen}
      aria-controls="conv-diagnostics"
      title={`${st.detail ? `${st.detail}. ` : ''}${diagnosticsOpen ? 'Hide' : 'Show'} diagnostics`}
      onClick={() => setUi({ diagnosticsOpen: !diagnosticsOpen })}
    >
      <span className={`v-orb ${st.tone === 'ok' ? 'v-orb--on' : st.tone === 'warn' ? 'v-orb--away' : 'v-orb--busy'}`} aria-hidden="true" />
      <span className="conv-conn__text">{text}</span>
    </button>
  )
}

function menuKey(e: KeyboardEvent): boolean {
  return e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')
}

function keyAnchor(e: KeyboardEvent) {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  return { clientX: r.left + 24, clientY: r.bottom, preventDefault: () => e.preventDefault() }
}

const ChannelBranch = memo(function ChannelBranch({ node, onNavigate }: { node: TreeNode; onNavigate?: (() => void) | undefined }) {
  const engine = useEngine()
  const id = node.channel.id
  const ch = node.channel
  const here = useApp((s) => selfUser(s)?.channel === id)
  const listening = useApp((s) => selfUser(s)?.listening.includes(id) ?? false)
  const collapsed = useUi((s) => s.collapsed.has(id))
  const serverName = useApp((s) => s.config?.serverName || 'Mumble Neo')
  const [dropping, setDropping] = useState(false)
  const expandable = node.children.length > 0 || node.users.length > 0 || node.listeners.length > 0
  const open = !collapsed || !expandable

  const menu = (p: { clientX: number; clientY: number; preventDefault?: () => void }) => showContextMenu(p, () => channelMenu(engine, id))
  const longPress = useLongPress(menu)

  const join = () => {
    joinChannel(engine, id)
    onNavigate?.()
  }

  const accepts = (): boolean => {
    const s = appStore.get()
    if (!dragging) return false
    if (dragging.kind === 'user') {
      const u = s.users.get(dragging.session)
      return Boolean(u && u.channel !== id)
    }
    return canReparent(s.channels, dragging.id, id)
  }

  const onDragOver = (e: DragEvent) => {
    if (!accepts()) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (!dropping) setDropping(true)
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDropping(false)
    const d = dragging
    dragging = null
    const s = appStore.get()
    if (d?.kind === 'user') {
      const u = s.users.get(d.session)
      if (!u || u.channel === id) return
      void run(engine, { type: 'userState', ...(d.session === s.session ? {} : { session: d.session }), channel: id })
    } else if (d?.kind === 'channel' && canReparent(s.channels, d.id, id)) {
      void run(engine, { type: 'channelUpdate', channel: d.id, parent: id })
    }
  }

  const draggable = ch.parent !== null && can(appStore.get(), id, Perm.Write)
  const isRoot = ch.parent === null
  // The root row is the server: its name, as the window's breadcrumb starts.
  const label = isRoot ? serverName : ch.name || 'Unnamed'

  return (
    <div className="tree-node" role="treeitem" aria-expanded={expandable ? open : undefined} aria-selected={here} data-channel-id={id}>
      <div
        className={`channel-row v-row conv-row${here ? ' is-selected' : ''}${dropping ? ' is-drop-target' : ''}`}
        style={{ paddingLeft: 4 + node.depth * 16 }}
        draggable={draggable}
        onDragStart={(e) => {
          dragging = { kind: 'channel', id }
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', ch.name)
        }}
        onDragEnd={() => {
          dragging = null
        }}
        onDragOver={onDragOver}
        onDragLeave={() => setDropping(false)}
        onDrop={onDrop}
        onContextMenu={(e: MouseEvent) => menu(e)}
        {...longPress}
      >
        {expandable ? (
          <button
            className="conv-row__toggle"
            type="button"
            onClick={() => toggleCollapsed(id)}
            aria-label={open ? `Collapse ${label}` : `Expand ${label}`}
            aria-expanded={open}
          >
            <Expander open={open} />
          </button>
        ) : (
          <span className="conv-row__toggle" aria-hidden="true" />
        )}
        <button
          className={`channel conv-row__main${here ? ' is-current' : ''}${ch.canEnter ? '' : ' is-locked'}`}
          type="button"
          onClick={join}
          onKeyDown={(e) => {
            if (menuKey(e)) menu(keyAnchor(e))
          }}
          aria-current={here ? 'location' : undefined}
          title={ch.description ? `${ch.name}: ${ch.description}` : ch.name}
        >
          <Glyph name={isRoot ? 'server' : 'channel'} className={isRoot ? 'conv-row__server' : 'conv-row__speaker'} />
          <span className={`channel-name conv-row__name${isRoot ? ' rail-title' : ''}`}>{label}</span>
          {ch.temporary ? (
            <span className="conv-tag" title="Temporary channel">
              temp
            </span>
          ) : null}
          <span className="conv-row__icons">
            {ch.links.length > 0 ? (
              <span className="conv-row__icon" title={`Linked to ${ch.links.length} channel${ch.links.length === 1 ? '' : 's'}`}>
                <Icon name="link" size={13} />
              </span>
            ) : null}
            {listening ? (
              <span className="conv-row__icon is-listening" title="You are listening to this channel">
                <Icon name="ear" size={13} />
              </span>
            ) : null}
            {!ch.canEnter || ch.enterRestricted ? (
              <span className="conv-row__icon" title={ch.canEnter ? 'Entry is restricted' : 'You cannot enter this channel'}>
                <Icon name="lock" size={13} />
              </span>
            ) : null}
          </span>
          {node.users.length > 0 ? (
            <span className="conv-row__count">
              {node.users.length}
              {ch.maxUsers ? `/${ch.maxUsers}` : ''}
            </span>
          ) : null}
        </button>
      </div>
      {open && expandable ? (
        <div className="conv-rail__children" role="group">
          {node.users.map((u) => (
            <TreeUser key={u.session} user={u} depth={node.depth + 1} />
          ))}
          {node.listeners.map((u) => (
            <TreeListener key={`l${u.session}`} user={u} depth={node.depth + 1} channel={id} />
          ))}
          {node.children.map((c) => (
            <ChannelBranch key={c.channel.id} node={c} onNavigate={onNavigate} />
          ))}
        </div>
      ) : null}
    </div>
  )
})

/**
 * Status icons for a user; muted and deafened in red (the mock's muted mic).
 * Self-mute and self-deafen are independent, so both can show at once.
 */
export function UserStateIcons({ user }: { user: User }) {
  return (
    <span className="conv-state">
      {user.prioritySpeaker ? (
        <span className="conv-state__icon" title="Priority speaker">
          <Icon name="star" size={13} />
        </span>
      ) : null}
      {user.recording ? (
        <span className="conv-state__icon" title="Recording this conversation">
          <Icon name="rec" size={13} />
        </span>
      ) : null}
      {user.comment || user.commentHash ? (
        <span className="conv-state__icon" title="Has a comment">
          <Icon name="whisper" size={13} />
        </span>
      ) : null}
      {user.mute || user.suppress ? (
        <span className="conv-state__icon is-silenced" title={user.mute ? 'Muted by the server' : 'Suppressed: cannot speak in this channel'}>
          <Glyph name="mic-off" size={14} />
        </span>
      ) : user.selfMute ? (
        <span className="conv-state__icon is-silenced" title="Muted">
          <Glyph name="mic-off" size={14} />
        </span>
      ) : null}
      {user.deaf ? (
        <span className="conv-state__icon is-silenced" title="Deafened by the server">
          <Glyph name="headphones-off" size={14} />
        </span>
      ) : user.selfDeaf ? (
        <span className="conv-state__icon is-silenced" title="Deafened">
          <Glyph name="headphones-off" size={14} />
        </span>
      ) : null}
    </span>
  )
}

const TreeUser = memo(function TreeUser({ user, depth }: { user: User; depth: number }) {
  const engine = useEngine()
  const own = useApp((s) => s.session === user.session)
  const canMove = useApp((s) => own || can(s, user.channel, Perm.Move))
  const speaking = useTalking(user.session) !== null
  const selected = useUi((s) => s.selectedUser === user.session)
  const menu = (p: { clientX: number; clientY: number; preventDefault?: () => void }) =>
    showContextMenu(p, () => userMenu(engine, user.session, { x: p.clientX, y: p.clientY }))
  const longPress = useLongPress(menu)

  return (
    <div
      className={`tree-user v-row conv-row conv-tree-user${own ? ' is-self' : ''}${speaking ? ' is-speaking' : ''}`}
      data-session={user.session}
      style={{ paddingLeft: 4 + depth * 16 + 12 }}
      tabIndex={0}
      role="treeitem"
      aria-selected={selected}
      onClick={() => selectUser(user.session)}
      aria-label={`${user.name}${own ? ' (you)' : ''}${user.screenShare ? ', sharing their screen' : ''}${user.bridged ? ', classic Mumble client (not end-to-end encrypted)' : ''}`}
      draggable={canMove}
      onDragStart={(e) => {
        dragging = { kind: 'user', session: user.session }
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', user.name)
      }}
      onDragEnd={() => {
        dragging = null
      }}
      onContextMenu={(e) => menu(e)}
      onKeyDown={(e) => {
        if (menuKey(e)) menu(keyAnchor(e))
        else if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault()
          selectUser(user.session)
        }
      }}
      title={user.comment || user.name}
      {...longPress}
    >
      <Avatar name={user.name} session={user.session} avatarHash={user.avatarHash} speaking={speaking} size="small" />
      <span className="conv-row__name">{user.name}</span>
      {user.userId === undefined ? null : <span className="v-sr-only">registered</span>}
      <ShareBadge user={user} own={own} />
      <CameraBadge user={user} own={own} />
      <ClassicBadge user={user} />
      <UserStateIcons user={user} />
    </div>
  )
})

function TreeListener({ user, depth, channel }: { user: User; depth: number; channel: ChannelId }) {
  const engine = useEngine()
  const own = useApp((s) => s.session === user.session)
  return (
    <div
      className="tree-user conv-row conv-tree-user is-listener"
      data-listener={user.session}
      style={{ paddingLeft: 4 + depth * 16 + 12 }}
      title={`${user.name} is listening`}
      onContextMenu={(e) => {
        if (!own) return
        showContextMenu(e, [{ label: 'Stop listening', onSelect: () => void run(engine, { type: 'userState', listeningRemove: [channel] }) }])
      }}
    >
      <span className="conv-tree-user__ear">
        <Icon name="ear" size={14} />
      </span>
      <span className="conv-row__name">{user.name}</span>
      <ClassicBadge user={user} />
    </div>
  )
}
