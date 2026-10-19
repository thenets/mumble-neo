package state

// Wave 3 (bans agent) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handleKick handles Kick: Kick (and Ban when ban is set) in root; protected
// superusers yield ADMIN_PROTECTED; removes the session with KICKED/BANNED
// and, for a ban, appends fingerprint + address to the ban list.
func (a *Actor) handleKick(k *call, m *pb.Kick) *Status { return unimplemented("Kick") }

// handleBanListGet handles BanListGet: Ban in root; replies BanList.
func (a *Actor) handleBanListGet(k *call, m *pb.BanListGet) *Status {
	return unimplemented("BanListGet")
}

// handleBanListSet handles BanListSet: Ban in root; replaces the ban list,
// persists, disconnects newly banned sessions.
func (a *Actor) handleBanListSet(k *call, m *pb.BanListSet) *Status {
	return unimplemented("BanListSet")
}
