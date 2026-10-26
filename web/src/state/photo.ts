// The photo viewer (components/photo/PhotoViewer.tsx, rendered once by
// App.tsx): which picture of the conversation it shows, and the chat image
// that opened it, which gets the focus back on close. Keys are
// components/photo/photoModel.ts photoKey() ("<line id>:<index>").

import { createStore, useStore } from './store'

export interface PhotoViewerState {
  /** The picture shown. */
  key: string
  /** The chat image that opened the viewer. */
  opener: string
}

export const photoStore = createStore<PhotoViewerState | null>(null)

export function openPhoto(key: string): void {
  photoStore.set({ key, opener: key })
}

export function showPhoto(key: string): void {
  photoStore.set((s) => (s ? { ...s, key } : s))
}

export function closePhoto(): void {
  photoStore.set(null)
}

export function usePhoto(): PhotoViewerState | null {
  return useStore(photoStore, (s) => s)
}
