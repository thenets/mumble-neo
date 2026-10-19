package state

// Wave 3 (registration agent) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handleRegisterUser handles RegisterUser: SelfRegister (self) or Register
// (others); creates the account with the session's name and key; broadcasts
// UserState{user_id}; Result carries session.
func (a *Actor) handleRegisterUser(k *call, m *pb.RegisterUser) *Status {
	return unimplemented("RegisterUser")
}

// handleUserListGet handles UserListGet: Register in root; replies UserList.
func (a *Actor) handleUserListGet(k *call, m *pb.UserListGet) *Status {
	return unimplemented("UserListGet")
}

// handleUserListUpdate handles UserListUpdate: Register in root; rename (name
// rules, uniqueness) or delete a registration.
func (a *Actor) handleUserListUpdate(k *call, m *pb.UserListUpdate) *Status {
	return unimplemented("UserListUpdate")
}

// handleKeyLinkCreate handles KeyLinkCreate: registered users only; replies
// KeyLinkCode (one-time, short-lived).
func (a *Actor) handleKeyLinkCreate(k *call, m *pb.KeyLinkCreate) *Status {
	return unimplemented("KeyLinkCreate")
}

// handleKeyList handles KeyList: own account, or any with Register; replies
// KeyListResult.
func (a *Actor) handleKeyList(k *call, m *pb.KeyList) *Status { return unimplemented("KeyList") }

// handleKeyRemove handles KeyRemove: own key or any with Register; never the
// last key of an account.
func (a *Actor) handleKeyRemove(k *call, m *pb.KeyRemove) *Status { return unimplemented("KeyRemove") }
