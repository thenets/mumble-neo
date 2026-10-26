// The photo viewer, after Windows Vista's Windows Photo Gallery (the
// ImageViewer / ImageViewerDark mocks): clicking a picture in the chat opens it in a glass
// window over the app (the app's theme), titled "<file> - Mumble Neo Photo Viewer".
//
//   command strip   File menu (Save a copy…, Copy, Open original in a new
//                   tab, Close), Info, Copy, Save a copy…; a transient status
//                   and "N of M pictures in this conversation" on the right
//   stage           the picture centred and shadowed, fitted at first (never
//                   above 100 %); the wheel zooms around the pointer (×1.2 a
//                   mouse notch, a trackpad or a pinch in proportion to its
//                   delta), a drag pans a picture larger than the stage, two
//                   fingers pinch, double-click toggles fit / actual size
//                   around the point clicked; keys: Left / Right previous /
//                   next, + / - the next zoom stop (10, 25, 50, 67, 100, 150,
//                   200, 300, 400, 600, 800 % and fit) around the centre, 0
//                   fit, Escape closes. Every change shows at once: no
//                   transition, so nothing slides, lags or drifts
//   Info pane       file name, sent by, where, when, dimensions, size, type
//                   (a row the app cannot fill truthfully is left out), Show
//                   in conversation
//   control bar     zoom slider (10–800 %, logarithmic, snapping to the
//                   stops), fit / actual size, Copy, previous, the slide show orb (3 s a picture; any manual step or
//                   closing stops it), next, rotate both ways, Save a copy:
//                   the Windows Media Player 11 style transport bar (light or
//                   dark skin), or round buttons where the window is too
//                   narrow for its 607px rig (the phone, under 720px)
//
// Previous / next walk the pictures of the chat log in message order
// (photoModel.ts) and wrap; the list follows new messages while open. The
// picture is the chat's own blob (retainBlob: the same object URL, fetched
// once). Under 640px the viewer takes the whole screen without the frame.
//
// Modal like Modal.tsx: portalled to <body>, the rest of the page inert, Tab
// kept inside, focus back on the chat picture that opened it on close.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { selfUser, useApp } from '../../state/app'
import { closePhoto, showPhoto, usePhoto, type PhotoViewerState } from '../../state/photo'
import { BusyRing, GlassWindow, Menu, WmpDefs, WmpLobeGlyph, WmpPlayGlyph, type MenuEntry } from '../../vista'
import { useBlob } from '../Avatar'
import { useNarrow } from '../Drawer'
import { focusables } from '../Modal'
import { toastError } from '../Toast'
import { PhotoGlyph, PlayGlyph, WmpGlyph, type PhotoGlyphName } from './photoIcons'
import {
  conversationPhotos,
  dimensionsLabel,
  FIT_VIEW,
  fitScale,
  fitView,
  panBy,
  pinchView,
  placement,
  pannable,
  photoFileName,
  positionLabel,
  rotate,
  scaleOf,
  sizeLabel,
  SLIDER_STEPS,
  sliderPos,
  sliderScale,
  SLIDE_MS,
  stepPhoto,
  stepZoom,
  nextSlide,
  toggleFit,
  typeLabel,
  whenLabel,
  wheelFactor,
  zoomLabel,
  zoomTo,
  type PhotoRef,
  type Point,
  type Size,
  type View,
} from './photoModel'
import './photo.css'

/** The phone layout's width (PhoneWorkspace.tsx PHONE_MAX). */
const PHONE_MAX = 639
/** The narrowest viewport whose viewer window holds the transport bar's 607px rig. */
const WMP_MIN = 719
const FLASH_MS = 1200
const STATUS_MS = 2200

/** Rendered once by App.tsx: the viewer while a picture is open. */
export function PhotoViewerHost() {
  const st = usePhoto()
  return st ? <PhotoViewer state={st} /> : null
}

/** The chat picture for a key (ChatPanel.tsx marks each with data-photo-key). */
function chatPicture(key: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-photo-key="${CSS.escape(key)}"]`)
}

function PhotoViewer({ state }: { state: PhotoViewerState }) {
  const lines = useApp((s) => s.chat)
  const photos = useMemo(() => conversationPhotos(lines), [lines])
  const cur = photos.find((p) => p.key === state.key) ?? null
  const phone = useNarrow(PHONE_MAX)
  // The media transport bar needs a 607px rig: below this, the round buttons.
  const wmp = !useNarrow(WMP_MIN)

  const hostRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  // Where the focus goes on close: the picture that opened the viewer, or the
  // one shown when "Show in conversation" closed it (then also scrolled to).
  const returnRef = useRef<{ key: string; locate: boolean }>({ key: state.opener, locate: false })

  const [info, setInfo] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [status, setStatus] = useState('')
  const [flash, setFlash] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 })
  // Per picture: its view and natural size (a step to another starts fitted).
  const [vs, setVs] = useState<{ key: string; view: View }>({ key: state.key, view: FIT_VIEW })
  const [nat, setNat] = useState<{ key: string; size: Size } | null>(null)
  const view = vs.key === state.key ? vs.view : FIT_VIEW
  const natural = nat?.key === state.key ? nat.size : null

  const blob = useBlob(cur?.hash)
  const loaded = blob && blob !== 'error' ? blob : null
  const isImage = loaded ? /^image\/(png|jpeg|gif|webp)$/.test(loaded.type) : false
  const name = cur ? photoFileName(cur.hash, loaded?.type ?? '') : ''

  // The picture left the log (history trimmed, a new session): nothing to show.
  useEffect(() => {
    if (!cur) closePhoto()
  }, [cur])

  /* ── Modal plumbing ── */
  const escapeRef = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const host = hostRef.current!
    const touched: Element[] = []
    for (const el of document.body.children) {
      if (el === host || el.hasAttribute('data-modal-keep') || el.hasAttribute('inert') || el.tagName === 'SCRIPT') continue
      el.setAttribute('inert', '')
      touched.push(el)
    }
    stageRef.current?.focus({ preventScroll: true })
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Node | null
      if (!t || host.contains(t) || (t as Element).closest?.('[data-modal-keep]')) return
      ;(stageRef.current ?? host).focus({ preventScroll: true })
    }
    document.addEventListener('focusin', onFocusIn)
    // Focus can still fall to <body>: a click on the bar's bare background,
    // on text, on a button that turns disabled, or on any button in Safari
    // and Firefox on macOS (they do not focus a clicked button). The keys
    // pressed there never reach .pv-host's onKeyDown, so Escape and Tab are
    // taken here too (as Modal.tsx does).
    const onDocKey = (e: globalThis.KeyboardEvent) => {
      const t = e.target as Node | null
      if (e.defaultPrevented || (t && host.contains(t)) || (t as Element | null)?.closest?.('[data-modal-keep]')) return
      if (e.key === 'Escape') {
        e.preventDefault()
        escapeRef.current()
      } else if (e.key === 'Tab') {
        e.preventDefault()
        ;(stageRef.current ?? host).focus({ preventScroll: true })
      }
    }
    document.addEventListener('keydown', onDocKey)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('keydown', onDocKey)
      for (const el of touched) el.removeAttribute('inert')
      const { key, locate } = returnRef.current
      const pic = chatPicture(key)
      if (!pic) return
      pic.focus({ preventScroll: locate })
      if (locate) {
        const msg = pic.closest<HTMLElement>('.conv-msg') ?? pic
        msg.scrollIntoView({ block: 'center' })
        msg.classList.remove('is-located')
        void msg.offsetWidth // restart the highlight
        msg.classList.add('is-located')
        setTimeout(() => msg.classList.remove('is-located'), 2400)
      }
    }
  }, [])

  const shownRef = useRef(state.key)
  shownRef.current = state.key
  const close = useCallback((locate = false) => {
    returnRef.current = { key: locate ? shownRef.current : returnRef.current.key, locate }
    closePhoto()
  }, [])

  /* ── Stage size ── */
  useLayoutEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /* ── View changes ── */
  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const showFlash = useCallback(() => {
    setFlash(true)
    clearTimeout(flashTimer.current)
    flashTimer.current = setTimeout(() => setFlash(false), FLASH_MS)
  }, [])
  useEffect(() => () => clearTimeout(flashTimer.current), [])

  const key = state.key
  const update = useCallback(
    (f: (v: View) => View, flashIt = true) => {
      setVs((s) => ({ key, view: f(s.key === key ? s.view : FIT_VIEW) }))
      if (flashIt) showFlash()
    },
    [key, showFlash],
  )
  const img = natural ?? { w: 1, h: 1 }
  const scale = scaleOf(view, img, stage)
  const canPan = natural !== null && pannable(img, scale, view.rot, stage)

  // Every zoom is applied at once, with no transition: a CSS transition on
  // the size and the position ran as two animations out of step (the point
  // under the pointer slid away and back) and lagged behind a stream of
  // wheel events. + / - step through ZOOM_STOPS around the stage centre.
  const zoomStep = (dir: 1 | -1) => update((v) => stepZoom(v, dir, img, stage))

  /* ── Navigation and the slide show ── */
  const go = useCallback(
    (delta: number, manual = true) => {
      if (manual) setPlaying(false)
      const next = stepPhoto(photos, key, delta)
      if (next && next !== key) showPhoto(next)
      setZoomOpen(false)
    },
    [photos, key],
  )
  // The countdown restarts only when the slide changes or the show is started,
  // never because the chat moved on: any new line makes a new `photos` list, and
  // a busy chat would keep the show from ever stepping. The timer reads the
  // latest list when it fires, so a picture that arrived meanwhile is in place.
  const photosRef = useRef(photos)
  photosRef.current = photos
  useEffect(() => {
    if (!playing) return
    const t = setTimeout(() => {
      const next = nextSlide(photosRef.current, key)
      if (next) showPhoto(next)
      else setPlaying(false)
    }, SLIDE_MS)
    return () => clearTimeout(t)
  }, [playing, key])

  /* ── Status line ── */
  const statusTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const say = (msg: string) => {
    setStatus(msg)
    clearTimeout(statusTimer.current)
    statusTimer.current = setTimeout(() => setStatus(''), STATUS_MS)
  }
  useEffect(() => () => clearTimeout(statusTimer.current), [])

  /* ── File commands ── */
  const save = () => {
    if (!loaded) return
    clickLink({ href: loaded.url, download: name })
  }
  const openOriginal = () => {
    if (loaded) clickLink({ href: loaded.url, target: '_blank' })
  }
  const copy = () => {
    if (!loaded) return
    void copyPicture(loaded.blob).then(
      () => say('Copied to the clipboard'),
      (e) => toastError(e, 'Copying the picture'),
    )
  }

  /* ── Wheel (non-passive, to keep the page from scrolling) ── */
  const wheelRef = useRef<(e: WheelEvent) => void>(() => {})
  wheelRef.current = (e: WheelEvent) => {
    if (!natural) return
    e.preventDefault()
    // In proportion to the delta: a mouse notch ×1.2, a trackpad's small
    // deltas add up the same way, a pinch (ctrl) follows the fingers.
    const factor = wheelFactor(e, stage.h)
    if (factor === 1) return
    const at = stagePoint(stageRef.current!, e.clientX, e.clientY)
    update((v) => zoomTo(v, scaleOf(v, img, stage) * factor, img, stage, at))
  }
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => wheelRef.current(e)
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  /* ── Drag to pan, two fingers to pinch ── */
  const pointers = useRef(new Map<number, Point>())
  const pinch = useRef<{ dist: number; mid: Point; view: View } | null>(null)
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!natural || (e.pointerType === 'mouse' && e.button !== 0)) return
    e.currentTarget.setPointerCapture?.(e.pointerId)
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()] as [Point, Point]
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: stagePoint(stageRef.current!, (a.x + b.x) / 2, (a.y + b.y) / 2), view }
    }
    if (canPan || pointers.current.size === 2) setDragging(true)
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId)
    if (!prev || !natural) return
    const now = { x: e.clientX, y: e.clientY }
    pointers.current.set(e.pointerId, now)
    const p = pinch.current
    if (p && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()] as [Point, Point]
      const mid = stagePoint(stageRef.current!, (a.x + b.x) / 2, (a.y + b.y) / 2)
      const ratio = Math.hypot(a.x - b.x, a.y - b.y) / p.dist
      update(() => pinchView(p.view, p.mid, mid, ratio, img, stage))
    } else if (canPan) {
      update((v) => panBy(v, { x: now.x - prev.x, y: now.y - prev.y }, img, stage), false)
    }
  }
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId)
    if (pointers.current.size < 2) pinch.current = null
    if (pointers.current.size === 0) setDragging(false)
  }

  /* ── Keys ── */
  const onStageKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    if (e.key === 'ArrowLeft') go(-1)
    else if (e.key === 'ArrowRight') go(1)
    else if (e.key === '+' || e.key === '=') zoomStep(1)
    else if (e.key === '-' || e.key === '_') zoomStep(-1)
    else if (e.key === '0') update(fitView)
    else return
    e.preventDefault()
  }
  const zoomBtn = useRef<HTMLButtonElement>(null)
  // Escape: an open zoom popover first (the File menu takes its own), then the viewer.
  escapeRef.current = () => {
    if (zoomOpen) {
      setZoomOpen(false)
      zoomBtn.current?.focus()
    } else close()
  }
  const onRootKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault()
      escapeRef.current()
      return
    }
    if (e.key !== 'Tab') return
    const list = focusables(hostRef.current!)
    if (!list.length) return
    const first = list[0]!
    const last = list[list.length - 1]!
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  // The zoom popup closes on a press outside it.
  const zoomWrap = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!zoomOpen) return
    const onDown = (e: PointerEvent) => {
      if (!zoomWrap.current?.contains(e.target as Node)) setZoomOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [zoomOpen])

  const fileMenu: MenuEntry[] = [
    { label: 'Save a copy…', icon: <MenuIcon name="save" />, disabled: !loaded, onSelect: save },
    { label: 'Copy', icon: <MenuIcon name="copy" />, disabled: !isImage, onSelect: copy },
    { label: 'Open original in a new tab', icon: <MenuIcon name="open" />, disabled: !loaded, onSelect: openOriginal },
    { kind: 'separator' },
    { label: 'Close', onSelect: () => close() },
  ]

  const index = cur ? photos.indexOf(cur) : -1
  const many = photos.length > 1
  const pct = Math.round(scale * 100)
  const fitted = view.zoom === null
  const fitLabel = fitted ? 'Actual size (0)' : 'Fit to window (0)'
  const title = `${name} - Mumble Neo Photo Viewer`
  const showImage = isImage && natural !== null && stage.w > 0
  // The picture is drawn straight where it belongs, with no transition: it
  // neither slides in when it opens nor glides after a zoom.
  const place = natural ? placement(view, natural, stage) : null

  // The control bar's buttons, the same in both bars: the media transport
  // bar (ImageViewer / ImageViewerDark) and, where it does not fit, the round
  // buttons.
  const playLabel = playing ? 'Stop the slide show' : 'Play a slide show of this conversation’s pictures'
  const zoomButton = {
    'aria-label': 'Change the display size',
    title: 'Change the display size',
    'aria-haspopup': true,
    'aria-expanded': zoomOpen,
    disabled: !natural,
    onClick: () => setZoomOpen((v) => !v),
  } as const
  const fitButton = { 'aria-label': fitLabel, title: fitLabel, disabled: !natural, onClick: () => update((v) => toggleFit(v, img, stage)) }
  const prevButton = { 'aria-label': 'Previous picture', title: 'Previous (Left arrow)', disabled: !many, onClick: () => go(-1) }
  const nextButton = { 'aria-label': 'Next picture', title: 'Next (Right arrow)', disabled: !many, onClick: () => go(1) }
  const playButton = { 'aria-label': playLabel, title: playLabel, 'aria-pressed': playing, disabled: !many, onClick: () => setPlaying((v) => !v) }
  const rotlButton = { 'aria-label': 'Rotate counterclockwise', title: 'Rotate counterclockwise', disabled: !natural, onClick: () => update((v) => rotate(v, -1)) }
  const rotrButton = { 'aria-label': 'Rotate clockwise', title: 'Rotate clockwise', disabled: !natural, onClick: () => update((v) => rotate(v, 1)) }
  const saveButton = { 'aria-label': 'Save a copy', title: 'Save a copy', disabled: !loaded, onClick: save }
  const zoomPop = zoomOpen ? (
    <div className="v-popup pv-pop" role="group" aria-label="Display size">
      <span className="pv-pop__value">{zoomLabel(view, img, stage)}</span>
      <input
        className="v-range v-range--vertical"
        type="range"
        min={0}
        max={SLIDER_STEPS}
        step={1}
        value={sliderPos(scale)}
        aria-label="Display size, percent"
        aria-valuetext={`${pct}%`}
        data-pv-slider=""
        autoFocus
        onChange={(e) => {
          // Logarithmic, snapping to the zoom stops and fit; around the stage centre.
          const pos = Number(e.currentTarget.value)
          update((v) => zoomTo(v, sliderScale(pos, fitScale(img, stage, v.rot)), img, stage))
        }}
      />
      <span className="pv-pop__min">10%</span>
    </div>
  ) : null

  return createPortal(
    <div className="pv-host" ref={hostRef} onKeyDown={onRootKey}>
      <GlassWindow
        fill
        role="dialog"
        aria-modal="true"
        title={title}
        className="pv-window"
        clientClassName={`pv-client${phone ? ' v-touch' : ''}`}
        onClose={() => close()}
        captionLabels={{ close: 'Close the photo viewer' }}
        captionsDisabled={['min', 'max']}
        data-photo-viewer=""
      >
        <div className="v-cmdbar v-cmdbar--blue pv-bar" role="toolbar" aria-label="Photo commands">
          <Menu
            label="File"
            items={fileMenu}
            className="pv-filemenu"
            trigger={(p) => (
              <button className="v-cmd" type="button" {...p}>
                File
                <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                  <path d="M1 2.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" />
                </svg>
              </button>
            )}
          />
          <button className="v-cmd" type="button" aria-pressed={info} onClick={() => setInfo((v) => !v)} title="Picture information">
            <PhotoGlyph name="info" size={14} />
            Info
          </button>
          <button className="v-cmd" type="button" disabled={!isImage} onClick={copy} title="Copy the picture">
            <PhotoGlyph name="copy" size={14} />
            <span className="pv-cmd__label">Copy</span>
          </button>
          <button className="v-cmd" type="button" disabled={!loaded} onClick={save} title="Save a copy">
            <PhotoGlyph name="save" size={14} />
            <span className="pv-cmd__label">Save a copy…</span>
          </button>
          <span className="v-cmdbar__spacer" />
          <span className="pv-status" role="status">
            {status}
          </span>
          <span className="v-cmdbar__text pv-pos" title={positionLabel(photos, key)} data-pv-position="">
            {index + 1} of {photos.length}
            <span className="pv-pos__more"> {photos.length === 1 ? 'picture' : 'pictures'} in this conversation</span>
          </span>
          <button className="v-cmd pv-bar__close" type="button" aria-label="Close the photo viewer" title="Close" onClick={() => close()}>
            <PhotoGlyph name="close" size={16} />
          </button>
        </div>

        <div className="pv-body">
          <div
            ref={stageRef}
            className={`pv-stage${canPan ? ' is-pannable' : ''}${dragging ? ' is-dragging' : ''}`}
            tabIndex={0}
            role="application"
            aria-roledescription="image viewer"
            aria-label={`${name}. Arrow keys: previous or next. Plus and minus: zoom. 0: fit.`}
            onKeyDown={onStageKey}
            onDoubleClick={(e) => {
              if (!natural) return
              const at = stagePoint(e.currentTarget, e.clientX, e.clientY)
              update((v) => toggleFit(v, img, stage, at))
            }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            {blob === null ? <BusyRing label="Loading the picture" /> : null}
            {blob === 'error' ? <p className="pv-stage__note">This picture is not available any more.</p> : null}
            {loaded && !isImage ? <p className="pv-stage__note">This attachment is not a picture.</p> : null}
            {loaded && isImage ? (
              <img
                key={key}
                className="pv-img"
                src={loaded.url}
                alt={name}
                draggable={false}
                data-pv-image=""
                onLoad={(e) => setNat({ key, size: { w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight } })}
                style={
                  place
                    ? {
                        width: `${place.w}px`,
                        height: `${place.h}px`,
                        left: `${place.left}px`,
                        top: `${place.top}px`,
                        transform: `rotate(${view.rot}deg)`,
                        visibility: showImage ? undefined : 'hidden',
                      }
                    : { visibility: 'hidden' }
                }
              />
            ) : null}
            {flash && natural ? (
              <span className="pv-zoomlbl" data-pv-zoomlabel="">
                {zoomLabel(view, img, stage)}
              </span>
            ) : null}
          </div>
          {info && cur ? <InfoPane photo={cur} name={name} natural={natural} size={loaded?.size} mime={loaded?.type} onLocate={() => close(true)} /> : null}
        </div>

        {wmp ? (
          <div className="v-wmpbar pv-ctl pv-wmp" role="toolbar" aria-label="Viewer controls">
            <WmpDefs />
            <div className="v-wmpbar__rig">
              <span className="v-wmpbar__pill" aria-hidden="true" />
              <div className="pv-wmp__zoom" ref={zoomWrap}>
                <button ref={zoomBtn} className="v-wmpglyph" type="button" {...zoomButton}>
                  <WmpGlyph name="zoom" />
                </button>
                {zoomPop}
              </div>
              <button className="v-wmpglyph pv-wmp__fit" type="button" {...fitButton}>
                <WmpGlyph name={fitted ? 'fit' : 'actual'} />
              </button>
              <span className="v-wmpbar__sep pv-wmp__sep1" aria-hidden="true" />
              <button className="v-wmpglyph pv-wmp__copy" type="button" aria-label="Copy the picture" title="Copy" disabled={!isImage} onClick={copy}>
                <WmpGlyph name="copy" />
              </button>
              <div className="v-wmptrans pv-wmp__trans" role="group" aria-label="Picture navigation">
                <span className="v-wmptrans__caps" aria-hidden="true" />
                <button className="v-wmplobe v-wmplobe--prev" type="button" {...prevButton}>
                  <WmpLobeGlyph dir="prev" />
                </button>
                <button className="v-wmporb" type="button" {...playButton}>
                  <span className="v-wmporb__ball" aria-hidden="true" />
                  <WmpPlayGlyph playing={playing} />
                </button>
                <button className="v-wmplobe v-wmplobe--next" type="button" {...nextButton}>
                  <WmpLobeGlyph dir="next" />
                </button>
              </div>
              <button className="v-wmpglyph pv-wmp__rotl" type="button" {...rotlButton}>
                <WmpGlyph name="rotl" />
              </button>
              <button className="v-wmpglyph pv-wmp__rotr" type="button" {...rotrButton}>
                <WmpGlyph name="rotr" />
              </button>
              <span className="v-wmpbar__sep pv-wmp__sep2" aria-hidden="true" />
              <button className="v-wmpglyph pv-wmp__save" type="button" {...saveButton}>
                <WmpGlyph name="save" />
              </button>
            </div>
          </div>
        ) : (
          <div className="v-ctlbar pv-ctl" role="toolbar" aria-label="Viewer controls">
            <div className="pv-zoom" ref={zoomWrap}>
              <button ref={zoomBtn} className="v-roundbtn" type="button" {...zoomButton}>
                <PhotoGlyph name="zoom" />
              </button>
              {zoomPop}
            </div>
            <button className="v-roundbtn" type="button" {...fitButton}>
              <PhotoGlyph name={fitted ? 'fit' : 'actual'} />
            </button>
            <span className="v-ctlbar__sep" aria-hidden="true" />
            <button className="v-roundbtn" type="button" {...prevButton}>
              <PhotoGlyph name="prev" />
            </button>
            <button className="v-playorb" type="button" {...playButton}>
              <PlayGlyph playing={playing} />
            </button>
            <button className="v-roundbtn" type="button" {...nextButton}>
              <PhotoGlyph name="next" />
            </button>
            <span className="v-ctlbar__sep" aria-hidden="true" />
            <button className="v-roundbtn" type="button" {...rotlButton}>
              <PhotoGlyph name="rotl" />
            </button>
            <button className="v-roundbtn" type="button" {...rotrButton}>
              <PhotoGlyph name="rotr" />
            </button>
            <span className="v-ctlbar__sep" aria-hidden="true" />
            <button className="v-roundbtn" type="button" {...saveButton}>
              <PhotoGlyph name="save" />
            </button>
          </div>
        )}
      </GlassWindow>
    </div>,
    document.body,
  )
}

function MenuIcon({ name }: { name: PhotoGlyphName }) {
  return (
    <span className="pv-menuicon">
      <PhotoGlyph name={name} size={14} />
    </span>
  )
}

function InfoPane({
  photo,
  name,
  natural,
  size,
  mime,
  onLocate,
}: {
  photo: PhotoRef
  name: string
  natural: Size | null
  size: number | undefined
  mime: string | undefined
  onLocate: () => void
}) {
  const line = photo.line
  const where = useApp((s) => {
    const channel = (id: number | undefined) => (id === undefined ? undefined : s.channels.get(id)?.name)
    if (line.scope === 'channel') {
      const n = channel(line.targetId)
      return n === undefined ? null : `#${n}`
    }
    if (line.scope === 'tree') {
      const n = channel(line.targetId)
      return n === undefined ? null : `#${n} and its subchannels`
    }
    if (line.scope === 'direct') {
      const mine = line.fromSession === selfUser(s)?.session
      const other = mine ? (line.targetId !== undefined ? s.users.get(line.targetId)?.name : undefined) : line.from
      return other ? `Direct message with ${other}` : 'Direct message'
    }
    return null
  })
  const type = mime ? typeLabel(mime) : null
  const rows: [string, string][] = [['Sent by', line.from]]
  if (where) rows.push(['Where', where])
  rows.push(['When', whenLabel(line.at)])
  if (natural) rows.push(['Dimensions', dimensionsLabel(natural)])
  if (size !== undefined) rows.push(['Size', sizeLabel(size)])
  if (type) rows.push(['Type', type])
  return (
    <aside className="pv-info" aria-label="Picture information" data-pv-info="">
      <div className="pv-info__name">{name}</div>
      <dl className="pv-info__list">
        {rows.map(([k, v]) => (
          <div key={k} className="pv-info__row" data-pv-row={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <div className="pv-info__foot">
        <button type="button" className="pv-info__link" onClick={onLocate}>
          Show in conversation
        </button>
      </div>
    </aside>
  )
}

/** A client point as stage pixels from the stage's centre. */
function stagePoint(el: HTMLElement, x: number, y: number): Point {
  const r = el.getBoundingClientRect()
  return { x: x - r.left - r.width / 2, y: y - r.top - r.height / 2 }
}

function clickLink(attrs: { href: string; download?: string; target?: string }) {
  const a = document.createElement('a')
  a.href = attrs.href
  if (attrs.download !== undefined) a.download = attrs.download
  if (attrs.target) {
    a.target = attrs.target
    a.rel = 'noopener'
  }
  a.style.display = 'none'
  document.body.append(a)
  a.click()
  a.remove()
}

/**
 * Put the picture on the clipboard as a PNG (the one image type browsers
 * accept there), converting other types through a canvas. The ClipboardItem
 * gets a promise so the write starts inside the click (Safari needs that).
 */
async function copyPicture(blob: Blob): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('This browser cannot put pictures on the clipboard.')
  const png = blob.type === 'image/png' ? Promise.resolve(blob) : toPng(blob)
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
}

async function toPng(blob: Blob): Promise<Blob> {
  const bmp = await createImageBitmap(blob)
  const c = document.createElement('canvas')
  c.width = bmp.width
  c.height = bmp.height
  c.getContext('2d')!.drawImage(bmp, 0, 0)
  bmp.close()
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('The picture could not be converted.'))), 'image/png'))
}
