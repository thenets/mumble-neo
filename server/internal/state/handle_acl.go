package state

// Wave 3 (acl agent) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handleTokensSet handles TokensSet: replaces the session's access tokens,
// invalidates its permission cache, sends PermissionInfo{flush}.
func (a *Actor) handleTokensSet(k *call, m *pb.TokensSet) *Status { return unimplemented("TokensSet") }

// handlePermissionQuery handles PermissionQuery: replies PermissionInfo for
// the channel.
func (a *Actor) handlePermissionQuery(k *call, m *pb.PermissionQuery) *Status {
	return unimplemented("PermissionQuery")
}

// handleAclGet handles AclGet: Write on the channel; replies AclState
// (inherited entries/groups included).
func (a *Actor) handleAclGet(k *call, m *pb.AclGet) *Status { return unimplemented("AclGet") }

// handleAclSet handles AclSet: Write on the channel; replaces own entries and
// groups, persists, bumps the ACL cache generation, sends
// PermissionInfo{flush} to everyone and re-evaluates suppress/can_enter.
func (a *Actor) handleAclSet(k *call, m *pb.AclSet) *Status { return unimplemented("AclSet") }

// handleQueryUsers handles QueryUsers: replies QueryUsersResult resolving
// registered ids and names.
func (a *Actor) handleQueryUsers(k *call, m *pb.QueryUsers) *Status {
	return unimplemented("QueryUsers")
}
