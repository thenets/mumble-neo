import type { WireChannel } from '../net/protocol'
import { channelTree, type ChannelNode } from '../state/store'

export interface ServerRailProps {
  serverName: string
  channels: WireChannel[]
  current: number
  expanded: Set<number>
  onSelect: (id: number) => void
  onToggle: (id: number) => void
  /**
   * Called after a channel is picked. Off-canvas this dismisses the drawer
   * rather than leaving it covering the conversation it just switched to.
   */
  onNavigate?: () => void
}

/**
 * The channel rail.
 *
 * Deliberately one server with one list rather than the full Discord
 * sidebar-plus-guilds arrangement: Mumble's tree is small and nested, and
 * nesting it inside a separate guild column would waste the horizontal space the
 * actual hierarchy needs.
 */
export function ServerRail({
  serverName,
  channels,
  current,
  expanded,
  onSelect,
  onToggle,
  onNavigate,
}: ServerRailProps) {
  const tree = channelTree(channels)
  const orphans = channels.filter((c) => c.parent !== 0 && !channels.some((p) => p.id === c.parent))

  const select = (id: number) => {
    onSelect(id)
    onNavigate?.()
  }

  return (
    <nav className="rail" aria-label="Channels">
      <div className="rail-header">
        <span className="rail-title" title={serverName}>
          {serverName}
        </span>
      </div>
      <div className="rail-scroll">
        {tree.length === 0 && orphans.length === 0 ? (
          <div className="channel-group-label">No channels</div>
        ) : null}
        {tree.map((node) => (
          <ChannelBranch
            key={node.channel.id}
            node={node}
            current={current}
            expanded={expanded}
            onSelect={select}
            onToggle={onToggle}
          />
        ))}
        {orphans.length > 0 ? (
          <>
            <div className="channel-group-label">Unlinked</div>
            {orphans.map((ch) => (
              <ChannelButton
                key={ch.id}
                channel={ch}
                current={current}
                onSelect={select}
              />
            ))}
          </>
        ) : null}
      </div>
    </nav>
  )
}

function ChannelBranch(props: {
  node: ChannelNode
  current: number
  expanded: Set<number>
  onSelect: (id: number) => void
  onToggle: (id: number) => void
}) {
  const { node, current, expanded, onSelect, onToggle } = props
  const hasChildren = node.children.length > 0
  // A channel is shown as open when it holds the viewer; otherwise we respect
  // whatever they last expanded, so the rail is not reshuffling itself.
  const open = hasChildren && (node.channel.id === current || expanded.has(node.channel.id))

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <div className="channel-spacer" style={{ width: hasChildren ? 14 : 0, flex: 'none' }} />
        <ChannelButton
          channel={node.channel}
          current={current}
          onSelect={onSelect}
        />
        {hasChildren ? (
          <button
            className="channel-toggle"
            onClick={() => onToggle(node.channel.id)}
            aria-expanded={open}
            aria-label={open ? `Collapse ${node.channel.name}` : `Expand ${node.channel.name}`}
          >
            {open ? '▾' : '▸'}
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="channel-children">
          {node.children.map((child) => (
            <ChannelBranch
              key={child.channel.id}
              node={child}
              current={current}
                expanded={expanded}
              onSelect={onSelect}
              onToggle={onToggle}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function ChannelButton({
  channel,
  current,
  onSelect,
}: {
  channel: WireChannel
  current: number
  onSelect: (id: number) => void
}) {
  const isCurrent = channel.id === current
  return (
    <button
      className={`channel${isCurrent ? ' is-current' : ''}`}
      onClick={() => onSelect(channel.id)}
      aria-current={isCurrent ? 'page' : undefined}
      title={channel.description || channel.name}
    >
      <span className="channel-hash">#</span>
      <span className="channel-name">{channel.name || 'Unnamed'}</span>
      {channel.users > 0 ? <span className="channel-count">{channel.users}</span> : null}
    </button>
  )
}
