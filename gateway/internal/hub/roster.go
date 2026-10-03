package hub

import (
	"context"
	"errors"
	"sort"
	"time"

	"github.com/mumble-neo/gateway/internal/mumble"
)

// pumpMumbleEvents translates one browser's Mumble event stream into control
// messages for that browser.
//
// A full snapshot is sent on every change rather than a delta. Mumble's updates
// are incremental and partial, and a snapshot is a few kilobytes at most; the
// alternative is a diff protocol that has to be exactly right in the one place
// where a bug is hardest to see.
func (s *Session) pumpMumbleEvents(ctx context.Context) {
	client := s.mumbleClient()
	if client == nil {
		return
	}

	// Coalesce bursts: a channel tree arriving produces dozens of updates, and
	// the browser does not benefit from each one.
	pending := false
	flush := time.NewTimer(time.Hour)
	if !flush.Stop() {
		<-flush.C
	}
	const coalesceWindow = 60 * time.Millisecond

	defer flush.Stop()

	// Only the event stream ends this loop, never Done().
	//
	// They look redundant, because Done() is closed at the end of a session and
	// so is Events(). They are not: finish closes Done() *before* it delivers the
	// terminal Disconnected event, so a select on both has two ready cases and
	// takes whichever the runtime picks. Selecting on Done() therefore throws
	// away the one event that says why the session ended, roughly half the time,
	// and the browser is left with a live websocket, a live peer connection and a
	// silently dead Mumble session. Ranging over Events() cannot lose it, because
	// the channel is closed only after that event has been delivered.
	for {
		select {
		case ev, ok := <-client.Events():
			if !ok {
				return
			}

			switch e := ev.(type) {
			case mumble.Connected:
				s.send(serverMessage{
					Type:          "welcome",
					Self:          s.selfUser(),
					Channels:      s.channels(),
					Users:         s.users(),
					Transport:     s.hub.cfg.Transport,
					ServerName:    s.serverLabel(),
					ServerAddress: s.serverAddr(),
					ICEServers:    s.hub.browserICEServers(s.ID, time.Now()),
				})

			case mumble.TextMessage:
				s.sendText(e)

			case mumble.PermissionDenied:
				s.send(serverMessage{
					Type:    "denied",
					Message: e.Message(),
				})

			case mumble.Disconnected:
				// Any loss of the Mumble session is a failure the browser has to
				// hear about, including a clean one.
				//
				// The obvious reading of "the server closed the connection politely"
				// is that there is nothing to report. That is wrong, and it is
				// invisible in testing: the browser's websocket and peer connection
				// are still up, so it shows a healthy session that can neither
				// transmit nor receive, with a live indicator and no error. Mumble
				// disconnects a session without an error for at least one ordinary
				// reason -- a second client claiming the same name, which the server
				// resolves by dropping the older one -- so a nil error here is the
				// common case rather than the exception.
				//
				// A signed-in user's session replaced by a newer one (another
				// tab, another device) gets its own message and code: the
				// frontend must stop rather than reconnect, which would only
				// take the session back and drop the other tab in turn.
				var removed *mumble.RemovedError
				isRemoved := errors.As(e.Err, &removed)
				s.mu.RLock()
				superseded := s.superseded
				s.mu.RUnlock()
				switch {
				case superseded || (isRemoved && removed.Duplicate()):
					s.hub.log.Info("mumble session replaced by a newer one for the same user",
						"browser", s.ID, "user", s.name, "signed_in", s.identity != nil)
					msg := replacedMessage
					if s.identity == nil {
						// A guest is replaced by anyone joining under the same
						// name through this gateway: murmur sees one address.
						msg = guestReplacedMessage
					}
					s.send(serverMessage{Type: "error", Code: codeReplaced, Message: msg})
				case isRemoved:
					s.fail("%s", capitalise(removed.Error()))
				case e.Err != nil:
					s.fail("mumble connection lost: %v", e.Err)
				default:
					s.fail("mumble connection closed by the server")
				}
				return

			case mumble.UserRemoved:
				// Free their stream straight away rather than waiting for the
				// slot hold to lapse.
				s.mu.RLock()
				slots := s.slots
				s.mu.RUnlock()
				if slots != nil {
					slots.Release(e.Session)
				}
				pending = true

			case mumble.UserUpsert, mumble.ChannelUpsert, mumble.ChannelRemoved:
				pending = true

			default:
				continue
			}

			if pending && !flush.Stop() {
				select {
				case <-flush.C:
				default:
				}
			}
			if pending {
				flush.Reset(coalesceWindow)
			}

		case <-flush.C:
			pending = false
			s.sendRoster()
		}
	}
}

// sendRoster sends the current snapshot.
func (s *Session) sendRoster() {
	self := s.selfUser()
	if self == nil {
		return
	}
	s.send(serverMessage{
		Type: "roster",
		Roster: &rosterUpdate{
			Channels: s.channels(),
			Users:    s.users(),
			Self:     *self,
		},
	})
}

// sendText forwards a chat message, resolving the sender's name from our own
// roster so the browser does not have to.
func (s *Session) sendText(e mumble.TextMessage) {
	msg := serverMessage{Type: "chat", Text: e.Message, FromSession: e.Actor}
	if u, ok := s.userBySession(e.Actor); ok {
		msg.From = u.Name
	}
	if len(e.Channels) > 0 {
		id := e.Channels[0]
		msg.ChannelID = &id
	}
	if len(e.Trees) > 0 {
		id := e.Trees[0]
		msg.TreeID = &id
	}
	if len(e.Sessions) > 0 {
		id := e.Sessions[0]
		msg.ToSession = &id
	}
	s.send(msg)
}

func (s *Session) userBySession(session uint32) (mumble.User, bool) {
	client := s.mumbleClient()
	if client == nil {
		return mumble.User{}, false
	}
	return client.UserBySession(session)
}

func (s *Session) selfUser() *wireUser {
	client := s.mumbleClient()
	if client == nil {
		return nil
	}
	me := client.Self()
	if me.Session == 0 {
		return nil
	}
	u := toWireUser(me, false)
	u.Local = true
	u.Talking = s.isTalking(me.Session)
	return &u
}

// channels projects the channel tree, annotated with occupancy.
func (s *Session) channels() []wireChannel {
	client := s.mumbleClient()
	if client == nil {
		return nil
	}

	users := client.Users()
	counts := map[uint32]int{}
	for _, u := range users {
		counts[u.ChannelID]++
	}

	// See mumble.Client.Permissions: the root mask is the best we have, since
	// per-channel ACL messages are not parsed yet.
	canEnter := client.CanEnter(0)
	out := make([]wireChannel, 0, 16)
	for _, ch := range client.Channels() {
		out = append(out, wireChannel{
			ID:          ch.ID,
			Parent:      ch.Parent,
			Name:        ch.Name,
			Description: ch.Description,
			Position:    ch.Position,
			Temporary:   ch.Temporary,
			MaxUsers:    ch.MaxUsers,
			Links:       ch.Links,
			Users:       counts[ch.ID],
			CanEnter:    canEnter,
		})
	}
	return out
}

func (s *Session) users() []wireUser {
	client := s.mumbleClient()
	if client == nil {
		return nil
	}
	self := client.Self().Session

	out := make([]wireUser, 0, 16)
	for _, u := range client.Users() {
		w := toWireUser(u, false)
		w.Local = u.Session == self
		w.Talking = s.isTalking(u.Session)
		out = append(out, w)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func toWireUser(u mumble.User, local bool) wireUser {
	return wireUser{
		Session:   u.Session,
		Name:      u.Name,
		Channel:   u.ChannelID,
		UserID:    u.UserID,
		Comment:   u.Comment,
		Mute:      u.Mute,
		Deaf:      u.Deaf,
		SelfMute:  u.SelfMute,
		SelfDeaf:  u.SelfDeaf,
		Suppress:  u.Suppress,
		Recording: u.Recording,
		Local:     local,
	}
}

// isTalking reports whether a session sent audio recently. Mumble has no such
// concept, so it is inferred here from audio activity and kept only briefly.
func (s *Session) isTalking(session uint32) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	last, ok := s.talking[session]
	return ok && time.Since(last) < talkingWindow
}

// talkingWindow is how long a speaker stays lit after their last frame. It must
// cover a couple of frame intervals so a single dropped packet does not make the
// indicator flicker, without being so long that it lies about who is talking.
const talkingWindow = 300 * time.Millisecond

// markTalking records audio activity for the roster indicator.
func (s *Session) markTalking(session uint32) {
	s.mu.Lock()
	s.talking[session] = time.Now()
	s.mu.Unlock()
}

// maybeSendSpeaking pushes the currently-lit speakers at a human rate. Sending
// this per audio frame would be 50 messages a second of pure UI state.
func (s *Session) maybeSendTalking() {
	now := time.Now()
	s.mu.Lock()
	if now.Sub(s.lastTalkingPush) < talkingPushInterval {
		s.mu.Unlock()
		return
	}
	s.lastTalkingPush = now

	active := make([]uint32, 0, len(s.talking))
	for session, last := range s.talking {
		if now.Sub(last) < talkingWindow {
			active = append(active, session)
		} else {
			// Expire so the map does not grow without bound over a long session.
			delete(s.talking, session)
		}
	}
	s.mu.Unlock()

	sort.Slice(active, func(i, j int) bool { return active[i] < active[j] })
	s.send(serverMessage{Type: "talking", Speaking: active})
}

// talkingPushInterval bounds how often the speaking indicator is sent.
const talkingPushInterval = 150 * time.Millisecond
