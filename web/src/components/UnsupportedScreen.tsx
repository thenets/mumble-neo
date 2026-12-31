// The browser cannot run the client at all: say exactly what is missing,
// and what usually fixes it, instead of a join form that can only fail.
// A light Vista dialog on the wallpaper, like the join screen (join.css).

import { GlassWindow } from '../vista'

/** The Vista warning sign (yellow triangle, black exclamation mark), 40px. */
function WarningIcon() {
  return (
    <svg className="join-icon" width="40" height="40" viewBox="0 0 40 40" aria-hidden="true">
      <defs>
        <linearGradient id="unsupported-warn" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff3b0" />
          <stop offset=".5" stopColor="#ffd23f" />
          <stop offset="1" stopColor="#e9a400" />
        </linearGradient>
      </defs>
      <path d="M20 3.5 37.5 35.5h-35z" fill="url(#unsupported-warn)" stroke="#9a6a00" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M20 14v11" stroke="#1e1e1e" strokeWidth="3.4" strokeLinecap="round" />
      <circle cx="20" cy="30.5" r="2" fill="#1e1e1e" />
    </svg>
  )
}

export function UnsupportedScreen({ missing }: { missing: string[] }) {
  const insecure = missing.some((m) => m.includes('secure context'))
  return (
    <div className="join-desk">
      <GlassWindow className="join-win unsupported" title="Mumble Neo" captions={['close']} role="alert">
        <div className="unsupported-body">
          <WarningIcon />
          <div className="join-content">
            <h1 className="v-instruction">This browser cannot join</h1>
            <p>Mumble Neo talks to its server over WebTransport (or a WebSocket relay) and encodes voice with WebCodecs. This browser is missing:</p>
            <ul className="unsupported-list">
              {missing.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
            {insecure ? (
              <p>
                The page must be opened over <strong>https://</strong> (or on localhost): browsers only offer these features to
                secure pages.
              </p>
            ) : null}
          </div>
        </div>
        <div className="join-foot">
          <span className="join-hint join-foot__spacer">A current Chrome, Edge or Firefox works. Safari support is best effort.</span>
          <button type="button" className="v-btn v-btn--default" onClick={() => location.reload()}>
            Try again
          </button>
        </div>
      </GlassWindow>
    </div>
  )
}
