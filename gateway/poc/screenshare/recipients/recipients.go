// Package recipients chooses which Mumble sessions a screen-share frame is
// addressed to.
//
// # Why this needs its own package
//
// Mumble's PluginDataTransmission carries an explicit receiverSessions list, and
// murmur forwards a plugin message *only* to the sessions named in it — an empty
// list reaches nobody. There is no broadcast form and no error when a recipient
// has gone away.
//
// That makes every mistake here silent. Addressing the sender, addressing another
// channel, or addressing nobody all look identical from the outside: no frames
// arrive. So the selection rules are pinned by tests rather than left to
// inspection.
package recipients

import "sort"

// Peer is what this package needs to know about a user on the server. It is
// deliberately narrower than the Mumble client's own User type, so the rules
// cannot quietly depend on richer state.
type Peer struct {
	// Session is the Mumble session id, which is what plugin messages address.
	Session uint32
	// Channel is the channel the user currently occupies.
	Channel uint32
	// Connected reports whether the session is live and authenticated.
	Connected bool
}

// Select returns the sessions that should receive a frame from self, who is
// speaking in channel.
//
// The rules, each of which exists to avoid a silent failure:
//
//   - exclude the sender, which would otherwise echo a user's own screen back
//   - include only users in the same channel, since that is the unit Mumble
//     treats voice as private to
//   - exclude disconnected sessions, which are stale roster entries
//   - exclude session 0, which is not a real session
//
// The result is deduplicated and sorted ascending, so it is deterministic and
// depends only on the roster, not on its order.
func Select(peers []Peer, self, channel uint32) []uint32 {
	seen := make(map[uint32]struct{}, len(peers))
	out := make([]uint32, 0, len(peers))

	for _, p := range peers {
		if p.Session == 0 || p.Session == self {
			continue
		}
		if !p.Connected || p.Channel != channel {
			continue
		}
		if _, dup := seen[p.Session]; dup {
			continue
		}
		seen[p.Session] = struct{}{}
		out = append(out, p.Session)
	}

	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// HasRecipients reports whether there is anyone to send to.
//
// Callers should check this. An empty recipient list makes murmur discard the
// message silently, so a sharer with no viewers needs to be told that rather than
// left believing it is transmitting.
func HasRecipients(list []uint32) bool { return len(list) > 0 }
