package libneo

import (
	"fmt"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
)

// The single ordered dispatcher: every on_event call of a client comes from
// its one goroutine, in the order the events were queued, through a queue
// of EventQueueSize. Two ways in:
//
//   - Post (STATS, LOG, BLOB progress): never blocks; a full queue drops
//     the event and counts it, and the dispatcher reports the count once the
//     queue drains.
//   - postWait (STATUS, SERVER_MESSAGE, the last BLOB event of a transfer):
//     these must not be lost (a dropped ServerMessage would corrupt the
//     app's roster), so the producer waits for room. The producers are the
//     network goroutines, so a slow app pushes back on the control stream,
//     never on itself. It gives up when the client closes or stop is done.

type event struct {
	kind    int32
	payload []byte
}

// Post queues one event for the dispatcher. It never blocks: when the queue
// is full the event is dropped and counted. It reports whether the event was
// queued.
func (c *Client) Post(kind int32, payload []byte) bool {
	c.closeMu.RLock()
	defer c.closeMu.RUnlock()
	if c.closed {
		return false
	}
	select {
	case c.queue <- event{kind, payload}:
		return true
	default:
		c.dropped.Add(1)
		return false
	}
}

// PostMessage marshals m and queues it as an event of the given kind.
func (c *Client) PostMessage(kind int32, m proto.Message) bool {
	b, err := proto.Marshal(m)
	if err != nil {
		return false
	}
	return c.Post(kind, b)
}

// postWait queues an event that must not be dropped, waiting for room in
// the queue until the client closes or stop is closed (nil: only the
// client's close). It reports whether the event was queued.
//
// It holds the read side of closeMu while it waits; Close closes c.closing
// before taking the write side, which releases every waiter first.
func (c *Client) postWait(stop <-chan struct{}, kind int32, payload []byte) bool {
	c.closeMu.RLock()
	defer c.closeMu.RUnlock()
	if c.closed {
		return false
	}
	ev := event{kind, payload}
	select {
	case c.queue <- ev:
		return true
	default:
	}
	select {
	case c.queue <- ev:
		return true
	case <-c.closing:
		return false
	case <-stop:
		return false
	}
}

// postWaitMessage marshals m and queues it with postWait.
func (c *Client) postWaitMessage(stop <-chan struct{}, kind int32, m proto.Message) bool {
	b, err := proto.Marshal(m)
	if err != nil {
		return false
	}
	return c.postWait(stop, kind, b)
}

// EventsDropped is how many events the full queue has refused so far.
func (c *Client) EventsDropped() uint64 { return c.dropped.Load() }

// SetLogLevel changes the lowest level of Log events delivered.
func (c *Client) SetLogLevel(level int32) error {
	if _, ok := lnpb.LogLevel_name[level]; !ok || level == int32(lnpb.LogLevel_LOG_LEVEL_UNSPECIFIED) {
		return fmt.Errorf("libneo: log level %d", level)
	}
	c.logLevel.Store(level)
	return nil
}

// Logf queues a Log event when level is at or above the client's log level.
func (c *Client) Logf(level lnpb.LogLevel, subsystem, format string, args ...any) {
	if int32(level) < c.logLevel.Load() {
		return
	}
	c.PostMessage(EventLog, logEvent(level, subsystem, fmt.Sprintf(format, args...)))
}

// DebugEcho queues a Log event "echo: text" whatever the log level: the
// hello app and the tests use it to see a round trip through the dispatcher.
func (c *Client) DebugEcho(text string) bool {
	return c.PostMessage(EventLog, logEvent(lnpb.LogLevel_LOG_LEVEL_INFO, "abi", "echo: "+text))
}

func logEvent(level lnpb.LogLevel, subsystem, msg string) *lnpb.Log {
	return &lnpb.Log{Level: level, Subsystem: subsystem, Message: msg, TimeUnixUs: time.Now().UnixMicro()}
}

// dispatch delivers queued events in order until Close.
func (c *Client) dispatch() {
	defer close(c.done)
	var reported uint64
	for ev := range c.queue {
		c.deliver(ev)
		if d := c.dropped.Load(); d != reported && len(c.queue) == 0 {
			// The queue has drained: say how many events were lost, straight
			// from here (a queued Log could be dropped too).
			reported = d
			if b, err := proto.Marshal(logEvent(lnpb.LogLevel_LOG_LEVEL_WARN, "abi",
				fmt.Sprintf("event queue was full: %d event(s) dropped so far", d))); err == nil {
				c.deliver(event{EventLog, b})
			}
		}
	}
}

func (c *Client) deliver(ev event) {
	if !c.enter() {
		return
	}
	defer c.inflight.Done()
	defer func() {
		// A panic on the Go side of a callback must not kill the dispatcher
		// (a panic in C code is not recoverable anyway).
		_ = recover()
	}()
	c.sink.Event(ev.kind, ev.payload)
}
