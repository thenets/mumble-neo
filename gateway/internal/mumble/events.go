package mumble

// Event is a single thing that happened on the Mumble connection. The gateway
// consumes a single ordered stream of these and fans them out to browsers, so
// ordering matters and is preserved by Client.Events.
//
// Every event type below is a concrete struct implementing this interface.
type Event interface{ isMumbleEvent() }

// ServerVersion is the server's reply to our Version handshake.
type ServerVersion struct {
	Version uint64 // packed major<<48 | minor<<32 | patch<<16
	Release string
	OS      string
}

func (ServerVersion) isMumbleEvent() {}

// Connected means the handshake finished and our own session is live. It is the
// first event on the stream.
type Connected struct {
	Session      uint32
	MaxBandwidth uint32
	WelcomeText  string
	Permissions  uint64
}

func (Connected) isMumbleEvent() {}

// ChannelUpsert carries the full state of one channel. Mumble uses the same
// message for creation and update, so this event covers both.
type ChannelUpsert struct{ Channel Channel }

func (ChannelUpsert) isMumbleEvent() {}

// ChannelRemoved reports a channel leaving the tree.
type ChannelRemoved struct {
	ChannelID uint32
	Parent    uint32
}

func (ChannelRemoved) isMumbleEvent() {}

// UserUpsert carries the full state of one user, covering both join and update.
type UserUpsert struct{ User User }

func (UserUpsert) isMumbleEvent() {}

// UserRemoved reports a user leaving. Mumble sends it when a user disconnects.
type UserRemoved struct {
	Session uint32
	Actor   uint32
}

func (UserRemoved) isMumbleEvent() {}

// TextMessage is a chat line. Exactly one of Session, ChannelID or TreeID is
// addressed: Session set means a direct whisper, ChannelID set means a channel,
// TreeID set means the channel and all its descendants. Mumble leaves all three
// empty for a server message.
type TextMessage struct {
	Actor    uint32
	Sessions []uint32
	Channels []uint32
	Trees    []uint32
	Message  string
}

func (TextMessage) isMumbleEvent() {}

// PermissionDenied reports a refused action. We do not act on these beyond
// logging, but they are the only signal that a mute or join silently failed.
type PermissionDenied struct {
	Kind      DenyType
	Reason    string
	Name      string
	ChannelID uint32
	Session   uint32
}

func (PermissionDenied) isMumbleEvent() {}

// CryptSetup is the server's UDP crypto nonce. The UDP voice path is not wired
// up yet, so the client records this for the voice phase.
type CryptSetup struct {
	ServerNonce []byte
}

func (CryptSetup) isMumbleEvent() {}

// Disconnected is always the final event on the stream, carrying nil when the
// local side closed the connection deliberately.
type Disconnected struct{ Err error }

func (Disconnected) isMumbleEvent() {}
