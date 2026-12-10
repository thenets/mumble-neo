package mumblewire

import (
	"fmt"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
)

// MessageType is the u16 type of a TCP control frame (upstream
// Mumble::Protocol::TCPMessageType). Upstream only ever appends to the list.
type MessageType uint16

// The TCP message types, as numbered in upstream src/MumbleProtocol.h.
const (
	TypeVersion                MessageType = 0
	TypeUDPTunnel              MessageType = 1
	TypeAuthenticate           MessageType = 2
	TypePing                   MessageType = 3
	TypeReject                 MessageType = 4
	TypeServerSync             MessageType = 5
	TypeChannelRemove          MessageType = 6
	TypeChannelState           MessageType = 7
	TypeUserRemove             MessageType = 8
	TypeUserState              MessageType = 9
	TypeBanList                MessageType = 10
	TypeTextMessage            MessageType = 11
	TypePermissionDenied       MessageType = 12
	TypeACL                    MessageType = 13
	TypeQueryUsers             MessageType = 14
	TypeCryptSetup             MessageType = 15
	TypeContextActionModify    MessageType = 16
	TypeContextAction          MessageType = 17
	TypeUserList               MessageType = 18
	TypeVoiceTarget            MessageType = 19
	TypePermissionQuery        MessageType = 20
	TypeCodecVersion           MessageType = 21
	TypeUserStats              MessageType = 22
	TypeRequestBlob            MessageType = 23
	TypeServerConfig           MessageType = 24
	TypeSuggestConfig          MessageType = 25
	TypePluginDataTransmission MessageType = 26
)

// messageTypes maps each known type to its name and a constructor for its
// message.
var messageTypes = [...]struct {
	name string
	new  func() proto.Message
}{
	TypeVersion:                {"Version", func() proto.Message { return new(mumblepb.Version) }},
	TypeUDPTunnel:              {"UDPTunnel", func() proto.Message { return new(mumblepb.UDPTunnel) }},
	TypeAuthenticate:           {"Authenticate", func() proto.Message { return new(mumblepb.Authenticate) }},
	TypePing:                   {"Ping", func() proto.Message { return new(mumblepb.Ping) }},
	TypeReject:                 {"Reject", func() proto.Message { return new(mumblepb.Reject) }},
	TypeServerSync:             {"ServerSync", func() proto.Message { return new(mumblepb.ServerSync) }},
	TypeChannelRemove:          {"ChannelRemove", func() proto.Message { return new(mumblepb.ChannelRemove) }},
	TypeChannelState:           {"ChannelState", func() proto.Message { return new(mumblepb.ChannelState) }},
	TypeUserRemove:             {"UserRemove", func() proto.Message { return new(mumblepb.UserRemove) }},
	TypeUserState:              {"UserState", func() proto.Message { return new(mumblepb.UserState) }},
	TypeBanList:                {"BanList", func() proto.Message { return new(mumblepb.BanList) }},
	TypeTextMessage:            {"TextMessage", func() proto.Message { return new(mumblepb.TextMessage) }},
	TypePermissionDenied:       {"PermissionDenied", func() proto.Message { return new(mumblepb.PermissionDenied) }},
	TypeACL:                    {"ACL", func() proto.Message { return new(mumblepb.ACL) }},
	TypeQueryUsers:             {"QueryUsers", func() proto.Message { return new(mumblepb.QueryUsers) }},
	TypeCryptSetup:             {"CryptSetup", func() proto.Message { return new(mumblepb.CryptSetup) }},
	TypeContextActionModify:    {"ContextActionModify", func() proto.Message { return new(mumblepb.ContextActionModify) }},
	TypeContextAction:          {"ContextAction", func() proto.Message { return new(mumblepb.ContextAction) }},
	TypeUserList:               {"UserList", func() proto.Message { return new(mumblepb.UserList) }},
	TypeVoiceTarget:            {"VoiceTarget", func() proto.Message { return new(mumblepb.VoiceTarget) }},
	TypePermissionQuery:        {"PermissionQuery", func() proto.Message { return new(mumblepb.PermissionQuery) }},
	TypeCodecVersion:           {"CodecVersion", func() proto.Message { return new(mumblepb.CodecVersion) }},
	TypeUserStats:              {"UserStats", func() proto.Message { return new(mumblepb.UserStats) }},
	TypeRequestBlob:            {"RequestBlob", func() proto.Message { return new(mumblepb.RequestBlob) }},
	TypeServerConfig:           {"ServerConfig", func() proto.Message { return new(mumblepb.ServerConfig) }},
	TypeSuggestConfig:          {"SuggestConfig", func() proto.Message { return new(mumblepb.SuggestConfig) }},
	TypePluginDataTransmission: {"PluginDataTransmission", func() proto.Message { return new(mumblepb.PluginDataTransmission) }},
}

// Known reports whether t is a message type this package knows.
func (t MessageType) Known() bool { return int(t) < len(messageTypes) }

func (t MessageType) String() string {
	if t.Known() {
		return messageTypes[t].name
	}
	return fmt.Sprintf("MessageType(%d)", uint16(t))
}

// NewMessage returns a new, empty message of type t, or nil for an unknown
// type.
func NewMessage(t MessageType) proto.Message {
	if !t.Known() {
		return nil
	}
	return messageTypes[t].new()
}

// TypeOf returns the frame type that carries m. ok is false when m is not a
// top-level mumblepb message.
func TypeOf(m proto.Message) (t MessageType, ok bool) {
	switch m.(type) {
	case *mumblepb.Version:
		return TypeVersion, true
	case *mumblepb.UDPTunnel:
		return TypeUDPTunnel, true
	case *mumblepb.Authenticate:
		return TypeAuthenticate, true
	case *mumblepb.Ping:
		return TypePing, true
	case *mumblepb.Reject:
		return TypeReject, true
	case *mumblepb.ServerSync:
		return TypeServerSync, true
	case *mumblepb.ChannelRemove:
		return TypeChannelRemove, true
	case *mumblepb.ChannelState:
		return TypeChannelState, true
	case *mumblepb.UserRemove:
		return TypeUserRemove, true
	case *mumblepb.UserState:
		return TypeUserState, true
	case *mumblepb.BanList:
		return TypeBanList, true
	case *mumblepb.TextMessage:
		return TypeTextMessage, true
	case *mumblepb.PermissionDenied:
		return TypePermissionDenied, true
	case *mumblepb.ACL:
		return TypeACL, true
	case *mumblepb.QueryUsers:
		return TypeQueryUsers, true
	case *mumblepb.CryptSetup:
		return TypeCryptSetup, true
	case *mumblepb.ContextActionModify:
		return TypeContextActionModify, true
	case *mumblepb.ContextAction:
		return TypeContextAction, true
	case *mumblepb.UserList:
		return TypeUserList, true
	case *mumblepb.VoiceTarget:
		return TypeVoiceTarget, true
	case *mumblepb.PermissionQuery:
		return TypePermissionQuery, true
	case *mumblepb.CodecVersion:
		return TypeCodecVersion, true
	case *mumblepb.UserStats:
		return TypeUserStats, true
	case *mumblepb.RequestBlob:
		return TypeRequestBlob, true
	case *mumblepb.ServerConfig:
		return TypeServerConfig, true
	case *mumblepb.SuggestConfig:
		return TypeSuggestConfig, true
	case *mumblepb.PluginDataTransmission:
		return TypePluginDataTransmission, true
	}
	return 0, false
}
