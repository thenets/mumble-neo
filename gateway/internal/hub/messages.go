package hub

import "encoding/json"

// The control protocol between the browser and the gateway is newline-free JSON
// over a WebSocket, except during the WebRTC handshake where it carries SDP.
//
// Audio deliberately does not appear here. It rides the transport's own frame
// path (RTP today, QUIC datagrams later) precisely so that this channel stays
// low-rate and reliable while audio stays unreliable and fast.

// clientMessage is anything the browser sends.
type clientMessage struct {
	Type string `json:"type"`

	// hello
	Name      string `json:"name,omitempty"`
	Transport string `json:"transport,omitempty"`

	// hello: which server to join. ServerID names a configured entry; the
	// address is only consulted for an arbitrary server, and the password for
	// an arbitrary server or a configured one that stores none.
	ServerID       string `json:"serverId,omitempty"`
	ServerAddress  string `json:"serverAddress,omitempty"`
	ServerPassword string `json:"serverPassword,omitempty"`

	// offer, during the WebRTC handshake
	SDP string `json:"sdp,omitempty"`

	// chat
	ChannelID *uint32 `json:"channelId,omitempty"`
	Message   string  `json:"message,omitempty"`

	// join
	To *uint32 `json:"to,omitempty"`

	// mute, deaf
	Enabled *bool `json:"enabled,omitempty"`

	// ping, for round-trip measurement
	ClientTime int64 `json:"clientTime,omitempty"`
}

// serverMessage is anything the gateway sends.
type serverMessage struct {
	Type string `json:"type"`

	// error
	Message string `json:"message,omitempty"`
	// Code classifies an error the browser must act on rather than just show.
	// "session-replaced": the same user (or, for a guest, the same name)
	// connected again elsewhere; do not reconnect automatically.
	Code string `json:"code,omitempty"`

	// hello: the assigned identity and the snapshot to render first.
	Self     *wireUser     `json:"self,omitempty"`
	Channels []wireChannel `json:"channels,omitempty"`
	Users    []wireUser    `json:"users,omitempty"`

	// answer, during the WebRTC handshake
	SDP string `json:"sdp,omitempty"`

	// welcome: the ICE servers this browser should gather through.
	ICEServers []wireICEServer `json:"iceServers,omitempty"`

	// roster is a full replacement, which is how Mumble's incremental
	// channel/user updates are normalised into something simple to render.
	Roster *rosterUpdate `json:"roster,omitempty"`

	// chat
	From        string  `json:"from,omitempty"`
	FromSession uint32  `json:"fromSession,omitempty"`
	ChannelID   *uint32 `json:"channelId,omitempty"`
	TreeID      *uint32 `json:"treeId,omitempty"`
	ToSession   *uint32 `json:"toSession,omitempty"`
	Text        string  `json:"text,omitempty"`

	// speaking
	Speaking []uint32 `json:"speaking,omitempty"`

	// pong
	ClientTime int64 `json:"clientTime,omitempty"`
	ServerTime int64 `json:"serverTime,omitempty"`

	// stats
	Stats *wireStats `json:"stats,omitempty"`

	// connected announces which transport was negotiated.
	Transport string `json:"transport,omitempty"`

	// welcome echoes back which server we actually connected to, so the UI can
	// show it even when the browser asked for something that resolved elsewhere.
	ServerAddress string `json:"serverAddress,omitempty"`
	ServerName    string `json:"serverName,omitempty"`
}

type rosterUpdate struct {
	Channels []wireChannel `json:"channels"`
	Users    []wireUser    `json:"users"`
	Self     wireUser      `json:"self"`
}

// wireChannel is a Mumble channel in browser-facing form.
type wireChannel struct {
	ID          uint32   `json:"id"`
	Parent      uint32   `json:"parent"`
	Name        string   `json:"name"`
	Description string   `json:"description,omitempty"`
	Position    int32    `json:"position"`
	Temporary   bool     `json:"temporary"`
	MaxUsers    uint32   `json:"maxUsers,omitempty"`
	Links       []uint32 `json:"links,omitempty"`
	Users       int      `json:"users"`
	// Populated when the viewer's own permissions prevent entering.
	CanEnter bool `json:"canEnter"`
}

// wireUser is a Mumble user in browser-facing form. Note there is no texture:
// avatars are rendered from an identicon on the colour of the session, which
// avoids shipping megabytes of user-uploaded PNGs through the gateway.
type wireUser struct {
	Session   uint32 `json:"session"`
	Name      string `json:"name"`
	Channel   uint32 `json:"channel"`
	UserID    uint32 `json:"userId,omitempty"`
	Comment   string `json:"comment,omitempty"`
	Mute      bool   `json:"mute"`
	Deaf      bool   `json:"deaf"`
	SelfMute  bool   `json:"selfMute"`
	SelfDeaf  bool   `json:"selfDeaf"`
	Suppress  bool   `json:"suppress,omitempty"`
	Recording bool   `json:"recording,omitempty"`
	// Talking is transient UI state, driven by audio activity rather than by
	// Mumble. Mumble itself has no such concept, but every voice UI does.
	Talking bool `json:"talking"`
	// Local marks the viewer's own row.
	Local bool `json:"local,omitempty"`
}

type wireStats struct {
	Transport     string `json:"transport"`
	Connected     bool   `json:"connected"`
	PacketsSent   uint64 `json:"packetsSent"`
	PacketsRecv   uint64 `json:"packetsRecv"`
	CandidatePair string `json:"candidatePair,omitempty"`
	MumbleRecv    uint64 `json:"mumbleRecv"`
	MumbleSent    uint64 `json:"mumbleSent"`
	MumbleRTTms   int64  `json:"mumbleRttMs,omitempty"`
}

func encode(v any) ([]byte, error) { return json.Marshal(v) }
