// Your avatar: pick any image (or arrive with one: the voice bar's Change
// profile photo… opens this dialog with the picked file), crop it square
// (drag, arrow keys or the view's wheel to pan and zoom, the zoom slider),
// see it as the app will show it (the 52, 32 and 18 px tiles) with what
// will be sent ("256 × 256 · WebP · 38 KB"), and Upload. The encoding
// follows the crop and the server's live max_avatar_bytes. Reset clears it.
// The pipeline lives in avatarUpload.ts (decode, encode, upload) and
// avatarImage.ts (the pure arithmetic).

import { useEffect, useMemo, useRef, useState } from 'react'
import { Avatar } from '../Avatar'
import { Modal } from '../Modal'
import { toast } from '../Toast'
import { AVATAR_SIZE, MAX_ZOOM, centreCrop, clampCrop, cropRect, kb, panCrop, readout, tooSmallMessage, zoomCrop, type Crop } from './avatarImage'
import { AVATAR_ACCEPT, encodeAvatar, loadAvatarSource, removeAvatar, uploadAvatar, type AvatarResult, type AvatarSource } from './avatarUpload'
import { useEngine } from './engineContext'
import { errorContext } from './resultText'
import { useServerState } from './serverState'
import { Notice, useBusy } from './ui'

const VIEW = 240
/** Re-encoding waits for the crop to settle this long. */
const SETTLE_MS = 150

interface Encoded extends AvatarResult {
  /** The picture, crop and limit it was made for. */
  key: string
  url: string
}

const keyOf = (pic: number, c: Crop, maxBytes: number) => `${pic}/${c.zoom.toFixed(4)}/${c.cx.toFixed(2)}/${c.cy.toFixed(2)}/${maxBytes}`

export function AvatarUploaderDialog({ onClose, file }: { onClose: () => void; file?: File | undefined }) {
  const engine = useEngine()
  const s = useServerState()
  const me = s.session !== null ? s.users.get(s.session) : undefined
  const [src, setSrc] = useState<AvatarSource | null>(null)
  /** Which pick src came from: results of an earlier picture never match. */
  const [pic, setPic] = useState(0)
  const [crop, setCrop] = useState<Crop>({ zoom: 1, cx: 0, cy: 0 })
  const [opening, setOpening] = useState<{ name: string; size: number } | null>(null)
  const [fileError, setFileError] = useState<string>()
  const [out, setOut] = useState<Encoded | { key: string; error: string } | null>(null)
  const [busy, run] = useBusy()
  const fileRef = useRef<HTMLInputElement>(null)
  const viewRef = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number; crop: Crop } | null>(null)
  const picks = useRef(0)
  // The live limit: an admin may change it while the dialog is open.
  const maxBytes = s.config?.maxAvatarBytes ?? 0
  const [currentUrl, setCurrentUrl] = useState<string>()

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
    const n = ++picks.current
    setOpening({ name: f.name, size: f.size })
    loadAvatarSource(f).then(
      (next) => {
        if (n !== picks.current) return next.close()
        setSrc(next)
        setPic(n)
        setCrop(centreCrop(next.width, next.height))
        setOpening(null)
      },
      (e: Error) => {
        if (n !== picks.current) return
        setFileError(e.message)
        setOpening(null)
      },
    )
  }

  // Arriving with a file (the voice bar): straight to the crop.
  useEffect(() => {
    if (file) pick(file)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file])

  // The working copy is freed when replaced and on close. A new picture
  // puts focus on the crop: arrow keys and +/- work at once.
  useEffect(() => {
    viewRef.current?.focus()
    return () => src?.close()
  }, [src])

  const w = src?.width ?? 1
  const h = src?.height ?? 1
  const k = useMemo(() => clampCrop(crop, w, h), [crop, w, h])
  const key = keyOf(pic, k, maxBytes)

  // Draw the crop view.
  useEffect(() => {
    const c = viewRef.current
    if (!c || !src) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    c.width = c.height = Math.round(VIEW * dpr)
    const g = c.getContext('2d')
    if (!g) return
    g.imageSmoothingQuality = 'high'
    const { sx, sy, side } = cropRect(k, w, h)
    g.clearRect(0, 0, c.width, c.height)
    g.drawImage(src.image, sx, sy, side, side, 0, 0, c.width, c.height)
  }, [src, k, w, h])

  // Encode what would be sent, once the crop settles.
  const hasConfig = s.config !== null
  useEffect(() => {
    if (!src || !hasConfig) return
    let live = true
    const t = setTimeout(() => {
      encodeAvatar(src, k, maxBytes).then(
        (r) => live && setOut({ ...r, key, url: URL.createObjectURL(r.blob) }),
        (e: Error) => live && setOut({ key, error: e.message }),
      )
    }, SETTLE_MS)
    return () => {
      live = false
      clearTimeout(t)
    }
    // key stands for k and maxBytes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, key, hasConfig])
  const outUrl = out && 'url' in out ? out.url : undefined
  useEffect(() => () => void (outUrl && URL.revokeObjectURL(outUrl)), [outUrl])
  const ready = out?.key === key ? out : null

  const upload = () =>
    run(async () => {
      if (!src) return
      let r: AvatarResult
      if (ready && 'blob' in ready) r = ready
      else {
        try {
          r = await encodeAvatar(src, k, maxBytes)
        } catch (e) {
          toast(e instanceof Error ? e.message : String(e), { kind: 'error' })
          return
        }
      }
      if (await uploadAvatar(engine, r, maxBytes)) onClose()
    })

  const reset = () =>
    run(async () => {
      if (await removeAvatar(engine, errorContext(s))) onClose()
    })

  return (
    <Modal
      title="Your avatar"
      description={`Cropped to a square, scaled to ${AVATAR_SIZE} px at most and compressed to fit the server's limit.`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="v-btn dlg-btn is-danger-quiet dlg-footer-start" disabled={busy || !me?.avatarHash} onClick={() => void reset()}>
            Remove avatar
          </button>
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="v-btn dlg-btn is-primary" disabled={busy || !src || !me || maxBytes <= 0 || (ready !== null && 'error' in ready)} onClick={() => void upload()}>
            Upload
          </button>
        </>
      }
    >
      {!me && <Notice tone="warn">Not connected.</Notice>}
      {me && s.config && maxBytes <= 0 && <Notice tone="warn">{tooSmallMessage(0)}</Notice>}
      <div className="avatar-pick">
        <input
          ref={fileRef}
          type="file"
          accept={AVATAR_ACCEPT}
          className="sr-only"
          id="avatar-file"
          onChange={(e) => {
            pick(e.target.files?.[0])
            // Cleared, so picking the same file again still fires.
            e.target.value = ''
          }}
          tabIndex={-1}
        />
        <button type="button" className="v-btn dlg-btn" data-autofocus="" onClick={() => fileRef.current?.click()}>
          {src ? 'Choose another image…' : 'Choose an image…'}
        </button>
        {currentUrl && (
          <span className="avatar-current">
            <img src={currentUrl} alt="Your current avatar" width={40} height={40} />
            <span className="dlg-hint">Current</span>
          </span>
        )}
      </div>
      {opening && (
        <div className="avatar-opening" data-avatar-opening="">
          <p className="dlg-hint">
            Opening {opening.name} ({kb(opening.size)})…
          </p>
          <div className="v-progress v-progress--indeterminate" role="progressbar" aria-label={`Opening ${opening.name}`}>
            <div className="v-progress__fill" />
          </div>
        </div>
      )}
      {fileError && (
        <p className="dlg-error" role="alert" data-avatar-error="">
          {fileError}
        </p>
      )}
      {src && (
        <div className="avatar-crop" data-source-size={`${src.width}x${src.height}`}>
          <canvas
            ref={viewRef}
            className="avatar-crop-view"
            style={{ width: VIEW, height: VIEW }}
            tabIndex={0}
            role="img"
            aria-label="Crop. Drag, or use the arrow keys, to move it; plus and minus, or the wheel, zoom."
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId)
              drag.current = { x: e.clientX, y: e.clientY, crop: k }
            }}
            onPointerMove={(e) => {
              const d = drag.current
              if (d) setCrop(panCrop(d.crop, e.clientX - d.x, e.clientY - d.y, VIEW, w, h))
            }}
            onPointerUp={() => (drag.current = null)}
            onPointerCancel={() => (drag.current = null)}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 40 : 8
              const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }
              const m = moves[e.key]
              if (m) {
                e.preventDefault()
                setCrop(panCrop(k, m[0], m[1], VIEW, w, h))
              } else if (e.key === '+' || e.key === '=') {
                e.preventDefault()
                setCrop(zoomCrop(k, 1.1, w, h))
              } else if (e.key === '-') {
                e.preventDefault()
                setCrop(zoomCrop(k, 1 / 1.1, w, h))
              }
            }}
            onWheel={(e) => setCrop(zoomCrop(k, e.deltaY < 0 ? 1.08 : 1 / 1.08, w, h))}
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
          <div className="avatar-result" aria-live="polite">
            {me && (
              <span className="avatar-previews" title="As others will see it">
                {(['large', 'normal', 'small'] as const).map((size) => (
                  <Avatar key={size} name={me.name} session={me.session} speaking={false} size={size} src={outUrl} />
                ))}
              </span>
            )}
            <p className="dlg-hint" data-avatar-readout="">
              {[!ready ? 'Compressing…' : 'error' in ready ? '' : readout(ready.px, ready.type, ready.blob.size), maxBytes > 0 ? `limit ${kb(maxBytes)}` : '']
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
          {ready && 'error' in ready && (
            <p className="dlg-error" role="alert">
              {ready.error}
            </p>
          )}
        </div>
      )}
    </Modal>
  )
}
