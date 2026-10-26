// Package netimpair puts a bad network between a test client and the server,
// on purpose.
//
// Everything else in this repository runs over loopback, where nothing is ever
// lost, reordered or delayed. That is the friendliest possible network and it
// hides the class of bug that only appears in the field: voice rides QUIC
// datagrams, which are never retransmitted, so receivers have to tolerate gaps
// and out-of-order arrival without wedging, while the control stream has to
// survive QUIC's own loss recovery and an idle link has to time out.
//
// This proxy is what closes that gap. It relays both transports on one port,
// as the server listens: UDP carries the whole WebTransport session (QUIC
// packets are relayed byte for byte; the proxy cannot read them and does not
// try), TCP carries the HTTPS side (/api/v1/info, the page).
//
// Only UDP is dropped, in both directions. Dropping a QUIC packet is honest
// loss: datagram frames in it are gone, stream frames are retransmitted by
// QUIC. TCP loss cannot be simulated without lying about the connection: the
// stack retransmits, so a "dropped" segment turns into delay rather than loss,
// and a test asserting on it would be asserting on the proxy. TCP gets latency
// and jitter, which it can carry honestly.
package netimpair

import (
	"container/heap"
	"fmt"
	"io"
	"math"
	"math/rand"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// maxUDPPacket is the relay's read buffer: the largest UDP payload. QUIC
// keeps packets near 1200-1500 bytes, but path MTU discovery may probe larger
// on loopback, and truncating a probe would look like loss to QUIC for a
// reason no real network has.
const maxUDPPacket = 64 << 10

// delayer holds packets until their due time.
//
// This exists because the obvious implementation cannot produce reordering at
// all. Sleeping inside the read loop serialises the link: packet N+1 is not even
// read until packet N has finished waiting, so nothing can overtake anything and
// "jitter" silently becomes "variable delay". A real link has packets in flight
// independently, which is exactly the condition that makes a receiver's sequence
// tracking matter.
//
// The queue is bounded because a real one is. Once it is full the link drops,
// which is how congestion actually behaves and is more honest than growing
// without limit and pretending the latency was the only cost.
type delayer struct {
	mu      sync.Mutex
	pending packetQueue
	wake    chan struct{}
	closed  bool
	dropped uint64
	held    uint64
}

// maxHeld bounds the queue. Deep enough that a 300ms link at 50 packets a second
// never fills, shallow enough that a stalled link does not accumulate forever.
const maxHeld = 512

func newDelayer() *delayer {
	d := &delayer{wake: make(chan struct{}, 1)}
	go d.run()
	return d
}

// enqueue schedules fn to run at or after due.
func (d *delayer) enqueue(due time.Time, fn func()) {
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return
	}
	if d.pending.Len() >= maxHeld {
		d.dropped++
		d.mu.Unlock()
		return
	}
	heap.Push(&d.pending, heldPacket{due: due, fn: fn})
	d.held++
	d.mu.Unlock()

	// Nudge the timer. Non-blocking, because a pending nudge already covers it.
	select {
	case d.wake <- struct{}{}:
	default:
	}
}

func (d *delayer) run() {
	for {
		d.mu.Lock()
		if d.closed {
			d.mu.Unlock()
			return
		}
		if d.pending.Len() == 0 {
			d.mu.Unlock()
			select {
			case <-d.wake:
			case <-time.After(50 * time.Millisecond):
			}
			continue
		}
		next := d.pending[0].due
		wait := time.Until(next)
		if wait > 0 {
			d.mu.Unlock()
			select {
			case <-d.wake:
			case <-time.After(wait):
			}
			continue
		}
		pkt := heap.Pop(&d.pending).(heldPacket)
		d.mu.Unlock()
		pkt.fn()
	}
}

// stats reports how many packets were held and how many were dropped for want of
// room.
func (d *delayer) stats() (held, dropped uint64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.held, d.dropped
}

func (d *delayer) close() {
	d.mu.Lock()
	d.closed = true
	d.mu.Unlock()
}

// heldPacket is one scheduled write.
type heldPacket struct {
	due time.Time
	fn  func()
}

type packetQueue []heldPacket

func (q packetQueue) Len() int { return len(q) }
func (q packetQueue) Less(i, j int) bool {
	return q[i].due.Before(q[j].due)
}
func (q packetQueue) Swap(i, j int) { q[i], q[j] = q[j], q[i] }
func (q *packetQueue) Push(x any)   { *q = append(*q, x.(heldPacket)) }
func (q *packetQueue) Pop() any {
	old := *q
	n := len(old)
	item := old[n-1]
	*q = old[:n-1]
	return item
}

// Config is the impairment to apply.
//
// A zero Config is a plain relay, which is what a test uses to prove the proxy
// itself is not the cause of a failure it later reports.
type Config struct {
	// Latency is the base one-way delay, applied in both directions.
	Latency time.Duration
	// Jitter varies each packet's delay by up to +/- this much. It also produces
	// reordering, which is the point: a packet that overtakes its predecessor is
	// the case the nonce window has to survive.
	Jitter time.Duration
	// Loss is the fraction of UDP packets to drop, from 0 to 1, applied
	// independently in each direction.
	Loss float64

	// Bandwidth caps UDP throughput in bytes per second. Zero means unlimited.
	// Implemented by delaying rather than shaping, which is fine for a test that
	// wants to see the path degrade but is not a real shaper.
	Bandwidth int
}

// Stats counts what the proxy did, so a test can assert the impairment actually
// applied rather than assuming it did.
type Stats struct {
	// UDPPassed and UDPDropped count packets forwarded to and withheld from the
	// server, and vice versa.
	UDPPassed, UDPDropped uint64
	// UDPReordered counts packets delivered after a later packet of the same
	// direction, which is what jitter is supposed to produce.
	UDPReordered uint64
	// TCPToServer and TCPToClient count control bytes relayed each way.
	TCPToServer uint64
	TCPToClient uint64
	// QueueDropped counts packets withheld because the delay queue was full,
	// which is congestion rather than the configured loss rate.
	QueueDropped uint64
	// Severed records that the link was cut, after which nothing is forwarded.
	Severed bool
}

// Proxy is a relay with configurable impairments.
type Proxy struct {
	// Addr is the host:port to point a client at, carrying both TCP and UDP just
	// like the server's port does.
	Addr string

	target string
	cfg    Config

	// rndMu guards rnd. math/rand's Rand is not safe for concurrent use, and the
	// relay draws from it on every connection goroutine at once.
	rndMu sync.Mutex
	rnd   *rand.Rand

	tcpLn net.Listener
	udpLn *net.UDPConn
	// UDP goes through a queue so packets are genuinely in flight at the same
	// time. TCP does not need one: a reliable ordered stream cannot reorder, and
	// sleeping in its read loop models that correctly.
	udp *delayer

	udpPassed    atomic.Uint64
	udpDropped   atomic.Uint64
	udpReordered atomic.Uint64
	tcpToServer  atomic.Uint64
	tcpToClient  atomic.Uint64

	// up and down number packets per direction so delivery can tell when one
	// overtook another.
	up, down orderTracker

	mu     sync.Mutex
	closed bool
	cut    bool

	wg sync.WaitGroup
}

// orderTracker numbers packets as they enter the queue and counts the ones
// that leave it behind a later one.
type orderTracker struct {
	next      atomic.Uint64
	mu        sync.Mutex
	delivered uint64
}

func (o *orderTracker) take() uint64 { return o.next.Add(1) }

// deliver reports whether packet n is out of order.
func (o *orderTracker) deliver(n uint64) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if n < o.delivered {
		return true
	}
	o.delivered = n
	return false
}

// Start puts a proxy in front of target, the server's host:port (TCP and
// UDP).
//
// The port is chosen by the kernel. The proxy stops when the test finishes.
func Start(t testing.TB, target string, cfg Config) *Proxy {
	t.Helper()

	// TCP and UDP share the port number; the kernel picks the TCP one, and a
	// busy UDP twin is rare enough that a few retries cover it.
	var (
		tcpLn net.Listener
		udpLn *net.UDPConn
		err   error
	)
	for attempt := 0; attempt < 10; attempt++ {
		tcpLn, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("netimpair: listen tcp: %v", err)
		}
		udpAddr := &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: tcpLn.Addr().(*net.TCPAddr).Port}
		udpLn, err = net.ListenUDP("udp", udpAddr)
		if err == nil {
			break
		}
		tcpLn.Close()
	}
	if err != nil {
		t.Fatalf("netimpair: listen udp: %v", err)
	}

	p := &Proxy{
		Addr:   tcpLn.Addr().String(),
		target: target,
		cfg:    cfg,
		// A fixed seed so a failing run can be reproduced: "5% loss" that
		// sometimes drops nothing is not a test, it is a coin flip.
		rnd:   rand.New(rand.NewSource(1)),
		tcpLn: tcpLn,
		udpLn: udpLn,
		udp:   newDelayer(),
	}

	t.Cleanup(p.Close)

	p.wg.Add(2)
	go p.acceptTCP()
	go p.relayUDP()
	return p
}

// Stats reports what the proxy has done.
func (p *Proxy) Stats() Stats {
	p.mu.Lock()
	severed := p.cut
	p.mu.Unlock()
	_, queueDropped := p.udp.stats()
	return Stats{
		UDPPassed:    p.udpPassed.Load(),
		UDPDropped:   p.udpDropped.Load(),
		UDPReordered: p.udpReordered.Load(),
		TCPToServer:  p.tcpToServer.Load(),
		TCPToClient:  p.tcpToClient.Load(),
		QueueDropped: queueDropped,
		Severed:      severed,
	}
}

// Cut stops forwarding, without closing the sockets.
//
// This is what a link going away looks like to the endpoints: no FIN, no RST, and
// a path that has simply stopped carrying anything. A client waiting on a read
// is left waiting, which is the case worth testing -- an endpoint that only
// notices a dead peer when it tries to write would look healthy right up until
// someone spoke. QUIC notices through its idle timeout. Packets already in the
// delay queue are dropped too.
func (p *Proxy) Cut() {
	p.mu.Lock()
	p.cut = true
	p.mu.Unlock()
}

// Restore undoes Cut. A QUIC connection that has not hit its idle timeout yet
// resumes as if the link had only been lossy.
func (p *Proxy) Restore() {
	p.mu.Lock()
	p.cut = false
	p.mu.Unlock()
}

func (p *Proxy) isCut() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cut || p.closed
}

// Close shuts the proxy down.
func (p *Proxy) Close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.mu.Unlock()

	p.tcpLn.Close()
	p.udpLn.Close()
	p.udp.close()
	p.wg.Wait()
}

// delay returns how long a packet should be held, drawn from the configured
// distribution. Jitter is symmetric around zero and clamped at zero, so a link
// never delivers a packet before it was sent.
func (p *Proxy) delay() time.Duration {
	d := p.cfg.Latency
	if p.cfg.Jitter <= 0 {
		return d
	}
	span := float64(p.cfg.Jitter)
	d += time.Duration((p.float64()*2 - 1) * span)
	if d < 0 {
		return 0
	}
	return d
}

// float64 draws from the shared generator under the lock.
func (p *Proxy) float64() float64 {
	p.rndMu.Lock()
	defer p.rndMu.Unlock()
	return p.rnd.Float64()
}

// shouldDrop decides whether a UDP packet is withheld.
func (p *Proxy) shouldDrop() bool {
	if p.cfg.Loss <= 0 {
		return false
	}
	if p.cfg.Loss >= 1 {
		return true
	}
	return p.float64() < p.cfg.Loss
}

// bandwidthDelay is the extra delay needed to hold a packet to a byte rate.
func (p *Proxy) bandwidthDelay(size int) time.Duration {
	if p.cfg.Bandwidth <= 0 {
		return 0
	}
	return time.Duration(float64(size) / float64(p.cfg.Bandwidth) * float64(time.Second))
}

func (p *Proxy) acceptTCP() {
	defer p.wg.Done()
	for {
		conn, err := p.tcpLn.Accept()
		if err != nil {
			return
		}
		p.wg.Add(1)
		go p.handleTCP(conn)
	}
}

// handleTCP dials the real server for one client and relays both directions.
func (p *Proxy) handleTCP(client net.Conn) {
	defer p.wg.Done()
	defer client.Close()

	upstream, err := net.Dial("tcp", p.target)
	if err != nil {
		return
	}
	defer upstream.Close()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		p.relay(upstream, client, &p.tcpToServer)
		// Closing this half is what eventually unblocks the other direction, so
		// a client that hangs up does not leave a goroutine reading forever.
		upstream.Close()
	}()
	go func() {
		defer wg.Done()
		p.relay(client, upstream, &p.tcpToClient)
	}()
	wg.Wait()
}

// relay copies one direction, delaying each chunk.
func (p *Proxy) relay(dst io.Writer, src io.Reader, counter *atomic.Uint64) {
	buf := make([]byte, 32*1024)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			if !p.isCut() {
				if d := p.delay(); d > 0 {
					time.Sleep(d)
				}
				// Counted before the write: once the far end has the bytes,
				// Stats must already include them.
				counter.Add(uint64(n))
				//nolint:errcheck // a failed write means the far end is gone, and
				// the read loop will notice on its next pass.
				_, _ = dst.Write(buf[:n])
			} else {
				time.Sleep(20 * time.Millisecond)
			}
		}
		if err != nil {
			return
		}
	}
}

// udpFlow is one client's QUIC path through the proxy.
//
// Each flow gets its own socket towards the server, which is what makes the
// reverse direction work at all. QUIC packets are encrypted and connection IDs
// change, so the proxy cannot tell which client an inbound packet belongs to.
// Giving every client its own upstream port means the answer is structural --
// a packet arriving on flow N's socket is flow N's.
//
// A single shared upstream socket, which is the obvious implementation, works
// perfectly for one client and silently breaks for two: everything the server
// sends arrives on one socket, and forwarding it to whichever client most
// recently spoke sends each user's audio to the wrong person.
type udpFlow struct {
	client   *net.UDPAddr
	upstream *net.UDPConn
}

// relayUDP forwards QUIC packets in both directions.
//
// The listen socket serves as the client's peer, because the client dialled it
// with a connected socket and will discard anything from another source address.
func (p *Proxy) relayUDP() {
	defer p.wg.Done()

	var mu sync.Mutex
	flows := map[string]*udpFlow{}

	// A local wait group, not the proxy's. This goroutine is itself counted in
	// p.wg, so waiting on p.wg from inside it would deadlock on its own
	// membership and the test would hang in cleanup rather than fail.
	var readers sync.WaitGroup

	// Close every upstream socket on the way out, which is what releases the
	// per-flow readers so the wait can finish.
	defer func() {
		mu.Lock()
		for _, f := range flows {
			_ = f.upstream.Close()
		}
		mu.Unlock()
		readers.Wait()
	}()

	// flowFor returns the client's path, creating it on first sight.
	flowFor := func(addr *net.UDPAddr) (*udpFlow, error) {
		key := addr.String()
		mu.Lock()
		defer mu.Unlock()
		if f, ok := flows[key]; ok {
			return f, nil
		}
		conn, err := net.Dial("udp", p.target)
		if err != nil {
			return nil, err
		}
		upstream, ok := conn.(*net.UDPConn)
		if !ok {
			_ = conn.Close()
			return nil, fmt.Errorf("netimpair: dial returned %T, want *net.UDPConn", conn)
		}
		f := &udpFlow{client: addr, upstream: upstream}
		flows[key] = f
		readers.Add(1)
		go func() {
			defer readers.Done()
			p.readUpstream(f)
		}()
		return f, nil
	}

	buf := make([]byte, maxUDPPacket)
	for {
		n, from, err := p.udpLn.ReadFromUDP(buf)
		if err != nil {
			return
		}
		if n == 0 || p.isCut() {
			continue
		}

		flow, err := flowFor(from)
		if err != nil {
			continue
		}
		if p.shouldDrop() {
			p.udpDropped.Add(1)
			continue
		}
		payload := make([]byte, n)
		copy(payload, buf[:n])
		due := time.Now().Add(p.delay() + p.bandwidthDelay(n))
		p.udpPassed.Add(1)
		seq := p.up.take()
		p.udp.enqueue(due, func() {
			if p.isCut() {
				return
			}
			if p.up.deliver(seq) {
				p.udpReordered.Add(1)
			}
			_, _ = flow.upstream.Write(payload)
		})
	}
}

// readUpstream forwards one flow's packets from the server to its own client.
func (p *Proxy) readUpstream(f *udpFlow) {
	buf := make([]byte, maxUDPPacket)
	for {
		n, err := f.upstream.Read(buf)
		if n > 0 && !p.isCut() && p.shouldDrop() {
			p.udpDropped.Add(1)
		} else if n > 0 && !p.isCut() {
			payload := make([]byte, n)
			copy(payload, buf[:n])
			due := time.Now().Add(p.delay() + p.bandwidthDelay(n))
			p.udpPassed.Add(1)
			seq := p.down.take()
			p.udp.enqueue(due, func() {
				if p.isCut() {
					return
				}
				if p.down.deliver(seq) {
					p.udpReordered.Add(1)
				}
				// Written from the listen socket so the client sees the source it
				// connected to.
				_, _ = p.udpLn.WriteToUDP(payload, f.client)
			})
		}
		if err != nil {
			return
		}
	}
}

// RTT is the configured one-way latency, doubled.
func (p *Proxy) RTT() time.Duration { return 2 * p.cfg.Latency }

// Describe renders the configuration for a failure message.
func (p *Proxy) Describe() string {
	return fmt.Sprintf("latency=%s jitter=%s loss=%.1f%% bandwidth=%dB/s",
		p.cfg.Latency, p.cfg.Jitter, p.cfg.Loss*100, p.cfg.Bandwidth)
}

// Lossy is a shorthand for a proxy that drops a fraction of UDP packets.
func Lossy(t testing.TB, target string, loss float64) *Proxy {
	t.Helper()
	return Start(t, target, Config{Loss: loss})
}

// Slow is a shorthand for a proxy that adds latency and jitter.
func Slow(t testing.TB, target string, latency, jitter time.Duration) *Proxy {
	t.Helper()
	return Start(t, target, Config{Latency: latency, Jitter: jitter})
}

// Jagged is a shorthand for a link that reorders, which is what jitter produces.
func Jagged(t testing.TB, target string, base, jitter time.Duration) *Proxy {
	t.Helper()
	if base == 0 {
		// A zero base with jitter would clamp half the packets to no delay, so
		// reordering would be dominated by the clamp rather than by the spread.
		base = jitter
	}
	return Start(t, target, Config{Latency: base, Jitter: jitter})
}

// OneWayJitter reports the probability mass a packet is delayed by more than
// base, which is what makes a test's expectation checkable rather than a guess.
func (p *Proxy) OneWayJitter() time.Duration { return p.cfg.Jitter }

// RMSJitter is the root-mean-square jitter a link of this configuration produces,
// using the standard definition for a uniform distribution around the mean. A test
// that wants to describe the link to a reader uses this rather than the bound.
func (p *Proxy) RMSJitter() float64 {
	if p.cfg.Jitter <= 0 {
		return 0
	}
	return p.cfg.Jitter.Seconds() / math.Sqrt(3)
}
