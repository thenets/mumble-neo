package state

import (
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// This file is the one place that maps every ClientMessage oneof to its handler. A new message means a new case
// here plus a handler in the owning handle_<feature>.go.
//
// Reply rules (see docs/protocol.md):
//   - A handler returns nil on success or a *Status on failure.
//   - Requests with a typed reply (Ping->Pong, PermissionQuery->PermissionInfo,
//     AclGet->AclState, QueryUsers->QueryUsersResult, BanListGet->BanList,
//     UserListGet->UserList, KeyLinkCreate->KeyLinkCode, KeyList->KeyListResult,
//     UserStatsGet->UserStats, ScreenShareStart->ScreenShareStarted,
//     CameraStart->CameraStarted,
//     ServerStatusGet->ServerStatus) send it with call.reply on success; finish
//     then sends nothing more.
//   - Otherwise finish sends Result{code} when req != 0 (OK on success).
//   - A failure always produces Result (when req != 0).

// call is the context of one request being handled.
type call struct {
	c       *client
	req     uint32
	replied bool
	// result, if set by a handler on success, replaces the plain Result{OK}
	// (e.g. ChannelCreate's channel_id, RegisterUser's session).
	result *pb.Result
}

// dispatch routes one request from an admitted client.
func (a *Actor) dispatch(c *client, m *pb.ClientMessage) {
	k := &call{c: c, req: m.GetReq()}
	var st *Status
	switch msg := m.GetMsg().(type) {
	case nil:
		a.protocolError(c, "empty ClientMessage")
		return
	case *pb.ClientMessage_Hello, *pb.ClientMessage_Authenticate:
		a.protocolError(c, "handshake message after authentication")
		return

	// handle_stats.go
	case *pb.ClientMessage_Ping:
		st = a.handlePing(k, msg.Ping)
	case *pb.ClientMessage_UserStatsGet:
		st = a.handleUserStatsGet(k, msg.UserStatsGet)

	// handle_users.go
	case *pb.ClientMessage_UserState:
		st = a.handleUserStateChange(k, msg.UserState)

	// handle_channels.go
	case *pb.ClientMessage_ChannelCreate:
		st = a.handleChannelCreate(k, msg.ChannelCreate)
	case *pb.ClientMessage_ChannelUpdate:
		st = a.handleChannelUpdate(k, msg.ChannelUpdate)
	case *pb.ClientMessage_ChannelRemove:
		st = a.handleChannelRemove(k, msg.ChannelRemove)

	// handle_text.go
	case *pb.ClientMessage_Text:
		st = a.handleTextMessage(k, msg.Text)

	// handle_voicetarget.go
	case *pb.ClientMessage_VoiceTarget:
		st = a.handleVoiceTargetSet(k, msg.VoiceTarget)

	// handle_acl.go
	case *pb.ClientMessage_Tokens:
		st = a.handleTokensSet(k, msg.Tokens)
	case *pb.ClientMessage_PermissionQuery:
		st = a.handlePermissionQuery(k, msg.PermissionQuery)
	case *pb.ClientMessage_AclGet:
		st = a.handleAclGet(k, msg.AclGet)
	case *pb.ClientMessage_AclSet:
		st = a.handleAclSet(k, msg.AclSet)
	case *pb.ClientMessage_QueryUsers:
		st = a.handleQueryUsers(k, msg.QueryUsers)

	// handle_bans.go
	case *pb.ClientMessage_Kick:
		st = a.handleKick(k, msg.Kick)
	case *pb.ClientMessage_BanListGet:
		st = a.handleBanListGet(k, msg.BanListGet)
	case *pb.ClientMessage_BanListSet:
		st = a.handleBanListSet(k, msg.BanListSet)

	// handle_registration.go
	case *pb.ClientMessage_Register:
		st = a.handleRegisterUser(k, msg.Register)
	case *pb.ClientMessage_UserListGet:
		st = a.handleUserListGet(k, msg.UserListGet)
	case *pb.ClientMessage_UserListUpdate:
		st = a.handleUserListUpdate(k, msg.UserListUpdate)
	case *pb.ClientMessage_KeyLinkCreate:
		st = a.handleKeyLinkCreate(k, msg.KeyLinkCreate)
	case *pb.ClientMessage_KeyList:
		st = a.handleKeyList(k, msg.KeyList)
	case *pb.ClientMessage_KeyRemove:
		st = a.handleKeyRemove(k, msg.KeyRemove)

	// handle_settings.go
	case *pb.ClientMessage_ServerConfigSet:
		st = a.handleServerConfigSet(k, msg.ServerConfigSet)

	// handle_status.go
	case *pb.ClientMessage_ServerStatusGet:
		st = a.handleServerStatusGet(k, msg.ServerStatusGet)

	// handle_plugin.go
	case *pb.ClientMessage_PluginData:
		st = a.handlePluginData(k, msg.PluginData)

	// handle_screenshare.go
	case *pb.ClientMessage_ScreenShareStart:
		st = a.handleScreenShareStart(k, msg.ScreenShareStart)
	case *pb.ClientMessage_ScreenShareUpdate:
		st = a.handleScreenShareUpdate(k, msg.ScreenShareUpdate)
	case *pb.ClientMessage_ScreenShareStop:
		st = a.handleScreenShareStop(k, msg.ScreenShareStop)
	case *pb.ClientMessage_ScreenShareWatch:
		st = a.handleScreenShareWatch(k, msg.ScreenShareWatch)

	// handle_camera.go
	case *pb.ClientMessage_CameraStart:
		st = a.handleCameraStart(k, msg.CameraStart)
	case *pb.ClientMessage_CameraStop:
		st = a.handleCameraStop(k, msg.CameraStop)
	case *pb.ClientMessage_CameraWatch:
		st = a.handleCameraWatch(k, msg.CameraWatch)

	// handle_e2ee.go
	case *pb.ClientMessage_SenderKeys:
		st = a.handleSenderKeys(k, msg.SenderKeys)
	case *pb.ClientMessage_KeyRequest:
		st = a.handleKeyRequest(k, msg.KeyRequest)

	default:
		st = unimplemented("this request")
	}
	a.finish(k, st)
}

// finish sends the Result a request is owed.
func (a *Actor) finish(k *call, st *Status) {
	if k.req == 0 {
		return
	}
	switch {
	case st != nil:
		a.sendTo(k.c, k.req, &pb.ServerMessage{Msg: &pb.ServerMessage_Result{Result: st.result()}})
	case k.replied:
	case k.result != nil:
		a.sendTo(k.c, k.req, &pb.ServerMessage{Msg: &pb.ServerMessage_Result{Result: k.result}})
	default:
		a.sendTo(k.c, k.req, &pb.ServerMessage{Msg: &pb.ServerMessage_Result{Result: &pb.Result{Code: pb.Code_CODE_OK}}})
	}
}

// reply sends a typed reply to the request (and marks it answered). msg.Req
// is overwritten with the request's id.
func (k *call) reply(a *Actor, msg *pb.ServerMessage) {
	k.replied = true
	a.sendTo(k.c, k.req, msg)
}

// protocolError removes a client that broke the protocol.
func (a *Actor) protocolError(c *client, why string) {
	a.opts.Logger.Debug("protocol error", "session", c.session, "why", why)
	a.remove(c, pb.RemoveReason_REMOVE_REASON_PROTOCOL_ERROR, why, wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_PROTOCOL_ERROR))
}
