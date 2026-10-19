package state

// Wave 2 (agent 8) owns this file (the bootstrap-token / key-link branches
// are filled in by the Wave 3 registration agent).

import "errors"

// handleJoin admits or rejects an authenticated connection. Checks, in order:
// bans -> link code / bootstrap token -> registered (skips the password) ->
// server password -> registered-only -> username -> max users. The same
// fingerprint already online is removed with REMOVE_REASON_REPLACED. On
// success it allocates a SessionID, sends the snapshot (ServerConfig,
// ChannelStates parents-first, UserStates, ServerSync with state_version),
// broadcasts the new UserState and answers j.Done.
func (a *Actor) handleJoin(j *Join) {
	j.Done <- JoinResult{Err: errors.New("state: join is not implemented yet")}
}
