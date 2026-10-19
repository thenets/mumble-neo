// Wave 2 (agent 10: UI core) owns this file.
//
// The browser cannot run the client at all: say exactly what is missing,
// and what usually fixes it, instead of a join form that can only fail.

export function UnsupportedScreen({ missing }: { missing: string[] }) {
  const insecure = missing.some((m) => m.includes('secure context'))
  return (
    <div className="join">
      <div className="join-card join-card-wide unsupported" role="alert">
        <h1>This browser cannot join</h1>
        <p>Mumble Neo talks to its server over WebTransport and encodes voice with WebCodecs. This browser is missing:</p>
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
        <p>A current Chrome, Edge or Firefox works. Safari support is best effort.</p>
      </div>
    </div>
  )
}
