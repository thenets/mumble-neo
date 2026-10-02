interface Props {
  providerName: string
  /** True when the gateway refused the server list: a session that expired. */
  expired?: boolean
  onSignIn: () => void
}

/**
 * The whole UI for a gateway in SSO "required" mode when nobody is signed in.
 *
 * Deliberately one action. The gateway refuses the server list and the voice
 * socket without a session, so a join form here would be a form that cannot
 * work — the same reason the settings page ships whisper as an explanation
 * rather than a control.
 */
export function SignInScreen({ providerName, expired, onSignIn }: Props) {
  return (
    <div className="join">
      <div className="join-card sign-in-card">
        <h1>Mumble Neo</h1>
        <p>
          This voice server is for members. Sign in with your {providerName} account to join — your
          name on the server comes from that account.
        </p>

        {expired ? (
          <p className="server-note" role="status">
            Your session has ended. Sign in again to pick up where you left off.
          </p>
        ) : null}

        <button className="button-primary" type="button" onClick={onSignIn} autoFocus>
          Sign in with {providerName}
        </button>
      </div>
    </div>
  )
}
