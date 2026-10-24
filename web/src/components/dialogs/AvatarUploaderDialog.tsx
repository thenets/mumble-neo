// Your avatar: pick an image, crop it square (drag / arrow keys to pan, zoom
// slider), downscale to 128 px WebP (PNG when the browser cannot encode
// WebP) on a canvas, and upload with putBlob('avatar'). Reset clears it.

import { useEffect, useMemo, useRef, useState } from 'react'
import { Modal } from '../Modal'
import { toast, toastError, toastResult } from '../Toast'
import { useEngine } from './engineContext'
import { errorContext } from './resultText'
import { useServerState } from './serverState'
import { Notice, useBusy } from './ui'

export const AVATAR_SIZE = 128
const VIEW = 240
const MAX_ZOOM = 4

export interface Crop {
  /** Zoom ≥ 1: 1 = the short side fills the square. */
  zoom: number
  /** Centre of the crop in image pixels. */
  cx: number
  cy: number
}

/** Clamp a crop so the square stays inside the image (pure; tested). */
export function clampCrop(c: Crop, w: number, h: number): Crop {
  const zoom = Math.min(MAX_ZOOM, Math.max(1, c.zoom))
  const side = Math.min(w, h) / zoom
  const half = side / 2
  return { zoom, cx: Math.min(w - half, Math.max(half, c.cx)), cy: Math.min(h - half, Math.max(half, c.cy)) }
}

/** The source square [sx, sy, side] for a crop. */
export function cropRect(c: Crop, w: number, h: number): { sx: number; sy: number; side: number } {
  const k = clampCrop(c, w, h)
  const side = Math.min(w, h) / k.zoom
  return { sx: k.cx - side / 2, sy: k.cy - side / 2, side }
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality))
}

/** Render the crop to size×size and encode (WebP, falling back to PNG). */
export async function encodeAvatar(img: CanvasImageSource, w: number, h: number, crop: Crop, size = AVATAR_SIZE): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const g = canvas.getContext('2d')
  if (!g) throw new Error('Canvas is unavailable.')
  g.imageSmoothingEnabled = true
  g.imageSmoothingQuality = 'high'
  const { sx, sy, side } = cropRect(crop, w, h)
  g.drawImage(img, sx, sy, side, side, 0, 0, size, size)
  const webp = await canvasBlob(canvas, 'image/webp', 0.86)
  if (webp && webp.type === 'image/webp') return webp
  const png = await canvasBlob(canvas, 'image/png')
  if (!png) throw new Error('Could not encode the image.')
  return png
}

export function AvatarUploaderDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const me = s.session !== null ? s.users.get(s.session) : undefined
  const [img, setImg] = useState<HTMLImageElement | null>(null)
  const [crop, setCrop] = useState<Crop>({ zoom: 1, cx: 0, cy: 0 })
  const [currentUrl, setCurrentUrl] = useState<string>()
  const [fileError, setFileError] = useState<string>()
  const [busy, run] = useBusy()
  const fileRef = useRef<HTMLInputElement>(null)
  const viewRef = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null)
  const maxBytes = s.config?.maxAvatarBytes || 0

  // The current avatar, for comparison.
  const hashKey = me?.avatarHash ? [...me.avatarHash].join('.') : ''
  useEffect(() => {
    if (!me?.avatarHash) return setCurrentUrl(undefined)
    let url: string | undefined
    let live = true
    engine
      .fetchBlob(me.avatarHash)
      .then((b) => {
        if (!live) return
        url = URL.createObjectURL(b)
        setCurrentUrl(url)
      })
      .catch(() => {})
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, hashKey])

  const pick = (f: File | undefined) => {
    setFileError(undefined)
    if (!f) return
    if (!f.type.startsWith('image/')) return setFileError('Choose an image file.')
    const url = URL.createObjectURL(f)
    const el = new Image()
    el.onload = () => {
      URL.revokeObjectURL(url)
      setImg(el)
      setCrop({ zoom: 1, cx: el.naturalWidth / 2, cy: el.naturalHeight / 2 })
    }
    el.onerror = () => {
      URL.revokeObjectURL(url)
      setFileError('That image could not be read.')
    }
    el.src = url
  }

  const w = img?.naturalWidth ?? 1
  const h = img?.naturalHeight ?? 1
  const k = useMemo(() => clampCrop(crop, w, h), [crop, w, h])

  // Draw the crop preview.
  useEffect(() => {
    const c = viewRef.current
    if (!c || !img) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    c.width = c.height = Math.round(VIEW * dpr)
    const g = c.getContext('2d')
    if (!g) return
    const { sx, sy, side } = cropRect(k, w, h)
    g.clearRect(0, 0, c.width, c.height)
    g.drawImage(img, sx, sy, side, side, 0, 0, c.width, c.height)
  }, [img, k, w, h])

  const pxPerView = Math.min(w, h) / k.zoom / VIEW
  const pan = (dx: number, dy: number) => setCrop(clampCrop({ ...k, cx: k.cx - dx * pxPerView, cy: k.cy - dy * pxPerView }, w, h))

  const upload = () =>
    run(async () => {
      if (!img) return
      try {
        const blob = await encodeAvatar(img, w, h, k)
        if (maxBytes && blob.size > maxBytes) {
          toast(`The image is ${Math.ceil(blob.size / 1024)} KiB; the server allows ${Math.floor(maxBytes / 1024)} KiB.`, { kind: 'error' })
          return
        }
        await engine.putBlob('avatar', new Uint8Array(await blob.arrayBuffer()), blob.type)
        toast('Avatar updated.', { kind: 'success' })
        onClose()
      } catch (e) {
        toastError(e, 'Uploading the avatar')
      }
    })

  const reset = () =>
    run(async () => {
      const r = await engine.send({ type: 'userState', resetAvatar: true })
      if (toastResult(r, 'Removing the avatar', { ctx: errorContext(s), success: 'Avatar removed.' })) onClose()
    })

  return (
    <Modal
      title="Your avatar"
      description={`Cropped to a square and scaled to ${AVATAR_SIZE} px.`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="v-btn dlg-btn is-danger-quiet dlg-footer-start" disabled={busy || !me?.avatarHash} onClick={() => void reset()}>
            Remove avatar
          </button>
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="v-btn dlg-btn is-primary" disabled={busy || !img || !me} onClick={() => void upload()}>
            Upload
          </button>
        </>
      }
    >
      {!me && <Notice tone="warn">Not connected.</Notice>}
      <div className="avatar-pick">
        <input ref={fileRef} type="file" accept="image/*" className="sr-only" id="avatar-file" onChange={(e) => pick(e.target.files?.[0])} tabIndex={-1} />
        <button type="button" className="v-btn dlg-btn" data-autofocus="" onClick={() => fileRef.current?.click()}>
          {img ? 'Choose another image…' : 'Choose an image…'}
        </button>
        {currentUrl && (
          <span className="avatar-current">
            <img src={currentUrl} alt="Your current avatar" width={40} height={40} />
            <span className="dlg-hint">Current</span>
          </span>
        )}
      </div>
      {fileError && (
        <p className="dlg-error" role="alert">
          {fileError}
        </p>
      )}
      {img && (
        <div className="avatar-crop">
          <canvas
            ref={viewRef}
            className="avatar-crop-view"
            style={{ width: VIEW, height: VIEW }}
            tabIndex={0}
            role="img"
            aria-label="Crop preview. Drag, or use the arrow keys, to move the crop; plus and minus zoom."
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId)
              drag.current = { x: e.clientX, y: e.clientY, cx: k.cx, cy: k.cy }
            }}
            onPointerMove={(e) => {
              const d = drag.current
              if (!d) return
              setCrop(clampCrop({ ...k, cx: d.cx - (e.clientX - d.x) * pxPerView, cy: d.cy - (e.clientY - d.y) * pxPerView }, w, h))
            }}
            onPointerUp={() => (drag.current = null)}
            onPointerCancel={() => (drag.current = null)}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 40 : 8
              const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }
              const m = moves[e.key]
              if (m) {
                e.preventDefault()
                pan(m[0], m[1])
              } else if (e.key === '+' || e.key === '=') {
                e.preventDefault()
                setCrop(clampCrop({ ...k, zoom: k.zoom * 1.1 }, w, h))
              } else if (e.key === '-') {
                e.preventDefault()
                setCrop(clampCrop({ ...k, zoom: k.zoom / 1.1 }, w, h))
              }
            }}
            onWheel={(e) => setCrop(clampCrop({ ...k, zoom: k.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08) }, w, h))}
          />
          <label className="dlg-field avatar-zoom">
            <span className="dlg-label">Zoom</span>
            <input
              className="v-range"
              type="range"
              min={1}
              max={MAX_ZOOM}
              step={0.01}
              value={k.zoom}
              aria-valuetext={`${k.zoom.toFixed(1)}×`}
              onChange={(e) => setCrop(clampCrop({ ...k, zoom: Number(e.target.value) }, w, h))}
            />
          </label>
          <p className="dlg-hint">
            {w}×{h} source{maxBytes ? ` · limit ${Math.floor(maxBytes / 1024)} KiB` : ''}
          </p>
        </div>
      )}
    </Modal>
  )
}
