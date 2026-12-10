package bridge

import (
	"errors"
	"net"
	"net/netip"
	"sync"
	"time"

	"github.com/thenets/mumble-neo/server/internal/mumble/cryptstate"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
	"github.com/thenets/mumble-neo/server/internal/ratelimit"
)

// udpServer is the gateway's one UDP socket, shared by every classic
// connection as murmur's is. A packet is matched to its connection by its
// source address; an address is learnt the way murmur learns it: a packet
// from an unknown address is decrypted with the key of each connection
// whose TCP peer has the same IP, and the one that authenticates it owns
// the address from then on (a NAT rebinding moves it the same way).
//
// Order matters for the unencrypted server-browser pings that arrive on
// the same socket: a packet from a known address is first decrypted with
// that connection's key, and only a packet no connection can decrypt is
// read as a server-browser ping. Murmur tries the ping parse first, and a
// 1.5 ping is recognised by its first byte, 0x01, which is also the IV
// byte of one encrypted packet in 256: such a packet is taken for a ping
// there whenever the rest happens to parse, and the voice is lost. Here a
// connection's packets never reach the ping parser.
type udpServer struct {
	g  *Gateway
	pc *net.UDPConn

	mu     sync.RWMutex
	byAddr map[netip.AddrPort]*conn
	byIP   map[netip.Addr]map[*conn]struct{}

	// trial limits trial decryptions of packets from unknown addresses
	// (each costs one OCB2 attempt per connection from that IP); pings
	// limits server-browser ping replies (a 12-byte query earns a 24-byte
	// reply: keep the socket useless as an amplifier).
	trial *ratelimit.Keyed[netip.Addr]
	pings *ratelimit.Keyed[netip.Addr]
}

const (
	trialRate, trialBurst = 50, 200
	pingRate, pingBurst   = 5, 20
)

func newUDPServer(g *Gateway, pc *net.UDPConn) *udpServer {
	return &udpServer{
		g:      g,
		pc:     pc,
		byAddr: map[netip.AddrPort]*conn{},
		byIP:   map[netip.Addr]map[*conn]struct{}{},
		trial:  ratelimit.NewKeyed[netip.Addr](trialRate, trialBurst, time.Minute),
		pings:  ratelimit.NewKeyed[netip.Addr](pingRate, pingBurst, time.Minute),
	}
}

// add makes c a candidate for packets from its TCP peer's IP.
func (u *udpServer) add(c *conn) {
	u.mu.Lock()
	defer u.mu.Unlock()
	ip := c.remote.Addr()
	set := u.byIP[ip]
	if set == nil {
		set = map[*conn]struct{}{}
		u.byIP[ip] = set
	}
	set[c] = struct{}{}
}

// remove forgets c and its address.
func (u *udpServer) remove(c *conn) {
	u.mu.Lock()
	defer u.mu.Unlock()
	ip := c.remote.Addr()
	if set := u.byIP[ip]; set != nil {
		delete(set, c)
		if len(set) == 0 {
			delete(u.byIP, ip)
		}
	}
	for a, owner := range u.byAddr {
		if owner == c {
			delete(u.byAddr, a)
		}
	}
}

// learn gives addr to c (and takes c's previous address away from it).
func (u *udpServer) learn(c *conn, addr netip.AddrPort) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if _, live := u.byIP[c.remote.Addr()][c]; !live {
		return
	}
	if old := c.setUDPAddr(addr); old.IsValid() && u.byAddr[old] == c {
		delete(u.byAddr, old)
	}
	u.byAddr[addr] = c
}

func (u *udpServer) candidates(ip netip.Addr) []*conn {
	u.mu.RLock()
	defer u.mu.RUnlock()
	out := make([]*conn, 0, len(u.byIP[ip]))
	for c := range u.byIP[ip] {
		out = append(out, c)
	}
	return out
}

func (u *udpServer) send(b []byte, to netip.AddrPort) {
	_, _ = u.pc.WriteToUDPAddrPort(b, to)
}

func (u *udpServer) serve() {
	buf := make([]byte, 2048)
	for {
		n, from, err := u.pc.ReadFromUDPAddrPort(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) || u.g.isClosed() {
				return
			}
			continue // an ICMP error surfacing as a read error
		}
		from = netip.AddrPortFrom(from.Addr().Unmap(), from.Port())
		pkt := buf[:n]
		if n > mumblewire.MaxUDPPacketSize+cryptstate.Overhead {
			continue
		}
		u.mu.RLock()
		c := u.byAddr[from]
		u.mu.RUnlock()
		if c != nil {
			if c.udpPacket(pkt, from, true) {
				continue
			}
		} else if u.trial.Allow(from.Addr(), time.Now()) && u.tryLearn(pkt, from) {
			continue
		}
		u.unconnectedPing(pkt, from)
	}
}

// tryLearn decrypts a packet from an unknown address with each candidate
// connection's key; the first that authenticates it learns the address.
func (u *udpServer) tryLearn(pkt []byte, from netip.AddrPort) bool {
	for _, c := range u.candidates(from.Addr()) {
		if c.udpPacket(pkt, from, false) {
			return true
		}
	}
	return false
}

// unconnectedPing answers a server browser's query with the server's
// version, user count, user limit and bandwidth limit.
func (u *udpServer) unconnectedPing(pkt []byte, from netip.AddrPort) {
	p, f, err := mumblewire.DecodeUnconnectedPing(pkt, mumblewire.ToServer)
	if err != nil || !p.RequestExtended || !u.pings.Allow(from.Addr(), time.Now()) {
		return
	}
	o := u.g.opts
	maxUsers, maxBandwidth := o.MaxUsers, o.MaxBandwidth
	if o.Limits != nil {
		maxUsers, maxBandwidth = o.Limits()
	}
	reply := mumblewire.Ping{
		Timestamp:           p.Timestamp,
		Extended:            true,
		ServerVersion:       ServerVersion,
		MaxUserCount:        maxUsers,
		MaxBandwidthPerUser: classicBandwidth(maxBandwidth),
	}
	if o.Users != nil {
		reply.UserCount = uint32(max(o.Users(), 0))
	}
	b, err := mumblewire.AppendPing(nil, f, mumblewire.ToClient, &reply)
	if err == nil {
		u.send(b, from)
	}
}
