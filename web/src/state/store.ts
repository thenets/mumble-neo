// Wave 2 (agent 10: UI core) owns this file.
//
// A minimal external store: the app's state lives outside React, and
// components read slices of it through useStore(selector), which is
// useSyncExternalStore plus a memoised selector. A component re-renders only
// when its selected value changes (Object.is, or the equality passed in), so
// a roster delta does not re-render the chat and a stats tick does not
// re-render the channel tree.

import { useRef, useSyncExternalStore } from 'react'

export interface Store<S> {
  get(): S
  set(next: S | ((prev: S) => S)): void
  subscribe(listener: () => void): () => void
}

export function createStore<S>(initial: S): Store<S> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set(next) {
      const value = typeof next === 'function' ? (next as (prev: S) => S)(state) : next
      if (Object.is(value, state)) return
      state = value
      for (const l of [...listeners]) l()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/**
 * Read a slice of a store. The selector may be an inline closure: its result
 * is cached per (state, selector) and, when `equal` says the new result is the
 * same as the last one, the last one is returned so React sees no change.
 */
export function useStore<S, T>(store: Store<S>, selector: (s: S) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const cache = useRef<{ state: S; selector: (s: S) => T; value: T } | null>(null)
  const getSnapshot = (): T => {
    const state = store.get()
    const c = cache.current
    if (c && c.state === state && c.selector === selector) return c.value
    const value = selector(state)
    if (c && equal(c.value, value)) {
      cache.current = { state, selector, value: c.value }
      return c.value
    }
    cache.current = { state, selector, value }
    return value
  }
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}

/** Element-wise Object.is equality for arrays. */
export function shallowArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

/** Key-wise Object.is equality for plain objects. */
export function shallowObject<T extends object>(a: T, b: T): boolean {
  if (a === b) return true
  const ka = Object.keys(a) as (keyof T)[]
  if (ka.length !== Object.keys(b).length) return false
  return ka.every((k) => Object.is(a[k], b[k]))
}
