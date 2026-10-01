package mumble

// Channel is a Mumble channel as seen by this client.
type Channel struct {
	ID          uint32
	Parent      uint32
	Name        string
	Description string
	Links       []uint32
	// Position orders siblings; Mumble defaults it to zero and the client is
	// expected to sort by it.
	Position  int32
	Temporary bool
	MaxUsers  uint32
	// DescriptionHash is set instead of Description when the description is
	// 128 bytes or longer, in which case only the hash travels.
	DescriptionHash []byte
}

// User is a connected Mumble user as seen by this client.
type User struct {
	Session uint32
	Name    string
	UserID  uint32
	// ChannelID is the channel the user currently occupies.
	ChannelID uint32
	// ListeningChannels are extra channels the user is subscribed to.
	ListeningChannels []uint32
	Mute              bool
	Deaf              bool
	SelfMute          bool
	SelfDeaf          bool
	Suppress          bool
	Recording         bool
	PrioritySpeaker   bool
	Comment           string
	PluginIdentity    string
	// Texture is a raw PNG the user chose. The PoC ignores it; the reference
	// clients ship it verbatim.
	Texture []byte
}
