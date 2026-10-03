package mumble

import (
	"fmt"

	"time"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// handle decodes one control message, updates the roster, and emits the
// corresponding event. Unknown types are ignored rather than fatal: Mumble
// defines more messages than this client implements, and a server may send any
// of them.
func (c *Client) handle(typ uint16, body []byte) error {
	switch typ {
	case TypeChannelState:
		return c.handleChannelState(body)
	case TypeChannelRemove:
		return c.handleChannelRemove(body)
	case TypeUserState:
		return c.handleUserState(body)
	case TypeUserRemove:
		return c.handleUserRemove(body)
	case TypeTextMessage:
		return c.handleTextMessage(body)
	case TypePermissionDeny:
		return c.handlePermissionDenied(body)
	case TypeCryptSetup:
		return c.handleCryptSetup(body)
	case TypeUDPTunnel:
		return c.handleUDPTunnel(body)
	case TypePluginDataTx:
		return c.handlePluginMessage(body)
	case TypePing:
		// The server pings every few seconds whether or not anyone is talking.
		// That arrival is the only reliable liveness signal on this channel: a
		// severed relay leaves both sockets intact, so nothing else notices.
		c.lastServerPing.Store(time.Now().UnixNano())
		return nil
	case TypeVersion, TypeServerSync, TypeReject:
		// Expected only during the handshake, which routes frames here only
		// for pre-ServerSync messages.
		return nil
	default:
		return nil
	}
}

func (c *Client) handleChannelState(body []byte) error {
	var m MumbleProto.ChannelState
	if err := proto.Unmarshal(body, &m); err != nil {
		return fmt.Errorf("decode channel state: %w", err)
	}

	ch := Channel{
		ID:          m.GetChannelId(),
		Parent:      m.GetParent(),
		Name:        m.GetName(),
		Description: m.GetDescription(),
		Position:    m.GetPosition(),
		Temporary:   m.GetTemporary(),
		MaxUsers:    m.GetMaxUsers(),
		Links:       m.GetLinks(),
	}

	c.stateMu.Lock()
	if existing, ok := c.channels[ch.ID]; ok {
		// Mumble sends incremental updates: absent fields mean "unchanged".
		// Reconstruct from the existing entry rather than treating absence as
		// a zero value, otherwise a description-only update would blank the
		// channel name.
		if m.Name == nil {
			ch.Name = existing.Name
		}
		if m.Description == nil && len(m.DescriptionHash) == 0 {
			ch.Description = existing.Description
		}
		if m.Parent == nil {
			ch.Parent = existing.Parent
		}
	}
	// The root channel is reported as absent by some server versions; make
	// sure it always exists so the tree has a root to hang off.
	if ch.ID == 0 {
		c.channels[0] = Channel{ID: 0, Name: "Root"}
	}
	c.channels[ch.ID] = ch
	c.stateMu.Unlock()

	c.emit(ChannelUpsert{Channel: ch})
	return nil
}

func (c *Client) handleChannelRemove(body []byte) error {
	var m MumbleProto.ChannelRemove
	if err := proto.Unmarshal(body, &m); err != nil {
		return fmt.Errorf("decode channel remove: %w", err)
	}
	c.stateMu.Lock()
	existing, existed := c.channels[m.GetChannelId()]
	delete(c.channels, m.GetChannelId())
	c.stateMu.Unlock()

	if existed {
		c.emit(ChannelRemoved{ChannelID: m.GetChannelId(), Parent: existing.Parent})
	}
	return nil
}

func (c *Client) handleUserState(body []byte) error {
	var m MumbleProto.UserState
	if err := proto.Unmarshal(body, &m); err != nil {
		return fmt.Errorf("decode user state: %w", err)
	}

	session := m.GetSession()
	if session == 0 {
		// A UserState with no session is our own state reflected back after we
		// change something (mute, channel, ...). Nothing to record.
		return nil
	}

	c.stateMu.Lock()
	u, existed := c.users[session]
	if !existed {
		// New user. Seed from the message, which is complete for a join.
		u = User{Session: session}
	} else if c.byName[u.Name] != 0 && c.byName[u.Name] != session {
		delete(c.byName, u.Name)
	}

	// Every field is optional and murmur sends incremental updates, so only
	// overwrite what this message actually carries.
	if m.Name != nil {
		u.Name = m.GetName()
	}
	if m.UserId != nil {
		// Murmur omits user_id for an unregistered user, and sends -1 (as
		// uint32) when a user is unregistered while connected.
		u.UserID = m.GetUserId()
		u.Registered = u.UserID != 0xFFFFFFFF
		if !u.Registered {
			u.UserID = 0
		}
	}
	if m.Hash != nil {
		u.CertHash = m.GetHash()
	}
	if m.ChannelId != nil {
		u.ChannelID = m.GetChannelId()
	}
	if m.Mute != nil {
		u.Mute = m.GetMute()
	}
	if m.Deaf != nil {
		u.Deaf = m.GetDeaf()
	}
	if m.SelfMute != nil {
		u.SelfMute = m.GetSelfMute()
	}
	if m.SelfDeaf != nil {
		u.SelfDeaf = m.GetSelfDeaf()
	}
	if m.Suppress != nil {
		u.Suppress = m.GetSuppress()
	}
	if m.Recording != nil {
		u.Recording = m.GetRecording()
	}
	if m.PrioritySpeaker != nil {
		u.PrioritySpeaker = m.GetPrioritySpeaker()
	}
	if m.Comment != nil {
		u.Comment = m.GetComment()
	}
	if m.PluginIdentity != nil {
		u.PluginIdentity = m.GetPluginIdentity()
	}
	if len(m.Texture) > 0 {
		u.Texture = m.Texture
	}
	if len(m.ListeningChannelAdd) > 0 {
		u.ListeningChannels = addChannels(u.ListeningChannels, m.GetListeningChannelAdd())
	}
	if len(m.ListeningChannelRemove) > 0 {
		u.ListeningChannels = removeChannels(u.ListeningChannels, m.GetListeningChannelRemove())
	}

	c.users[session] = u
	if u.Name != "" {
		c.byName[u.Name] = session
	}
	c.stateMu.Unlock()

	c.emit(UserUpsert{User: u})
	return nil
}

func (c *Client) handleUserRemove(body []byte) error {
	var m MumbleProto.UserRemove
	if err := proto.Unmarshal(body, &m); err != nil {
		return fmt.Errorf("decode user remove: %w", err)
	}
	// A UserRemove naming our own session is the server telling us why it is
	// about to close the connection: a kick, a ban, or murmur dropping this
	// session because the same user (the same certificate, or the same name
	// from the same address) connected again. The socket closes right after,
	// and without remembering this the only thing left to report is "EOF".
	c.stateMu.RLock()
	own := c.self.Session != 0 && m.GetSession() == c.self.Session
	c.stateMu.RUnlock()
	if own {
		c.removed.Store(&RemovedError{Reason: m.GetReason(), Actor: m.GetActor(), Ban: m.GetBan()})
	}
	c.dropUser(m.GetSession())
	return nil
}

func (c *Client) handleTextMessage(body []byte) error {
	var m MumbleProto.TextMessage
	if err := proto.Unmarshal(body, &m); err != nil {
		return fmt.Errorf("decode text message: %w", err)
	}
	c.emit(TextMessage{
		Actor:    m.GetActor(),
		Sessions: m.GetSession(),
		Channels: m.GetChannelId(),
		Trees:    m.GetTreeId(),
		Message:  m.GetMessage(),
	})
	return nil
}

func (c *Client) handlePermissionDenied(body []byte) error {
	var m MumbleProto.PermissionDenied
	if err := proto.Unmarshal(body, &m); err != nil {
		return fmt.Errorf("decode permission denied: %w", err)
	}
	d := PermissionDenied{
		Kind:       DenyType(m.GetType()),
		Reason:     m.GetReason(),
		Name:       m.GetName(),
		ChannelID:  m.GetChannelId(),
		Session:    m.GetSession(),
		Permission: uint64(m.GetPermission()),
	}
	if m.ChannelId != nil {
		c.stateMu.RLock()
		d.ChannelName = c.channels[m.GetChannelId()].Name
		c.stateMu.RUnlock()
	}
	c.emit(d)
	return nil
}

// handleCryptSetup applies the server's UDP crypto message.
//
// Semantics verified against Mumble's own client (MainWindow::msgCryptSetup in
// src/mumble/Messages.cpp) and against Server::msgAuthenticate, which is where
// the first form comes from:
//
//   - key + client_nonce + server_nonce: the initial handshake. The server has
//     generated fresh key material and offers it; we encrypt with the field it
//     calls client_nonce (the IV it decrypts with) and decrypt with the one it
//     calls server_nonce.
//   - server_nonce only: the server has lost track of our key and is resyncing
//     our decrypt direction.
//   - nothing set: the server is asking us to resend our encrypt nonce so it
//     can resync its decrypt direction.
func (c *Client) handleCryptSetup(body []byte) error {
	var m MumbleProto.CryptSetup
	if err := proto.Unmarshal(body, &m); err != nil {
		return fmt.Errorf("decode crypt setup: %w", err)
	}

	switch {
	case len(m.Key) > 0 && len(m.ClientNonce) > 0 && len(m.ServerNonce) > 0:
		c.storeCryptMaterial(cryptMaterial{
			key:       append([]byte(nil), m.Key...),
			encrypt:   append([]byte(nil), m.ClientNonce...),
			decrypt:   append([]byte(nil), m.ServerNonce...),
			haveSetup: true,
		})
		c.cfg.Log.Debug("received udp crypt material from server")

	case len(m.ServerNonce) > 0:
		if err := c.applyDecryptNonce(m.ServerNonce); err != nil {
			c.cfg.Log.Debug("could not apply server nonce resync", "error", err)
		}

	default:
		// The server wants our current encrypt nonce. Reply with just that, so
		// it can realign its decrypt side.
		c.stateMu.RLock()
		vs := c.voice
		c.stateMu.RUnlock()
		if vs == nil {
			return nil
		}
		vstate, ok := vs.(*voiceState)
		if !ok {
			return nil
		}
		state := vstate.crypt.Load()
		if state == nil {
			return nil
		}
		if err := c.cc.send(TypeCryptSetup, &MumbleProto.CryptSetup{
			ClientNonce: state.EncryptNonce(),
		}); err != nil {
			return fmt.Errorf("reply to crypt setup: %w", err)
		}
	}
	return nil
}

func (c *Client) dropUser(session uint32) {
	c.stateMu.Lock()
	u, existed := c.users[session]
	if existed {
		if c.byName[u.Name] == session {
			delete(c.byName, u.Name)
		}
		delete(c.users, session)
	}
	c.stateMu.Unlock()

	if existed {
		c.emit(UserRemoved{Session: session})
	}
}

// addChannels merges two channel id sets, preserving order and dropping
// duplicates.
func addChannels(existing, add []uint32) []uint32 {
	seen := make(map[uint32]struct{}, len(existing)+len(add))
	out := make([]uint32, 0, len(existing)+len(add))
	for _, id := range append(append([]uint32{}, existing...), add...) {
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func removeChannels(existing, remove []uint32) []uint32 {
	drop := make(map[uint32]struct{}, len(remove))
	for _, id := range remove {
		drop[id] = struct{}{}
	}
	out := make([]uint32, 0, len(existing))
	for _, id := range existing {
		if _, gone := drop[id]; !gone {
			out = append(out, id)
		}
	}
	return out
}
