package voice

import "github.com/mumble-neo/server/internal/model"

// Wave 1 (agent 5: voice) owns this file.

// Route parses one c->s voice datagram body from session from (datagram or
// fallback stream), applies the bandwidth bucket, rewrites it into an s->c
// body per recipient (wire.AppendRelay with a pooled buffer) and hands it to
// each Route's Sink. Target 31 echoes to the sender with ContextLoopback.
func (r *Router) Route(from model.SessionID, body []byte) error {
	return ErrUnimplemented
}

// Stats returns the cumulative counters.
func (r *Router) Stats() Stats { return Stats{} }
