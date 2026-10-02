package mumble

import (
	"math"
	"time"
)

// TCP control-channel message type identifiers.
//
// Mumble does not carry a type tag inside the protobuf messages. Instead every
// control packet is framed as
//
//	uint16 length | varint type | protobuf body
//
// where `type` is a small integer that selects which message the body is. The
// canonical list is the MUMBLE_ALL_TCP_MESSAGES X-macro in
// src/MumbleProtocol.h of mumble-voip/mumble, which numbers the messages from
// zero in declaration order.
//
// These values are NOT the protobuf field numbers of the corresponding messages
// (Version's first field happens to be 1, but Version's type is 0), which is an
// easy and total mistake to make.
const (
	TypeVersion        uint16 = 0
	TypeUDPTunnel      uint16 = 1 // voice tunnelled through the control channel; see tunnel.go
	TypeAuthenticate   uint16 = 2
	TypePing           uint16 = 3
	TypeReject         uint16 = 4
	TypeServerSync     uint16 = 5
	TypeChannelRemove  uint16 = 6
	TypeChannelState   uint16 = 7
	TypeUserRemove     uint16 = 8
	TypeUserState      uint16 = 9
	TypeBanList        uint16 = 10
	TypeTextMessage    uint16 = 11
	TypePermissionDeny uint16 = 12
	TypeACL            uint16 = 13
	TypeQueryUsers     uint16 = 14
	TypeCryptSetup     uint16 = 15
	TypeContextActionM uint16 = 16
	TypeContextAction  uint16 = 17
	TypeUserList       uint16 = 18
	TypeVoiceTarget    uint16 = 19
	TypePermissionQry  uint16 = 20
	TypeCodecVersion   uint16 = 21
	TypeUserStats      uint16 = 22
	TypeRequestBlob    uint16 = 23
	TypeServerConfig   uint16 = 24
	TypeSuggestConfig  uint16 = 25
	TypePluginDataTx   uint16 = 26
)

// UDP voice-channel message type identifiers, from MUMBLE_ALL_UDP_MESSAGES.
// These prefix every unencrypted ping and every encrypted voice packet, in the
// 1.5 protobuf framing.
const (
	UDPTypeAudio uint8 = 0
	UDPTypePing  uint8 = 1
)

// maxControlPacket is the largest frame we will send or accept on the control
// channel. The length prefix is a uint16, so 65535 is the hard ceiling; a longer
// frame means the stream is desynchronised, not that the server is being verbose.
const maxControlPacket = math.MaxUint16

// terminalEventTimeout bounds how long finish waits to hand the final
// Disconnected event to a consumer that has stopped reading.
const terminalEventTimeout = 2 * time.Second
