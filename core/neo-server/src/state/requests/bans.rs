//! Moderation (Go: `state/handle_bans.go` and `bans_support.go`): `Kick`
//! (with or without a ban), `BanListGet` and `BanListSet`, with Go's
//! permission checks, codes and messages. The bans are enforced at the join
//! (`State::ban_for`).

use std::net::{Ipv4Addr, Ipv6Addr};

use super::*;

const NS: i64 = 1_000_000_000;

/// `t` truncated to the second (Go: `Time.Truncate(time.Second)`).
fn whole_second(t: i64) -> i64 {
    t - t.rem_euclid(NS)
}

/// The prefix `ip/bits` as Go keeps a ban address (`normBanPrefix`): an
/// IPv4-mapped IPv6 prefix of 96 bits or more becomes the IPv4 one, and the
/// host bits are masked.
fn norm_prefix(ip: IpAddr, bits: u32) -> String {
    let (ip, bits) = match ip {
        IpAddr::V6(v6) if bits >= 96 => match v6.to_ipv4_mapped() {
            Some(v4) => (IpAddr::V4(v4), bits - 96),
            None => (ip, bits),
        },
        _ => (ip, bits),
    };
    let ip = match ip {
        IpAddr::V4(v4) => {
            let mask = if bits == 0 {
                0
            } else {
                u32::MAX << (32 - bits)
            };
            IpAddr::V4(Ipv4Addr::from(u32::from(v4) & mask))
        }
        IpAddr::V6(v6) => {
            let mask = if bits == 0 {
                0
            } else {
                u128::MAX << (128 - bits)
            };
            IpAddr::V6(Ipv6Addr::from(u128::from(v6) & mask))
        }
    };
    format!("{ip}/{bits}")
}

/// A stored ban address (`ip/bits` text) in Go's normal form; "" and text
/// that is not a prefix are kept as they are.
fn norm_address(s: &str) -> String {
    match parse_prefix(s) {
        Some((ip, bits)) => norm_prefix(ip, bits),
        None => s.to_string(),
    }
}

fn parse_prefix(s: &str) -> Option<(IpAddr, u32)> {
    let (ip, bits) = s.rsplit_once('/')?;
    let ip: IpAddr = ip.parse().ok()?;
    let bits: u32 = bits.parse().ok()?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    (bits <= max).then_some((ip, bits))
}

/// The single-host prefix of a client address (Go: `hostPrefix`).
fn host_prefix(ip: IpAddr) -> String {
    let ip = unmap(ip);
    let bits = if ip.is_ipv4() { 32 } else { 128 };
    format!("{ip}/{bits}")
}

/// A ban as `BanList` shows it: IPv4 as 4 bytes with a 0..32 mask, IPv6 as
/// 16 bytes with a 0..128 mask (Go: `banToPB`).
fn ban_to_pb(b: &Ban) -> pb::Ban {
    let mut out = pb::Ban {
        fingerprint: b.fingerprint.clone(),
        name: b.name.clone(),
        reason: b.reason.clone(),
        start_unix: b.start.div_euclid(NS),
        duration_s: (b.duration / NS) as u32,
        banned_by: b.banned_by.clone(),
        ..Default::default()
    };
    if let Some((ip, bits)) = parse_prefix(&b.address) {
        out.address = match ip {
            IpAddr::V4(v4) => v4.octets().to_vec(),
            IpAddr::V6(v6) => v6.octets().to_vec(),
        };
        out.mask_bits = bits;
    }
    out
}

/// A lowercase hex SHA-256.
fn is_hex_fingerprint(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates one `BanListSet` entry (Go: `banFromPB`). The address is 4
/// bytes (mask 1..32) or 16 bytes (mask 1..128; an IPv4-mapped address with
/// a mask of 96 or more is kept as IPv4); mask 0 means a single host. The
/// fingerprint is "" or 64 hex digits (any case). An entry needs one of the
/// two. `start_unix` 0 means `now`.
fn ban_from_pb(p: &pb::Ban, now: i64) -> Res<Ban> {
    let invalid = |m: String| status(pb::Code::InvalidArgument, m);
    let mut b = Ban {
        name: p.name.clone(),
        reason: p.reason.clone(),
        duration: i64::from(p.duration_s) * NS,
        ..Default::default()
    };
    match p.address.len() {
        0 => {
            if p.mask_bits != 0 {
                return Err(invalid("mask without an address".into()));
            }
        }
        4 | 16 => {
            let ip = match <[u8; 4]>::try_from(p.address.as_slice()) {
                Ok(a) => IpAddr::V4(Ipv4Addr::from(a)),
                Err(_) => IpAddr::V6(Ipv6Addr::from(
                    <[u8; 16]>::try_from(p.address.as_slice()).unwrap(),
                )),
            };
            let max = if ip.is_ipv4() { 32 } else { 128 };
            let bits = if p.mask_bits == 0 { max } else { p.mask_bits };
            if bits > max {
                return Err(invalid(format!(
                    "mask {} is too long for the address",
                    p.mask_bits
                )));
            }
            b.address = norm_prefix(ip, bits);
        }
        _ => return Err(invalid("address must be 4 or 16 bytes".into())),
    }
    if !p.fingerprint.is_empty() {
        let fp = store::norm_fp(&p.fingerprint);
        if !is_hex_fingerprint(&fp) {
            return Err(invalid("fingerprint must be 64 hex digits".into()));
        }
        b.fingerprint = fp;
    }
    if b.address.is_empty() && b.fingerprint.is_empty() {
        return Err(invalid("a ban needs an address or a fingerprint".into()));
    }
    b.start = if p.start_unix != 0 {
        p.start_unix.saturating_mul(NS)
    } else {
        now
    };
    Ok(b)
}

impl State {
    /// `Kick` (Go: `handleKick`): Kick (and Ban with `ban`) in the root; as
    /// in murmur, Ban alone also allows a plain kick, and kicking yourself
    /// is allowed. A protected superuser is ADMIN_PROTECTED. The session is
    /// removed with KICKED or BANNED, the caller as actor; a ban appends the
    /// fingerprint and the address to the ban list, and every other key of
    /// a registered user's account, whose other sessions go too.
    pub(super) fn kick(&mut self, call: &Call, m: pb::Kick) -> Res {
        let t = self.target(call, m.session)?;
        let me = call.session;
        if m.ban {
            self.need(me, store::ROOT_CHANNEL, acl::PERM_BAN)?;
        } else if !self.has(me, store::ROOT_CHANNEL, acl::PERM_BAN) {
            self.need(me, store::ROOT_CHANNEL, acl::PERM_KICK)?;
        }
        self.protected(me, t)?;
        let mut reason = RemoveReason::Kicked;
        if m.ban {
            let tc = &self.clients[&t];
            let uid = tc.user_id;
            let b = Ban {
                address: host_prefix(tc.addr),
                fingerprint: tc.fingerprint.clone(),
                name: tc.name.clone(),
                reason: m.reason.clone(),
                start: whole_second(self.now()),
                duration: i64::from(m.ban_duration_s) * NS,
                banned_by: self.clients[&me].name.clone(),
            };
            let mut bans = self.bans.clone();
            bans.push(b.clone());
            if uid != 0 {
                // A registered user is banned with every key of the account.
                bans.extend(self.account_key_bans(t, &b)?);
            }
            self.replace_bans(bans)?;
            if uid != 0 {
                self.drop_link_codes(uid);
                for c in self.clients_of_user(uid) {
                    if c != t && c != me && self.protected(me, c).is_ok() {
                        self.remove_by(c, RemoveReason::Banned, &m.reason, me, None);
                    }
                }
            }
            reason = RemoveReason::Banned;
        }
        self.remove_by(t, reason, &m.reason, me, None);
        Ok(())
    }

    /// `BanListGet` (Go: `handleBanListGet`): Ban in the root; replies
    /// `BanList`.
    pub(super) fn ban_list_get(&mut self, call: &mut Call) -> Res {
        self.need(call.session, store::ROOT_CHANNEL, acl::PERM_BAN)?;
        let out = pb::BanList {
            bans: self.bans.iter().map(ban_to_pb).collect(),
        };
        call.replied = true;
        self.send_msg(call.session, call.req, Out::BanList(out));
        Ok(())
    }

    /// `BanListSet` (Go: `handleBanListSet`): Ban in the root; replaces the
    /// whole list (all or nothing), persists it, and removes the sessions it
    /// now bans (BANNED, the caller as actor), except the caller and the
    /// protected superusers it may not kick.
    pub(super) fn ban_list_set(&mut self, call: &Call, m: pb::BanListSet) -> Res {
        self.need(call.session, store::ROOT_CHANNEL, acl::PERM_BAN)?;
        let now = whole_second(self.now());
        let caller = self.clients[&call.session].name.clone();
        let mut bans = Vec::with_capacity(m.bans.len());
        for (i, p) in m.bans.iter().enumerate() {
            let mut b = ban_from_pb(p, now).map_err(|mut st| {
                st.message = format!("ban {i}: {}", st.message);
                st
            })?;
            if !b.fingerprint.is_empty()
                && self.super_fps.contains(&b.fingerprint)
                && !self.bans.iter().any(|o| o.fingerprint == b.fingerprint)
            {
                return Err(status(
                    pb::Code::AdminProtected,
                    format!("ban {i}: the fingerprint is a protected administrator's"),
                ));
            }
            b.banned_by = self.banned_by(&b, &caller);
            bans.push(b);
        }
        self.replace_bans(bans)?;
        let sessions: Vec<u32> = self.clients.keys().copied().collect();
        for s in sessions {
            if s == call.session
                || !self.clients.contains_key(&s)
                || self.protected(call.session, s).is_err()
            {
                continue;
            }
            let c = &self.clients[&s];
            let why = self
                .ban_for(&c.fingerprint, c.addr)
                .map(|b| b.reason.clone());
            if let Some(why) = why {
                self.remove_by(s, RemoveReason::Banned, &why, call.session, None);
            }
        }
        Ok(())
    }

    /// A fingerprint-only copy of `b` for every other key of `t`'s account
    /// (none for an `-admin-fingerprints` key; Go: `accountKeyBans`).
    fn account_key_bans(&self, t: u32, b: &Ban) -> Res<Vec<Ban>> {
        let tc = &self.clients[&t];
        let keys = self
            .opts
            .store
            .user_keys(tc.user_id)
            .map_err(|e| self.store_status("list keys", e))?;
        let mut out = Vec::new();
        for k in keys {
            let fp = store::norm_fp(&k.fingerprint);
            if fp == tc.fingerprint || self.super_fps.contains(&fp) {
                continue;
            }
            out.push(Ban {
                address: String::new(),
                fingerprint: fp,
                ..b.clone()
            });
        }
        Ok(out)
    }

    /// Who an entry of a `BanListSet` is credited to: a ban already on the
    /// list (same address, fingerprint and start) keeps its author; a new
    /// one is the caller's. Clients cannot set it.
    fn banned_by(&self, b: &Ban, caller: &str) -> String {
        let addr = norm_address(&b.address);
        let fp = store::norm_fp(&b.fingerprint);
        self.bans
            .iter()
            .find(|o| o.address == addr && o.fingerprint == fp && o.start == b.start)
            .map_or_else(|| caller.to_string(), |o| o.banned_by.clone())
    }

    /// Persists `bans` as the whole ban list (atomically), then installs it
    /// in memory. Addresses and fingerprints are normalised first, so
    /// `ban_for` matches them (Go: `replaceBans`).
    fn replace_bans(&mut self, mut bans: Vec<Ban>) -> Res {
        for b in &mut bans {
            b.address = norm_address(&b.address);
            b.fingerprint = store::norm_fp(&b.fingerprint);
        }
        if let Err(e) = self.opts.store.set_bans(&bans) {
            self.log(&format!("state: store bans: {e}"));
            return Err(status(pb::Code::Internal, "could not save the ban list"));
        }
        self.bans = bans;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ban_prefixes_are_normalised_like_go() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert_eq!(norm_prefix(ip("::ffff:203.0.113.9"), 120), "203.0.113.0/24");
        assert_eq!(norm_prefix(ip("::ffff:203.0.113.9"), 64), "::/64");
        assert_eq!(norm_prefix(ip("192.0.2.77"), 32), "192.0.2.77/32");
        assert_eq!(norm_prefix(ip("2001:db8:1::5"), 48), "2001:db8:1::/48");
        assert_eq!(norm_prefix(ip("10.0.0.3"), 0), "0.0.0.0/0");
        assert_eq!(norm_address("10.0.0.3/8"), "10.0.0.0/8");
        assert_eq!(norm_address(""), "");
        assert_eq!(host_prefix(ip("::ffff:198.51.100.7")), "198.51.100.7/32");
        assert_eq!(host_prefix(ip("2001:db8::5")), "2001:db8::5/128");
    }

    #[test]
    fn ban_entries_are_checked_like_go() {
        let now = 1_800_000_000 * NS;
        let msg = |p: pb::Ban| ban_from_pb(&p, now).unwrap_err().message;
        assert_eq!(
            msg(pb::Ban::default()),
            "a ban needs an address or a fingerprint"
        );
        assert_eq!(
            msg(pb::Ban {
                address: vec![1, 2, 3],
                ..Default::default()
            }),
            "address must be 4 or 16 bytes"
        );
        assert_eq!(
            msg(pb::Ban {
                address: vec![10, 0, 0, 0],
                mask_bits: 33,
                ..Default::default()
            }),
            "mask 33 is too long for the address"
        );
        assert_eq!(
            msg(pb::Ban {
                mask_bits: 24,
                ..Default::default()
            }),
            "mask without an address"
        );
        assert_eq!(
            msg(pb::Ban {
                fingerprint: "g".repeat(64),
                ..Default::default()
            }),
            "fingerprint must be 64 hex digits"
        );
        let b = ban_from_pb(
            &pb::Ban {
                fingerprint: "AB".repeat(32),
                duration_s: 60,
                start_unix: 1_700_000_000,
                ..Default::default()
            },
            now,
        )
        .unwrap();
        assert_eq!(
            (b.fingerprint, b.start, b.duration),
            ("ab".repeat(32), 1_700_000_000 * NS, 60 * NS)
        );
        let b = ban_from_pb(
            &pb::Ban {
                address: vec![192, 0, 2, 77],
                ..Default::default()
            },
            now,
        )
        .unwrap();
        assert_eq!((b.address.as_str(), b.start), ("192.0.2.77/32", now));
        let shown = ban_to_pb(&b);
        assert_eq!((shown.address, shown.mask_bits), (vec![192, 0, 2, 77], 32));
        assert_eq!(shown.start_unix, 1_800_000_000);
    }
}
