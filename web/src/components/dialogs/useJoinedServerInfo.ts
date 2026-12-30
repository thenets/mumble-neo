import { useEffect, useState } from 'react'
import { fetchInfo, type ServerInfo } from '../../net/info'
import { statsStore } from '../../state/stats'
import { useStore } from '../../state/store'

/**
 * Fetch metadata for the connected server, including after a reconnect.
 * Nothing is fetched without a live session (stats not reporting connected),
 * e.g. while reconnecting or in a lab page with no server behind it.
 */
export function useJoinedServerInfo(address: string): ServerInfo | null {
  const connected = useStore(statsStore, (stats) => stats?.connected)
  const [snapshot, setSnapshot] = useState<{ address: string; connected: boolean | undefined; info: ServerInfo } | null>(null)
  useEffect(() => {
    if (connected !== true) {
      setSnapshot(null)
      return
    }
    const controller = new AbortController()
    void fetchInfo(address, { signal: controller.signal }).then((info) => {
      if (!controller.signal.aborted) setSnapshot({ address, connected, info })
    }, () => undefined)
    return () => controller.abort()
  }, [address, connected])
  return snapshot?.address === address && snapshot.connected === connected ? snapshot.info : null
}
