// The photo viewer's glyphs (16px grid, 1.5 stroke, from the ImageViewer
// mock). They draw in currentColor: white on the command strip, the round
// buttons' --v-roundbtn-icon on the control bar.

export type PhotoGlyphName = 'save' | 'copy' | 'open' | 'info' | 'zoom' | 'fit' | 'actual' | 'prev' | 'next' | 'rotl' | 'rotr' | 'close'

const PATHS: Record<PhotoGlyphName, string[]> = {
  save: ['M8 2v8M4.5 6.5L8 10l3.5-3.5M2.5 13.5h11'],
  copy: ['M5.5 5h7a.5.5 0 0 1 .5.5v7.5a.5.5 0 0 1-.5.5h-7.5a.5.5 0 0 1-.5-.5v-7.5a.5.5 0 0 1 .5-.5z', 'M3 10.5V3a.5.5 0 0 1 .5-.5H10'],
  open: ['M9 2.5h4.5V7M13.5 2.5L7 9M11.5 9.5v4h-9v-9h4'],
  info: ['M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2z', 'M8 7.2V11M8 5h0'],
  zoom: ['M7 2.8a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 0 0 0-8.4z', 'M10.2 10.2L14 14M5 7h4M7 5v4'],
  // Fitted: the "actual size" frame (what the button does next).
  fit: ['M3.5 3.5h9a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z', 'M6 6.5v3M10 6.5v3M8 7v0M8 9v0'],
  actual: ['M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10'],
  prev: ['M9.5 3.5L5 8l4.5 4.5'],
  next: ['M6.5 3.5L11 8l-4.5 4.5'],
  rotl: ['M3.5 6A5 5 0 1 1 3 9.5', 'M3.2 2.8V6h3.2'],
  rotr: ['M12.5 6A5 5 0 1 0 13 9.5', 'M12.8 2.8V6H9.6'],
  close: ['M4 4l8 8M12 4l-8 8'],
}

export function PhotoGlyph({ name, size = 18 }: { name: PhotoGlyphName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

/** The orb's play triangle / pause bars (white with a dark rim). */
export function PlayGlyph({ playing }: { playing: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" aria-hidden="true">
      {playing ? (
        <>
          <rect x="4" y="3.2" width="3" height="9.6" rx=".6" fill="#fff" stroke="#0b3d70" strokeWidth=".6" />
          <rect x="9" y="3.2" width="3" height="9.6" rx=".6" fill="#fff" stroke="#0b3d70" strokeWidth=".6" />
        </>
      ) : (
        <path d="M5.5 3.2v9.6L13 8z" fill="#fff" stroke="#0b3d70" strokeWidth=".6" strokeLinejoin="round" />
      )}
    </svg>
  )
}

export type WmpGlyphName = 'zoom' | 'fit' | 'actual' | 'copy' | 'rotl' | 'rotr' | 'save'

/**
 * The dark theme's control bar glyphs (ImageViewerDark, after Windows Media
 * Player 11): chrome-less and embossed, 56×52 units drawn into a 28×26
 * button. Classes: .s strokes, .g fills, .e an edge round a fill (vista
 * .v-wmpglyph paints them).
 */
export function WmpGlyph({ name }: { name: WmpGlyphName }) {
  return (
    <svg viewBox="0 0 56 52" aria-hidden="true">
      {name === 'zoom' ? (
        <>
          <circle className="s" cx="24.5" cy="23" r="9.5" strokeWidth="6" />
          <path className="s" d="M31.5 30l7.5 7.5" strokeWidth="7" strokeLinecap="round" />
        </>
      ) : name === 'fit' ? (
        <>
          <rect className="s" x="9" y="12.5" width="38" height="27" rx="3" strokeWidth="4.5" />
          <path className="s" d="M19.5 19.5v13M36.5 19.5v13" strokeWidth="5" strokeLinecap="round" />
          <circle className="g" cx="28" cy="22" r="2.6" />
          <circle className="g" cx="28" cy="30" r="2.6" />
        </>
      ) : name === 'copy' ? (
        <>
          <rect className="s" x="11" y="8" width="21" height="25" rx="3.5" strokeWidth="5.5" />
          <rect className="g" x="22" y="17" width="23" height="27" rx="3.5" stroke="#0a0d11" strokeWidth="3" />
        </>
      ) : name === 'actual' ? (
        <path className="s" d="M9 20v-8h9M38 12h9v8M47 32v8h-9M18 40H9v-8" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" />
      ) : name === 'rotl' ? (
        <>
          <path className="s" d="M16.6 14.6A15 15 0 1 1 13.4 33" strokeWidth="6.5" />
          <path className="g e" d="M9.5 10.5L22 13.5L12.5 22.5Z" strokeWidth="2.5" strokeLinejoin="round" />
        </>
      ) : name === 'rotr' ? (
        <>
          <path className="s" d="M39.4 14.6A15 15 0 1 0 42.6 33" strokeWidth="6.5" />
          <path className="g e" d="M46.5 10.5L34 13.5L43.5 22.5Z" strokeWidth="2.5" strokeLinejoin="round" />
        </>
      ) : (
        <>
          <path className="s" d="M28 9v17" strokeWidth="6.5" strokeLinecap="round" />
          <path className="g e" d="M18 23.5h20L28 35Z" strokeWidth="3" strokeLinejoin="round" />
          <path className="s" d="M12 42h32" strokeWidth="5.5" strokeLinecap="round" />
        </>
      )}
    </svg>
  )
}
