// Minimal typed event emitter (no DOM EventTarget, so it runs anywhere).

export class Emitter<Events extends object> {
  private readonly subs = new Map<keyof Events, Set<(e: never) => void>>()

  on<K extends keyof Events>(k: K, f: (e: Events[K]) => void): () => void {
    let set = this.subs.get(k)
    if (!set) {
      set = new Set()
      this.subs.set(k, set)
    }
    set.add(f as (e: never) => void)
    return () => {
      set.delete(f as (e: never) => void)
    }
  }

  emit<K extends keyof Events>(k: K, e: Events[K]): void {
    const set = this.subs.get(k)
    if (!set) return
    for (const f of [...set]) {
      try {
        ;(f as (e: Events[K]) => void)(e)
      } catch (err) {
        // A listener bug must not break the state machine.
        console.error(`net: '${String(k)}' listener threw`, err)
      }
    }
  }

  /** Whether anyone listens to k. */
  has<K extends keyof Events>(k: K): boolean {
    return (this.subs.get(k)?.size ?? 0) > 0
  }

  clear(): void {
    this.subs.clear()
  }
}
