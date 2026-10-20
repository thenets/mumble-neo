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
import { openDialog } from '../state/dialogs'
import { run, useEngine } from '../state/engine'
import { useTalking } from '../state/talking'
import { canReparent, type TreeNode } from '../state/tree'
import { toggleCollapsed, useUi } from '../state/ui'
import { Avatar } from './Avatar'
import { Icon } from './icons'
import { channelMenu, joinChannel, userMenu } from './menus'
import { ShareBadge } from './ShareBadge'
import { useLongPress } from './useLongPress'

/** What is being dragged (dataTransfer cannot be read during dragover). */
let dragging: { kind: 'user'; session: SessionId } | { kind: 'channel'; id: ChannelId } | null = null

interface Props {
  /** Called after a channel is joined: off-canvas, it closes the drawer. */
  onNavigate?: () => void
}

export function ChannelTree({ onNavigate }: Props) {
  const serverName = useApp((s) => s.config?.serverName || 'Mumble Neo')
  const tree = useTree()

  return (
    <nav className="rail" aria-label="Channels">
      <div className="rail-header">
        <span className="rail-title" title={serverName}>
          {serverName}
        </span>
        <button className="rail-action" type="button" aria-label="Server info" title="Server info" onClick={() => openDialog({ kind: 'serverInfo' })}>
          <Icon name="info" />
        </button>
      </div>
      <div className="rail-scroll" role="tree" aria-label="Channel tree">
        {tree.root ? <ChannelBranch node={tree.root} onNavigate={onNavigate} /> : <div className="channel-group-label">No channels</div>}
        {tree.orphans.length > 0 ? (
          <>
            <div className="channel-group-label">Unlinked</div>
            {tree.orphans.map((n) => (
              <ChannelBranch key={n.channel.id} node={n} onNavigate={onNavigate} />
            ))}
          </>
        ) : null}
      </div>
    </nav>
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

  return (
    <div className="tree-node" role="treeitem" aria-expanded={expandable ? open : undefined} aria-selected={here} data-channel-id={id}>
      <div
        className={`channel-row${dropping ? ' is-drop-target' : ''}`}
        style={{ paddingLeft: node.depth * 14 }}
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
            className="channel-toggle"
            type="button"
            onClick={() => toggleCollapsed(id)}
            aria-label={open ? `Collapse ${ch.name}` : `Expand ${ch.name}`}
            aria-expanded={open}
          >
            <span className={`chevron${open ? ' is-open' : ''}`}>
              <Icon name="chevron" size={12} />
            </span>
          </button>
        ) : (
          <span className="channel-toggle is-empty" aria-hidden="true" />
        )}
        <button
          className={`channel${here ? ' is-current' : ''}${ch.canEnter ? '' : ' is-locked'}`}
          type="button"
          onClick={join}
          onKeyDown={(e) => {
            if (menuKey(e)) menu(keyAnchor(e))
          }}
          aria-current={here ? 'location' : undefined}
          title={ch.description ? `${ch.name}: ${ch.description}` : ch.name}
        >
          <span className="channel-hash">#</span>
          <span className="channel-name">{ch.name || (ch.parent === null ? 'Root' : 'Unnamed')}</span>
          {ch.temporary ? <span className="channel-tag" title="Temporary channel">temp</span> : null}
          <span className="channel-icons">
            {ch.links.length > 0 ? (
              <span className="channel-icon" title={`Linked to ${ch.links.length} channel${ch.links.length === 1 ? '' : 's'}`}>
                <Icon name="link" size={13} />
              </span>
            ) : null}
            {listening ? (
              <span className="channel-icon is-listening" title="You are listening to this channel">
                <Icon name="ear" size={13} />
              </span>
            ) : null}
            {!ch.canEnter || ch.enterRestricted ? (
              <span className="channel-icon" title={ch.canEnter ? 'Entry is restricted' : 'You cannot enter this channel'}>
                <Icon name="lock" size={13} />
              </span>
            ) : null}
          </span>
          {node.users.length > 0 ? (
            <span className="channel-count">
              {node.users.length}
              {ch.maxUsers ? `/${ch.maxUsers}` : ''}
            </span>
          ) : null}
        </button>
      </div>
      {open && expandable ? (
        <div className="channel-children" role="group">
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

/** Status icons for a user; red only for your own silenced state. */
export function UserStateIcons({ user, own }: { user: User; own: boolean }) {
  return (
    <span className="user-icons">
      {user.prioritySpeaker ? (
        <span className="user-icon is-priority" title="Priority speaker">
          <Icon name="star" size={13} />
        </span>
      ) : null}
      {user.recording ? (
        <span className="user-icon is-recording" title="Recording this conversation">
          <Icon name="rec" size={13} />
        </span>
      ) : null}
      {user.comment || user.commentHash ? (
        <span className="user-icon" title="Has a comment">
          <Icon name="whisper" size={13} />
        </span>
      ) : null}
      {user.mute || user.suppress ? (
        <span className="user-icon" title={user.mute ? 'Muted by the server' : 'Suppressed: cannot speak in this channel'}>
          <Icon name="mic-off" size={13} />
        </span>
      ) : user.selfMute && !user.selfDeaf ? (
        <span className={`user-icon${own ? ' is-own' : ''}`} title="Muted">
          <Icon name="mic-off" size={13} />
        </span>
      ) : null}
      {user.deaf ? (
        <span className="user-icon" title="Deafened by the server">
          <Icon name="headphones-off" size={13} />
        </span>
      ) : user.selfDeaf ? (
        <span className={`user-icon${own ? ' is-own' : ''}`} title="Deafened">
          <Icon name="headphones-off" size={13} />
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
  const menu = (p: { clientX: number; clientY: number; preventDefault?: () => void }) =>
    showContextMenu(p, () => userMenu(engine, user.session, { x: p.clientX, y: p.clientY }))
  const longPress = useLongPress(menu)

  return (
    <div
      className={`tree-user${own ? ' is-self' : ''}${speaking ? ' is-speaking' : ''}`}
      data-session={user.session}
      style={{ paddingLeft: depth * 14 + 18 }}
      tabIndex={0}
      role="treeitem"
      aria-label={`${user.name}${own ? ' (you)' : ''}${user.screenShare ? ', sharing their screen' : ''}`}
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
      }}
      title={user.comment || user.name}
      {...longPress}
    >
      <Avatar name={user.name} session={user.session} avatarHash={user.avatarHash} speaking={speaking} size="small" />
      <span className="tree-user-name">{user.name}</span>
      {user.userId === undefined ? null : <span className="sr-only">registered</span>}
      <ShareBadge user={user} own={own} />
      <UserStateIcons user={user} own={own} />
    </div>
  )
})

function TreeListener({ user, depth, channel }: { user: User; depth: number; channel: ChannelId }) {
  const engine = useEngine()
  const own = useApp((s) => s.session === user.session)
  return (
    <div
      className="tree-user is-listener"
      data-listener={user.session}
      style={{ paddingLeft: depth * 14 + 18 }}
      title={`${user.name} is listening`}
      onContextMenu={(e) => {
        if (!own) return
        showContextMenu(e, [{ label: 'Stop listening', onSelect: () => void run(engine, { type: 'userState', listeningRemove: [channel] }) }])
      }}
    >
      <span className="listener-ear">
        <Icon name="ear" size={14} />
      </span>
      <span className="tree-user-name">{user.name}</span>
    </div>
  )
}
