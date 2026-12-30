//! The gateway's one UDP socket (Go: `bridge/udp.go`), shared by every
//! classic connection as murmur's is. A packet is matched to its connection
//! by its source address; an address is learnt the way murmur learns it: a
//! packet from an unknown address is decrypted with the key of each
//! connection whose TCP peer has the same IP, and the one that
//! authenticates it owns the address from then on (a NAT rebinding moves it
//! the same way).
//!
//! Order matters for the unencrypted server-browser pings that arrive on
//! the same socket: a packet from a known address is first decrypted with
//! that connection's key, and only a packet no connection can decrypt is
//! read as a server-browser ping. Murmur tries the ping parse first, and a
//! 1.5 ping is recognised by its first byte, 0x01, which is also the IV
//! byte of one encrypted packet in 256: such a packet is taken for a ping
//! there whenever the rest happens to parse, and the voice is lost. Here a
//! connection's packets never reach the ping parser.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Instant;

use tokio::net::UdpSocket;

use super::conn::Conn;
use super::crypt;
use super::translate::classic_bandwidth;
use super::wire::{self, Direction, Ping};
use crate::origin::IpLimiter;

/// Trial decryptions of packets from unknown addresses (each costs one
/// OCB2 attempt per connection from that IP), per source IP.
const TRIAL_RATE: f64 = 50.0;
const TRIAL_BURST: u32 = 200;
/// Server-browser ping replies per source IP (a 12-byte query earns a
/// 24-byte reply: keep the socket useless as an amplifier).
const PING_RATE: f64 = 5.0;
const PING_BURST: u32 = 20;

/// What a server browser's ping is answered with.
#[derive(Clone)]
pub struct PingInfo {
    /// The user count.
    pub users: Option<Arc<dyn Fn() -> usize + Send + Sync>>,
    pub max_users: u32,
    /// The neo max_bandwidth (converted with [`classic_bandwidth`]).
    pub max_bandwidth: u32,
    /// The user limit and max_bandwidth in effect, if they can change at
    /// run time (they win over the two fields above).
    pub limits: Option<Arc<dyn Fn() -> (u32, u32) + Send + Sync>>,
}

#[derive(Default)]
struct Maps {
    by_addr: HashMap<SocketAddr, Arc<Conn>>,
    by_ip: HashMap<IpAddr, HashMap<u64, Arc<Conn>>>,
}

/// The shared UDP socket and the address book.
pub struct UdpServer {
    sock: Arc<UdpSocket>,
    maps: RwLock<Maps>,
    trial: IpLimiter,
    pings: IpLimiter,
    info: PingInfo,
    closed: AtomicBool,
    /// An IPv6 (dual-stack) socket: IPv4 peers are sent to as mapped
    /// addresses (Go's WriteToUDP does the same).
    v6: bool,
}

/// An address as the maps keep it: an IPv4-mapped IPv6 address as IPv4.
pub fn canonical(a: SocketAddr) -> SocketAddr {
    SocketAddr::new(a.ip().to_canonical(), a.port())
}

/// `to` in the socket's family: an IPv4 address as IPv4-mapped IPv6 on an
/// IPv6 socket, which cannot send to an IPv4 address as such.
fn on_socket(to: SocketAddr, v6: bool) -> SocketAddr {
    match to.ip() {
        IpAddr::V4(ip) if v6 => SocketAddr::new(IpAddr::V6(ip.to_ipv6_mapped()), to.port()),
        _ => to,
    }
}

impl UdpServer {
    pub fn new(sock: UdpSocket, info: PingInfo) -> Arc<UdpServer> {
        let v6 = sock.local_addr().is_ok_and(|a| a.is_ipv6());
        Arc::new(UdpServer {
            v6,
            sock: Arc::new(sock),
            maps: RwLock::new(Maps::default()),
            trial: IpLimiter::new(TRIAL_RATE, TRIAL_BURST),
            pings: IpLimiter::new(PING_RATE, PING_BURST),
            info,
            closed: AtomicBool::new(false),
        })
    }

    /// The socket's address.
    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.sock.local_addr()
    }

    /// Makes `c` a candidate for packets from its TCP peer's IP.
    pub fn add(&self, c: &Arc<Conn>) {
        let mut m = self.maps.write().unwrap();
        m.by_ip
            .entry(c.remote.ip())
            .or_default()
            .insert(c.id, c.clone());
    }

    /// Forgets `c` and its address.
    pub fn remove(&self, c: &Conn) {
        let mut m = self.maps.write().unwrap();
        let ip = c.remote.ip();
        if let Some(set) = m.by_ip.get_mut(&ip) {
            set.remove(&c.id);
            if set.is_empty() {
                m.by_ip.remove(&ip);
            }
        }
        m.by_addr.retain(|_, owner| owner.id != c.id);
    }

    /// Gives `addr` to `c` (and takes `c`'s previous address away from it).
    pub fn learn(&self, c: &Arc<Conn>, addr: SocketAddr) {
        let mut m = self.maps.write().unwrap();
        let live = m
            .by_ip
            .get(&c.remote.ip())
            .is_some_and(|s| s.contains_key(&c.id));
        if !live {
            return;
        }
        if let Some(old) = c.set_udp_addr(Some(addr))
            && m.by_addr.get(&old).is_some_and(|o| o.id == c.id)
        {
            m.by_addr.remove(&old);
        }
        m.by_addr.insert(addr, c.clone());
    }

    fn candidates(&self, ip: IpAddr) -> Vec<Arc<Conn>> {
        let m = self.maps.read().unwrap();
        m.by_ip
            .get(&ip)
            .map(|s| s.values().cloned().collect())
            .unwrap_or_default()
    }

    /// Sends one packet (never blocks; a full socket buffer drops it).
    pub fn send(&self, b: &[u8], to: SocketAddr) {
        let _ = self.sock.try_send_to(b, on_socket(to, self.v6));
    }

    /// Stops [`serve`](Self::serve).
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    /// Reads packets until [`close`](Self::close) (checked between packets
    /// and every 250 ms).
    pub async fn serve(self: Arc<Self>) {
        let mut buf = vec![0u8; 2048];
        while !self.closed.load(Ordering::SeqCst) {
            let got = tokio::time::timeout(
                std::time::Duration::from_millis(250),
                self.sock.recv_from(&mut buf),
            )
            .await;
            let (n, from) = match got {
                Err(_) => continue,
                // An ICMP error surfacing as a read error.
                Ok(Err(_)) => continue,
                Ok(Ok(x)) => x,
            };
            if n > wire::MAX_UDP_PACKET_SIZE + crypt::OVERHEAD {
                continue;
            }
            self.packet(&buf[..n], canonical(from));
        }
    }

    /// Handles one packet from `from`.
    pub fn packet(&self, pkt: &[u8], from: SocketAddr) {
        let known = self.maps.read().unwrap().by_addr.get(&from).cloned();
        if let Some(c) = known {
            if c.udp_packet(self, pkt, from, true) {
                return;
            }
        } else if self.trial.allow(from.ip(), Instant::now()) && self.try_learn(pkt, from) {
            return;
        }
        self.unconnected_ping(pkt, from);
    }

    /// Decrypts a packet from an unknown address with each candidate
    /// connection's key; the first that authenticates it learns the address.
    fn try_learn(&self, pkt: &[u8], from: SocketAddr) -> bool {
        self.candidates(from.ip())
            .iter()
            .any(|c| c.udp_packet(self, pkt, from, false))
    }

    /// Answers a server browser's query with the server's version, user
    /// count, user limit and bandwidth limit.
    fn unconnected_ping(&self, pkt: &[u8], from: SocketAddr) {
        let Ok((p, f)) = wire::decode_unconnected_ping(pkt, Direction::ToServer) else {
            return;
        };
        if !p.request_extended || !self.pings.allow(from.ip(), Instant::now()) {
            return;
        }
        let o = &self.info;
        let (max_users, max_bandwidth) = match &o.limits {
            Some(l) => l(),
            None => (o.max_users, o.max_bandwidth),
        };
        let reply = Ping {
            timestamp: p.timestamp,
            extended: true,
            server_version: super::gateway::SERVER_VERSION,
            user_count: o
                .users
                .as_ref()
                .map_or(0, |u| u().min(u32::MAX as usize) as u32),
            max_user_count: max_users,
            max_bandwidth_per_user: classic_bandwidth(max_bandwidth),
            ..Default::default()
        };
        let mut b = Vec::new();
        wire::append_ping(&mut b, f, Direction::ToClient, &reply);
        self.send(&b, from);
    }
}
