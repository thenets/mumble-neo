//! Ping and user statistics (Go: `state/handle_stats.go` and
//! `stats_support.go`): `Ping` -> `Pong` with the server's counters, and
//! `UserStatsGet` with murmur's visibility rules.

use super::*;

/// `ip` in 4-byte (IPv4, v4-mapped included) or 16-byte form (Go:
/// `addrBytes`).
fn addr_bytes(ip: IpAddr) -> Vec<u8> {
    match unmap(ip) {
        IpAddr::V4(v4) => v4.octets().to_vec(),
        IpAddr::V6(v6) => v6.octets().to_vec(),
    }
}

impl State {
    /// Updates and returns when `session` last spoke (ns; its join time if
    /// it never did). The state never sees voice, so it samples the
    /// datagram counter whenever it looks: a counter that moved since the
    /// previous look means the client spoke in between (Go: `sampleSpeech`).
    fn sample_speech(&mut self, session: u32, cs: &ConnStats) -> i64 {
        let now = self.now();
        let c = self.clients.get_mut(&session).unwrap();
        match &mut c.speech {
            None => {
                let last = if cs.datagrams_recv != 0 {
                    now
                } else {
                    c.joined
                };
                c.speech = Some((cs.datagrams_recv, last));
                last
            }
            Some((recv, last)) => {
                if cs.datagrams_recv != *recv {
                    (*recv, *last) = (cs.datagrams_recv, now);
                }
                *last
            }
        }
    }

    /// The server's side of a session's datagram stats as a `Pong`
    /// (`client_time_us` left 0; Go: `serverView`).
    fn server_view(&self, cs: &ConnStats) -> pb::Pong {
        pb::Pong {
            client_time_us: 0,
            server_time_us: self.now().div_euclid(1000) as u64,
            dgram_recv: cs.datagrams_recv,
            dgram_lost: cs.datagrams_lost,
            quic_rtt_us: cs.rtt.as_micros().min(u128::from(u32::MAX)) as u32,
        }
    }

    /// Whole seconds from `t` (ns) to now, clamped to `u32`; 0 for an unset
    /// time (Go: `secsSince`).
    fn secs_since(&self, t: i64) -> u32 {
        if t == 0 {
            return 0;
        }
        let s = self.now().saturating_sub(t) / 1_000_000_000;
        s.clamp(0, i64::from(u32::MAX)) as u32
    }

    /// `Ping` (Go: `handlePing`): keeps the client's own datagram stats
    /// (shown as `UserStats.from_client`) and replies `Pong` with the
    /// server's counters and the transport's smoothed RTT. The session layer
    /// rate-limits it.
    pub(super) fn ping(&mut self, call: &mut Call, m: pb::Ping) -> Res {
        let client_time_us = m.client_time_us;
        let cs = {
            let c = self.clients.get_mut(&call.session).unwrap();
            c.last_ping = Some(m);
            c.conn.stats()
        };
        self.sample_speech(call.session, &cs);
        let mut pong = self.server_view(&cs);
        pong.client_time_us = client_time_us;
        call.replied = true;
        self.send_msg(call.session, call.req, Out::Pong(pong));
        Ok(())
    }

    /// `UserStatsGet` (Go: `handleUserStatsGet`, murmur's msgUserStats):
    ///
    /// * yourself, or Ban / Register in the root ("extended"): everything;
    /// * anyone else needs Enter in the target's channel;
    /// * link stats, bandwidth, idle time and transport: extended, or the
    ///   same channel;
    /// * details (fingerprint, client software, address): extended only,
    ///   and never with `stats_only`;
    /// * session, online time and registered: always.
    pub(super) fn user_stats_get(&mut self, call: &mut Call, m: pb::UserStatsGet) -> Res {
        let me = call.session;
        let t = self.target(call, m.session)?;
        let extend = t == me
            || self.has(me, store::ROOT_CHANNEL, acl::PERM_BAN)
            || self.has(me, store::ROOT_CHANNEL, acl::PERM_REGISTER);
        let t_channel = self.clients[&t].channel;
        if !extend {
            self.need(me, t_channel, acl::PERM_ENTER)?;
        }
        let local = extend || t_channel == self.clients[&me].channel;
        let details = extend && !m.stats_only;

        let cs = self.clients[&t].conn.stats();
        let last_spoke = self.sample_speech(t, &cs);
        let tc = &self.clients[&t];
        let mut us = pb::UserStats {
            session: t,
            online_secs: self.secs_since(tc.joined),
            registered: tc.user_id != 0,
            ..Default::default()
        };
        if local {
            us.idle_secs = self.secs_since(last_spoke);
            us.bandwidth = cs.bytes_per_sec.wrapping_mul(8);
            us.transport = tc.transport as i32;
            us.from_server = Some(self.server_view(&cs));
            us.from_client = tc.last_ping.clone();
        }
        if details {
            us.fingerprint = tc.fingerprint.clone();
            us.client_name = tc.hello.client_name.clone();
            us.client_version = tc.hello.client_version.clone();
            us.os = tc.hello.os.clone();
            us.address = addr_bytes(tc.addr);
        }
        call.replied = true;
        self.send_msg(me, call.req, Out::UserStats(us));
        Ok(())
    }
}
