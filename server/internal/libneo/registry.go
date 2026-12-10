package libneo

import (
	"fmt"
	"runtime/debug"
	"sync"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
)

// Registry maps the int64 handles the C side holds to clients. Handles start
// at 1 and are never reused, so a stale handle fails with ErrBadHandle rather
// than reaching another client. The zero value is ready to use.
type Registry struct {
	mu      sync.Mutex
	next    int64
	clients map[int64]*Client
}

// Add registers c and returns its handle.
func (r *Registry) Add(c *Client) int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.clients == nil {
		r.clients = make(map[int64]*Client)
	}
	r.next++
	r.clients[r.next] = c
	return r.next
}

// Get returns the client with handle h, or nil.
func (r *Registry) Get(h int64) *Client {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.clients[h]
}

// Remove unregisters h and returns its client, or nil when there was none.
// Later Gets of h return nil, so no new call can reach the client while the
// caller closes it.
func (r *Registry) Remove(h int64) *Client {
	r.mu.Lock()
	defer r.mu.Unlock()
	c := r.clients[h]
	delete(r.clients, h)
	return c
}

// Len is the number of live clients.
func (r *Registry) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.clients)
}

// Guard runs one exported function's body. A panic in it is recovered: the
// call returns ErrPanic, and when the client is known it gets an error Log
// event with the panic and the stack.
func Guard[T ~int32 | ~int64](c *Client, fn string, body func() T) (r T) {
	defer func() {
		if p := recover(); p != nil {
			r = ErrPanic
			if c != nil {
				c.PostMessage(EventLog, logEvent(lnpb.LogLevel_LOG_LEVEL_ERROR, "abi",
					fmt.Sprintf("panic in %s: %v\n%s", fn, p, debug.Stack())))
			}
		}
	}()
	return body()
}
