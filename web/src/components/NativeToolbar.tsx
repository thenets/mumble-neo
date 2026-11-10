// The command bar in the desktop app's native toolbar (desktop/nativeChrome.ts):
// renders nothing in the page. It builds the model from the same hooks the web
// bar uses (CommandBar.tsx), publishes it whenever it changes, and runs the
// original onSelect when native sends a pick back. Unmounted (back to the
// join form), it removes the toolbar. While mounted, html[data-native-chrome]
// makes the page transparent where the window's sidebar material should show
// (nativeChrome.css: the two sidebars; the chat, the dock and dialogs stay opaque).

import { useEffect, useRef, useSyncExternalStore } from 'react'
import { ROOT_CHANNEL } from '../contracts/domain'
import { nativeChrome, onNativeChrome, type NativeToolbarModel, type NeoNativeChrome } from '../desktop/nativeChrome'
import { selfUser, useApp } from '../state/app'
import { openDialog } from '../state/dialogs'
import { useEngine } from '../state/engine'
import { setUi } from '../state/ui'
import { useTheme } from '../settings/theme'
import '../desktop/nativeChrome.css'
import { useServerMenu, useServerStatusButton, useWhisperMenu, whisperLabel } from './CommandBar'
import { ensurePermissions } from './menus'
import { actionKey, buildToolbar, type RailControl } from './nativeToolbarModel'

/** The native chrome, or null; re-renders when it arrives after the first render. */
export function useNativeChrome(): NeoNativeChrome | null {
  return useSyncExternalStore(onNativeChrome, nativeChrome, () => null)
}

/** The conversation window's title: the channel you are in, or the server at its root. */
export function useConversationTitle(): string {
  const channelName = useApp((s) => {
    const id = selfUser(s)?.channel
    const ch = id === undefined ? undefined : s.channels.get(id)
    return ch && ch.parent !== null ? ch.name : ''
  })
  const serverName = useApp((s) => s.config?.serverName || 'Mumble Neo')
  return channelName || serverName
}

/** How many past revisions' handlers to keep, for a pick made just before a re-publish. */
const KEEP_REVS = 8

export function NativeToolbar({ chrome, rail }: { chrome: NeoNativeChrome; rail: RailControl | null }) {
  const engine = useEngine()
  const server = useServerMenu()
  const { items: whisper, latched } = useWhisperMenu()
  const showStatus = useServerStatusButton()
  const title = useConversationTitle()
  const appearance = useTheme()

  const { model, handlers } = buildToolbar({
    title,
    appearance,
    server,
    whisper,
    whisperLabel: whisperLabel(latched),
    whisperLatched: latched !== undefined,
    showStatus,
    rail,
    openSettings: () => setUi({ view: 'settings' }),
    openStatus: () => openDialog({ kind: 'serverStatus' }),
  })

  const published = useRef<{ json: string; rev: number }>({ json: '', rev: 0 })
  const byRev = useRef(new Map<number, Map<string, () => void>>())
  const json = JSON.stringify(model)
  // The handlers close over this render's state: keep the latest under the current revision.
  const rev = json === published.current.json ? published.current.rev : published.current.rev + 1
  byRev.current.set(rev, handlers)

  useEffect(() => {
    if (published.current.json === json && published.current.rev === rev) return
    published.current = { json, rev }
    for (const r of byRev.current.keys()) if (r <= rev - KEEP_REVS) byRev.current.delete(r)
    chrome.setToolbar({ rev, ...(JSON.parse(json) as Omit<NativeToolbarModel, 'rev'>) })
  }, [chrome, json, rev])

  useEffect(
    () =>
      chrome.onAction((a) => {
        if (a.type === 'open') {
          // As the web Server button does on click.
          if (a.item === 'server') ensurePermissions(engine, ROOT_CHANNEL)
          return
        }
        const run = byRev.current.get(a.rev)?.get(actionKey(a.item, a.entry))
        run?.()
      }),
    [chrome, engine],
  )

  // Gone (the join form, or the page leaving): no toolbar.
  useEffect(
    () => () => {
      published.current = { json: '', rev: published.current.rev }
      chrome.setToolbar({ rev: published.current.rev, title: '', appearance, items: [] })
    },
    // Only on unmount (or a new chrome): the theme at that moment does not matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chrome],
  )

  useEffect(() => {
    const root = document.documentElement
    root.dataset.nativeChrome = 'macos'
    return () => {
      delete root.dataset.nativeChrome
    }
  }, [])

  return null
}
