// Ported from Mumble's src/ACL.cpp and src/Group.cpp
// (https://github.com/mumble-voip/mumble):
// Copyright The Mumble Developers. All rights reserved.
// Used under the BSD 3-Clause licence, whose text is in proto/mumble/LICENSE.

//! The permission engine (Go: `server/internal/acl`): a pure port of murmur's
//! `ChanACL::effectivePermissions` / `hasPermission` and
//! `Group::appliesToUser` / `Group::members`, plus a per-(session, channel)
//! cache.
//!
//! Semantics, as in the Go package:
//!
//! - The chain root → target is walked top-down from [`PERM_DEFAULT`]. At a
//!   channel whose `inherit_acl` is false the granted set is reset to the
//!   default (the Traverse / Write tracking is not). An entry applies when
//!   `(channel == target && apply_here) || (channel != target && apply_subs)`
//!   and its user or group matches; a matching applying entry ORs in its grants
//!   and then clears its denies.
//! - Traverse is tracked on its own: an entry affects it when it would apply or
//!   has `apply_here`. Write comes from applying entries. If Traverse is lost
//!   and Write is not held after any channel of the chain the result is
//!   [`PERM_NONE`].
//! - Root-only bits ([`PERM_ROOT_ONLY`]) are only granted by root entries when
//!   the target is the root, and [`has`] checks them in the root.
//! - Holding Write implies the bits of [`WRITE_IMPLIES`], and the root-only
//!   bits when the target is the root.
//! - Group expressions: any run of the prefixes `!`, `~`, `#` (token) and `$`
//!   (fingerprint); then `none`, `all`, `auth`, `strong`, `in`, `out`,
//!   `sub[,offset[,mindesc[,maxdesc]]]` or a named group.
//! - A superuser (admin fingerprint) has [`PERM_ALL`].
//!
//! Everything here is pure and has no locks: the state owner is the only
//! caller.

use std::collections::{BTreeMap, BTreeSet};

use crate::store::{AclEntry, ChannelAcl, ChannelId, Group, UserId};

pub type Perm = i64;

pub const PERM_NONE: Perm = 0x0;
pub const PERM_WRITE: Perm = 0x1;
pub const PERM_TRAVERSE: Perm = 0x2;
pub const PERM_ENTER: Perm = 0x4;
pub const PERM_SPEAK: Perm = 0x8;
pub const PERM_MUTE_DEAFEN: Perm = 0x10;
pub const PERM_MOVE: Perm = 0x20;
pub const PERM_MAKE_CHANNEL: Perm = 0x40;
pub const PERM_LINK_CHANNEL: Perm = 0x80;
pub const PERM_WHISPER: Perm = 0x100;
pub const PERM_TEXT_MESSAGE: Perm = 0x200;
pub const PERM_MAKE_TEMP_CHANNEL: Perm = 0x400;
pub const PERM_LISTEN: Perm = 0x800;
/// Not a Mumble bit: 0x1000 is the first one murmur leaves unused.
pub const PERM_SCREEN_SHARE: Perm = 0x1000;
/// Not a Mumble bit either: the next one murmur leaves unused.
pub const PERM_CAMERA: Perm = 0x2000;
pub const PERM_KICK: Perm = 0x10000;
pub const PERM_BAN: Perm = 0x20000;
pub const PERM_REGISTER: Perm = 0x40000;
pub const PERM_SELF_REGISTER: Perm = 0x80000;
pub const PERM_RESET_USER_CONTENT: Perm = 0x100000;
/// Marks a `PermissionInfo` value as a cache entry; never granted or denied.
pub const PERM_CACHED: Perm = 0x800_0000;

/// Evaluated in the root channel whatever channel is asked about.
pub const PERM_ROOT_ONLY: Perm =
    PERM_KICK | PERM_BAN | PERM_REGISTER | PERM_SELF_REGISTER | PERM_RESET_USER_CONTENT;

/// Every grantable permission.
pub const PERM_ALL: Perm = PERM_WRITE
    | PERM_TRAVERSE
    | PERM_ENTER
    | PERM_SPEAK
    | PERM_MUTE_DEAFEN
    | PERM_MOVE
    | PERM_MAKE_CHANNEL
    | PERM_LINK_CHANNEL
    | PERM_WHISPER
    | PERM_TEXT_MESSAGE
    | PERM_MAKE_TEMP_CHANNEL
    | PERM_LISTEN
    | PERM_SCREEN_SHARE
    | PERM_CAMERA
    | PERM_ROOT_ONLY;

/// What everyone starts with before any ACL applies.
pub const PERM_DEFAULT: Perm = PERM_TRAVERSE
    | PERM_ENTER
    | PERM_SPEAK
    | PERM_WHISPER
    | PERM_TEXT_MESSAGE
    | PERM_MAKE_TEMP_CHANNEL
    | PERM_LISTEN
    | PERM_SCREEN_SHARE
    | PERM_CAMERA;

/// What holding Write adds (murmur's post-walk expansion).
const WRITE_IMPLIES: Perm = PERM_TRAVERSE
    | PERM_ENTER
    | PERM_MUTE_DEAFEN
    | PERM_MOVE
    | PERM_MAKE_CHANNEL
    | PERM_LINK_CHANNEL
    | PERM_TEXT_MESSAGE
    | PERM_MAKE_TEMP_CHANNEL
    | PERM_LISTEN
    | PERM_SCREEN_SHARE
    | PERM_CAMERA;

/// Bounds every walk up the tree so a malformed one (a parent cycle) cannot
/// hang the caller.
const MAX_DEPTH: usize = 4096;

/// The read-only view of channels, ACLs and groups the engine needs.
pub trait Tree {
    /// Whether the channel exists.
    fn has_channel(&self, id: ChannelId) -> bool;
    /// The channel's `inherit_acl`; false for a channel that does not exist.
    fn inherit_acl(&self, id: ChannelId) -> bool;
    /// The parent of `id`; `None` for the root (and for an unknown channel).
    fn parent(&self, id: ChannelId) -> Option<ChannelId>;
    /// The channel's own entries and groups (not inherited ones).
    fn acl(&self, id: ChannelId) -> Option<&ChannelAcl>;
}

/// The user whose permissions are evaluated.
pub trait Subject {
    /// The session id (the cache key).
    fn session(&self) -> u32;
    /// The registered id, or 0.
    fn user_id(&self) -> UserId;
    /// The current channel (for `in` / `out` / `sub` groups).
    fn channel(&self) -> ChannelId;
    /// Access tokens (`#token` groups).
    fn tokens(&self) -> &[String];
    /// The identity fingerprint (`$fp` groups).
    fn fingerprint(&self) -> &str;
    /// Immutable superuser rights (`-admin-fingerprints`).
    fn super_user(&self) -> bool;
}

pub fn has_bits(p: Perm, q: Perm) -> bool {
    p & q == q
}

/// The chain from the root down to `ch`, inclusive.
fn path(t: &dyn Tree, ch: ChannelId) -> Vec<ChannelId> {
    let mut up = Vec::new();
    let mut cur = ch;
    for _ in 0..MAX_DEPTH {
        up.push(cur);
        match t.parent(cur) {
            Some(p) => cur = p,
            None => break,
        }
    }
    up.reverse();
    up
}

/// `s`'s effective permissions in channel `ch` (without [`PERM_CACHED`]). A
/// channel the tree does not know yields [`PERM_NONE`].
pub fn evaluate(t: &dyn Tree, s: &dyn Subject, ch: ChannelId) -> Perm {
    if s.super_user() {
        return PERM_ALL;
    }
    if !t.has_channel(ch) {
        return PERM_NONE;
    }
    let mut granted = PERM_DEFAULT;
    let (mut traverse, mut write) = (true, false);
    let user_id = s.user_id();

    for c in path(t, ch) {
        if !t.inherit_acl(c) {
            granted = PERM_DEFAULT;
        }
        if let Some(acl) = t.acl(c) {
            for e in &acl.entries {
                let matched = match e.user_id {
                    Some(uid) => user_id != 0 && uid == user_id,
                    None => is_member(t, ch, c, &e.group, s),
                };
                if !matched {
                    continue;
                }
                let apply_from_self = c == ch && e.apply_here;
                let apply_inherited = c != ch && e.apply_subs;
                let apply = apply_from_self || apply_inherited;
                let apply_traverse = apply_inherited || e.apply_here;

                if apply_traverse {
                    if e.grant & PERM_TRAVERSE != 0 {
                        traverse = true;
                    }
                    if e.deny & PERM_TRAVERSE != 0 {
                        traverse = false;
                    }
                }
                if apply {
                    if e.grant & PERM_WRITE != 0 {
                        write = true;
                    }
                    if e.deny & PERM_WRITE != 0 {
                        write = false;
                    }
                }
                if c == 0 && apply_from_self {
                    granted |= e.grant & PERM_ROOT_ONLY;
                }
                if apply {
                    granted |= e.grant & (PERM_ALL & !PERM_ROOT_ONLY);
                    granted &= !e.deny;
                }
            }
        }
        if !traverse && !write {
            return PERM_NONE;
        }
    }

    if granted & PERM_WRITE != 0 {
        granted |= WRITE_IMPLIES;
        if ch == 0 {
            granted |= PERM_ROOT_ONLY;
        }
    }
    granted
}

/// Whether `s` has every bit of `perm` in `ch`. Root-only bits are checked in
/// the root channel.
pub fn has(t: &dyn Tree, s: &dyn Subject, ch: ChannelId, perm: Perm) -> bool {
    has_with(perm, ch, |c| evaluate(t, s, c))
}

fn has_with(perm: Perm, ch: ChannelId, mut eval: impl FnMut(ChannelId) -> Perm) -> bool {
    let perm = perm & !PERM_CACHED;
    let local = perm & !PERM_ROOT_ONLY;
    if local != 0 && !has_bits(eval(ch), local) {
        return false;
    }
    let root = perm & PERM_ROOT_ONLY;
    if root != 0 && !has_bits(eval(0), root) {
        return false;
    }
    true
}

/// Whether `s` is in the group expression `name`, as murmur's
/// `Group::isMember(current, aclChannel, name, user)` does. `current` is the
/// channel being evaluated, `acl_channel` the channel the ACL entry belongs to.
pub fn is_member(
    t: &dyn Tree,
    current: ChannelId,
    acl_channel: ChannelId,
    name: &str,
    s: &dyn Subject,
) -> bool {
    let (mut invert, mut is_token, mut is_hash) = (false, false, false);
    let mut context = current;
    let mut name = name;
    while let Some(first) = name.chars().next() {
        match first {
            '!' => invert = true,
            '~' => context = acl_channel,
            '#' => is_token = true,
            '$' => is_hash = true,
            _ => break,
        }
        name = &name[1..];
    }
    if name.is_empty() {
        return false; // murmur returns false here, not the inverse
    }

    let matches = if is_token {
        s.tokens().iter().any(|tok| eq_fold(tok, name))
    } else if is_hash {
        eq_fold(s.fingerprint(), name)
    } else if name == "none" {
        false
    } else if name == "all" {
        true
    } else if name == "auth" {
        s.user_id() != 0
    } else if name == "strong" {
        // Every mumble-neo identity is a verified key.
        true
    } else if name == "in" {
        s.channel() == context
    } else if name == "out" {
        s.channel() != context
    } else if name == "sub" || name.starts_with("sub,") {
        match sub_matches(t, current, context, name, s) {
            Some(m) => m,
            None => return invert, // murmur's RET_FALSE
        }
    } else {
        let uid = s.user_id();
        uid != 0 && group_members(t, context, name).contains(&uid)
    };
    matches != invert
}

/// Go's `strings.EqualFold`: Unicode simple folding, character for character
/// (`state::fold_key`). Not lowercasing: that misses the folds Go makes
/// (`ſ`/`s`, `ς`/`σ`, `ϐ`/`β`) and adds ones it does not (`İ` and `i̇`), so
/// an access token a Go server accepts as equivalent would be refused.
fn eq_fold(a: &str, b: &str) -> bool {
    use crate::state::fold_key;
    a.chars().map(fold_key).eq(b.chars().map(fold_key))
}

/// `sub,offset,mindesc,maxdesc`. `None` is murmur's early RET_FALSE (the
/// result is then "false", inverted).
fn sub_matches(
    t: &dyn Tree,
    current: ChannelId,
    context: ChannelId,
    spec: &str,
    s: &dyn Subject,
) -> Option<bool> {
    let args = if spec.len() > 4 { &spec[4..] } else { "" };
    let (mut offset, mut min_desc, mut max_desc) = (0i64, 1i64, 1000i64);
    let parts: Vec<&str> = args.split(',').collect();
    if !parts.is_empty() && !parts[0].is_empty() {
        offset = qt_to_int(parts[0]);
    }
    if parts.len() >= 2 && !parts[1].is_empty() {
        min_desc = qt_to_int(parts[1]);
    }
    if parts.len() >= 3 && !parts[2].is_empty() {
        max_desc = qt_to_int(parts[2]);
    }

    let home = path(t, s.channel());
    let cur = path(t, current);

    // slices.Index is -1 when absent.
    let found = cur
        .iter()
        .position(|c| *c == context)
        .map_or(-1, |i| i as i64);
    let mut idx = found + offset;
    if idx >= cur.len() as i64 {
        return None;
    } else if idx < 0 {
        idx = 0;
    }
    if !home.contains(&cur[idx as usize]) {
        return None;
    }
    let (min_d, max_d) = (idx + min_desc, idx + max_desc);
    let depth = home.len() as i64 - 1;
    Some(depth >= min_d && depth <= max_d)
}

/// `QString::toInt`: 0 on any parse failure or int32 overflow.
fn qt_to_int(s: &str) -> i64 {
    s.trim().parse::<i32>().map(i64::from).unwrap_or(0)
}

/// The group called `name` defined on `ch` itself.
fn find_group<'a>(t: &'a dyn Tree, ch: ChannelId, name: &str) -> Option<&'a Group> {
    // A later definition replaces an earlier one, as in murmur's qhGroups.
    t.acl(ch)?.groups.iter().rev().find(|g| g.name == name)
}

/// The effective member user ids of the named group in `ch`, following
/// inherit / inheritable / add / remove up the tree (sorted).
pub fn group_members(t: &dyn Tree, ch: ChannelId, name: &str) -> Vec<UserId> {
    let mut stack: Vec<&Group> = Vec::new();
    let mut cur = ch;
    for _ in 0..MAX_DEPTH {
        if let Some(g) = find_group(t, cur, name) {
            if cur != ch && !g.inheritable {
                break;
            }
            stack.push(g);
            if !g.inherit {
                break;
            }
        }
        match t.parent(cur) {
            Some(p) => cur = p,
            None => break,
        }
    }
    let mut set = BTreeSet::new();
    for g in stack.iter().rev() {
        set.extend(g.add.iter().copied());
        for id in &g.remove {
            set.remove(id);
        }
    }
    set.into_iter().collect()
}

/// murmur's `Group::getGroup`: the nearest definition of `name` at or above
/// `ch`, provided it is `ch`'s own or inheritable.
fn lookup_group<'a>(t: &'a dyn Tree, ch: ChannelId, name: &str) -> Option<(&'a Group, ChannelId)> {
    let mut cur = ch;
    for _ in 0..MAX_DEPTH {
        if let Some(g) = find_group(t, cur, name) {
            return if cur == ch || g.inheritable {
                Some((g, cur))
            } else {
                None
            };
        }
        match t.parent(cur) {
            Some(p) => cur = p,
            None => break,
        }
    }
    None
}

/// murmur's `Group::groupNames`: every group visible in `ch`.
fn group_names(t: &dyn Tree, ch: ChannelId) -> Vec<String> {
    let mut names = BTreeSet::new();
    for c in path(t, ch) {
        if let Some(acl) = t.acl(c) {
            for g in &acl.groups {
                if c != ch && !g.inheritable {
                    names.remove(&g.name);
                } else {
                    names.insert(g.name.clone());
                }
            }
        }
    }
    names.into_iter().collect()
}

/// An ACL entry and where it came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EffectiveEntry {
    pub entry: AclEntry,
    pub inherited: bool,
    pub from: ChannelId,
}

/// A group with its inherited membership.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EffectiveGroup {
    pub group: Group,
    /// murmur's `ChanGroup.inherited`: the parent chain offers an inheritable
    /// group of this name.
    pub inherited: bool,
    pub inherited_members: Vec<UserId>,
}

/// The AclGet view of a channel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EffectiveAcl {
    pub inherit_acl: bool,
    pub entries: Vec<EffectiveEntry>,
    pub groups: Vec<EffectiveGroup>,
}

/// Builds the AclGet view of `ch`, as murmur's `msgACL` query does. Groups are
/// sorted by name.
pub fn effective(t: &dyn Tree, ch: ChannelId) -> EffectiveAcl {
    let mut out = EffectiveAcl {
        inherit_acl: t.inherit_acl(ch),
        entries: Vec::new(),
        groups: Vec::new(),
    };

    // `ch`, then up while the channel inherits; the first non-inheriting
    // ancestor is still included.
    let mut chain = Vec::new();
    let mut cur = ch;
    for _ in 0..MAX_DEPTH {
        chain.push(cur);
        if cur != ch && !t.inherit_acl(cur) {
            break;
        }
        match t.parent(cur) {
            Some(p) => cur = p,
            None => break,
        }
    }
    for &c in chain.iter().rev() {
        if let Some(acl) = t.acl(c) {
            for e in &acl.entries {
                if c == ch || e.apply_subs {
                    out.entries.push(EffectiveEntry {
                        entry: e.clone(),
                        inherited: c != ch,
                        from: c,
                    });
                }
            }
        }
    }

    let parent = t.parent(ch);
    for name in group_names(t, ch) {
        let mut eg = EffectiveGroup {
            group: Group {
                name: name.clone(),
                inherit: true,
                inheritable: true,
                ..Default::default()
            },
            inherited: false,
            inherited_members: Vec::new(),
        };
        if let Some(g) = find_group(t, ch, &name) {
            eg.group.inherit = g.inherit;
            eg.group.inheritable = g.inheritable;
            eg.group.add = g.add.clone();
            eg.group.remove = g.remove.clone();
        }
        if let Some(p) = parent
            && let Some((pg, at)) = lookup_group(t, p, &name)
        {
            eg.inherited = pg.inheritable;
            eg.inherited_members = group_members(t, at, &name);
        }
        out.groups.push(eg);
    }
    out
}

/// Memoises [`evaluate`] per (session, channel). It is owned by the state
/// owner and not safe for concurrent use.
///
/// Invalidation: any ACL, group, tree (move / link / remove), registration or
/// token change calls [`Cache::invalidate`] (a generation bump); a user moving
/// channel calls [`Cache::invalidate_session`] (in / out / sub groups depend on
/// the current channel); a session leaving calls [`Cache::forget`].
#[derive(Default)]
pub struct Cache {
    gen_: u64,
    entries: BTreeMap<u32, SessionCache>,
}

struct SessionCache {
    gen_: u64,
    perms: BTreeMap<ChannelId, Perm>,
}

impl Cache {
    pub fn new() -> Self {
        Self::default()
    }

    /// `s`'s permissions in `ch`, evaluated and stored on a miss. The result
    /// never carries [`PERM_CACHED`].
    pub fn get(&mut self, t: &dyn Tree, s: &dyn Subject, ch: ChannelId) -> Perm {
        let gen_ = self.gen_;
        let sc = self.entries.entry(s.session());
        let sc = match sc {
            std::collections::btree_map::Entry::Occupied(o) => {
                let sc = o.into_mut();
                if sc.gen_ != gen_ {
                    *sc = SessionCache {
                        gen_,
                        perms: BTreeMap::new(),
                    };
                }
                sc
            }
            std::collections::btree_map::Entry::Vacant(v) => v.insert(SessionCache {
                gen_,
                perms: BTreeMap::new(),
            }),
        };
        if let Some(p) = sc.perms.get(&ch) {
            return *p;
        }
        let p = evaluate(t, s, ch);
        sc.perms.insert(ch, p);
        p
    }

    /// [`has`] through the cache.
    pub fn has(&mut self, t: &dyn Tree, s: &dyn Subject, ch: ChannelId, perm: Perm) -> bool {
        has_with(perm, ch, |x| self.get(t, s, x))
    }

    /// A cached value without evaluating.
    pub fn peek(&self, session: u32, ch: ChannelId) -> Option<Perm> {
        let sc = self.entries.get(&session)?;
        if sc.gen_ != self.gen_ {
            return None;
        }
        sc.perms.get(&ch).copied()
    }

    /// Drops every entry (a generation bump).
    pub fn invalidate(&mut self) {
        self.gen_ += 1;
    }

    /// Drops one session's entries.
    pub fn invalidate_session(&mut self, session: u32) {
        self.entries.remove(&session);
    }

    /// Removes a session that left.
    pub fn forget(&mut self, session: u32) {
        self.invalidate_session(session);
    }

    pub fn generation(&self) -> u64 {
        self.gen_
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// An in-memory tree: channel id -> (parent, inherit_acl).
    struct FakeTree {
        channels: HashMap<ChannelId, (ChannelId, bool)>,
        acls: HashMap<ChannelId, ChannelAcl>,
    }

    impl FakeTree {
        fn new() -> Self {
            let mut t = FakeTree {
                channels: HashMap::new(),
                acls: HashMap::new(),
            };
            t.add(0, 0);
            t
        }
        fn add(&mut self, id: ChannelId, parent: ChannelId) -> &mut Self {
            self.channels.insert(id, (parent, true));
            self
        }
        fn no_inherit(&mut self, id: ChannelId) -> &mut Self {
            self.channels.get_mut(&id).unwrap().1 = false;
            self
        }
        fn entries(&mut self, id: ChannelId, es: Vec<AclEntry>) -> &mut Self {
            self.acls.entry(id).or_default().entries.extend(es);
            self
        }
        fn groups(&mut self, id: ChannelId, gs: Vec<Group>) -> &mut Self {
            self.acls.entry(id).or_default().groups.extend(gs);
            self
        }
    }

    impl Tree for FakeTree {
        fn has_channel(&self, id: ChannelId) -> bool {
            self.channels.contains_key(&id)
        }
        fn inherit_acl(&self, id: ChannelId) -> bool {
            self.channels.get(&id).is_some_and(|c| c.1)
        }
        fn parent(&self, id: ChannelId) -> Option<ChannelId> {
            if id == 0 {
                return None;
            }
            self.channels.get(&id).map(|c| c.0)
        }
        fn acl(&self, id: ChannelId) -> Option<&ChannelAcl> {
            self.acls.get(&id)
        }
    }

    #[derive(Default, Clone)]
    struct Subj {
        session: u32,
        user: UserId,
        channel: ChannelId,
        tokens: Vec<String>,
        fp: String,
        sup: bool,
    }

    impl Subject for Subj {
        fn session(&self) -> u32 {
            self.session
        }
        fn user_id(&self) -> UserId {
            self.user
        }
        fn channel(&self) -> ChannelId {
            self.channel
        }
        fn tokens(&self) -> &[String] {
            &self.tokens
        }
        fn fingerprint(&self) -> &str {
            &self.fp
        }
        fn super_user(&self) -> bool {
            self.sup
        }
    }

    fn group_entry(group: &str, here: bool, subs: bool, grant: Perm, deny: Perm) -> AclEntry {
        AclEntry {
            apply_here: here,
            apply_subs: subs,
            group: group.into(),
            grant,
            deny,
            ..Default::default()
        }
    }

    fn user_entry(uid: UserId, here: bool, subs: bool, grant: Perm, deny: Perm) -> AclEntry {
        AclEntry {
            apply_here: here,
            apply_subs: subs,
            user_id: Some(uid),
            grant,
            deny,
            ..Default::default()
        }
    }

    fn named(
        name: &str,
        inherit: bool,
        inheritable: bool,
        add: &[UserId],
        remove: &[UserId],
    ) -> Group {
        Group {
            name: name.into(),
            inherit,
            inheritable,
            add: add.to_vec(),
            remove: remove.to_vec(),
        }
    }

    /// What a fresh store holds: the default root ACL.
    fn default_tree() -> FakeTree {
        let mut t = FakeTree::new();
        let root = crate::store::default_root_acl();
        t.entries(0, root.entries).groups(0, root.groups);
        t
    }

    #[test]
    fn a_guest_has_the_default_set_on_a_fresh_server() {
        let t = default_tree();
        let s = Subj::default();
        // The root's `all` entry (here only) lets anyone register themselves.
        assert_eq!(evaluate(&t, &s, 0), PERM_DEFAULT | PERM_SELF_REGISTER);
        t_child_check();

        fn t_child_check() {
            let mut t = default_tree();
            t.add(1, 0);
            assert_eq!(evaluate(&t, &Subj::default(), 1), PERM_DEFAULT);
        }
    }

    #[test]
    fn an_unknown_channel_has_no_permissions() {
        let t = default_tree();
        assert_eq!(evaluate(&t, &Subj::default(), 99), PERM_NONE);
    }

    #[test]
    fn a_superuser_has_everything_even_in_an_unknown_channel() {
        let t = default_tree();
        let s = Subj {
            sup: true,
            ..Default::default()
        };
        assert_eq!(evaluate(&t, &s, 0), PERM_ALL);
        assert_eq!(evaluate(&t, &s, 99), PERM_ALL);
    }

    #[test]
    fn auth_group_grants_make_temp_channel_and_write_implies_the_rest() {
        let mut t = default_tree();
        t.groups(0, vec![]);
        // A registered member of the admin group of the default root ACL.
        let admin_group = t.acls.get_mut(&0).unwrap();
        admin_group.groups[0].add = vec![7];
        let admin = Subj {
            user: 7,
            ..Default::default()
        };
        let p = evaluate(&t, &admin, 0);
        assert!(
            has_bits(p, PERM_WRITE | WRITE_IMPLIES | PERM_ROOT_ONLY),
            "{p:#x}"
        );
        // Speak is not implied by Write, but the default set has it.
        assert!(has_bits(p, PERM_SPEAK));
        // The same user in a child: root-only bits are not evaluated there.
        let mut t2 = default_tree();
        t2.acls.get_mut(&0).unwrap().groups[0].add = vec![7];
        t2.add(1, 0);
        let p1 = evaluate(&t2, &admin, 1);
        assert!(has_bits(p1, PERM_WRITE));
        assert!(!has_bits(p1, PERM_KICK));
        // But `has` checks root-only bits in the root.
        assert!(has(&t2, &admin, 1, PERM_KICK));
        assert!(!has(&t2, &Subj::default(), 1, PERM_KICK));
    }

    #[test]
    fn deny_enter_here_only_blocks_that_channel() {
        let mut t = default_tree();
        t.add(1, 0).add(2, 1);
        t.entries(1, vec![group_entry("all", true, false, 0, PERM_ENTER)]);
        let s = Subj::default();
        assert!(!has(&t, &s, 1, PERM_ENTER));
        assert!(
            has(&t, &s, 2, PERM_ENTER),
            "a here-only deny does not reach subs"
        );
        t.entries(1, vec![group_entry("all", false, true, 0, PERM_ENTER)]);
        assert!(!has(&t, &s, 2, PERM_ENTER));
    }

    #[test]
    fn deny_traverse_here_blocks_every_channel_below() {
        let mut t = default_tree();
        t.add(1, 0).add(2, 1);
        t.entries(1, vec![group_entry("all", true, false, 0, PERM_TRAVERSE)]);
        let s = Subj::default();
        assert_eq!(evaluate(&t, &s, 2), PERM_NONE);
        assert_eq!(evaluate(&t, &s, 1), PERM_NONE);
        assert_ne!(evaluate(&t, &s, 0), PERM_NONE);
    }

    #[test]
    fn write_keeps_a_user_in_a_channel_whose_traverse_is_denied() {
        let mut t = default_tree();
        t.add(1, 0);
        t.entries(
            1,
            vec![group_entry("all", true, true, PERM_WRITE, PERM_TRAVERSE)],
        );
        assert_ne!(evaluate(&t, &Subj::default(), 1), PERM_NONE);
    }

    #[test]
    fn a_channel_that_does_not_inherit_resets_to_the_default() {
        let mut t = default_tree();
        t.add(1, 0);
        t.entries(
            0,
            vec![group_entry(
                "all",
                true,
                true,
                PERM_KICK | PERM_WHISPER,
                PERM_SPEAK,
            )],
        );
        t.add(2, 1);
        t.no_inherit(2);
        let s = Subj::default();
        assert!(!has_bits(evaluate(&t, &s, 1), PERM_SPEAK));
        assert!(
            has_bits(evaluate(&t, &s, 2), PERM_SPEAK),
            "reset to the default"
        );
    }

    #[test]
    fn a_user_entry_matches_the_registered_id_only() {
        let mut t = default_tree();
        t.add(1, 0);
        t.entries(1, vec![user_entry(5, true, true, 0, PERM_SPEAK)]);
        let five = Subj {
            user: 5,
            ..Default::default()
        };
        let guest = Subj::default();
        assert!(!has_bits(evaluate(&t, &five, 1), PERM_SPEAK));
        assert!(has_bits(evaluate(&t, &guest, 1), PERM_SPEAK));
    }

    #[test]
    fn group_expressions() {
        let mut t = default_tree();
        t.add(1, 0).add(2, 1);
        let s = Subj {
            user: 3,
            channel: 2,
            tokens: vec!["Secret".into()],
            fp: "ab12".into(),
            ..Default::default()
        };
        let guest = Subj {
            channel: 1,
            ..Default::default()
        };
        for (expr, who_s, who_guest) in [
            ("all", true, true),
            ("none", false, false),
            ("auth", true, false),
            ("!auth", false, true),
            ("strong", true, true),
            ("in", true, false),
            ("out", false, true),
            ("#secret", true, false),
            ("!#secret", false, true),
            ("$AB12", true, false),
            ("$ab13", false, false),
        ] {
            assert_eq!(is_member(&t, 2, 2, expr, &s), who_s, "{expr} for s");
            assert_eq!(
                is_member(&t, 2, 2, expr, &guest),
                who_guest,
                "{expr} for guest"
            );
        }
        // Equivalent Unicode tokens, the table of Go's
        // server/internal/acl/unicode_token_test.go (strings.EqualFold).
        for (token, group, want) in [
            ("ſecret", "#SECRET", true),
            ("ΣΟΦΟΣ", "#σοφος", true),
            ("ΣΟΦΟΣ", "#σοφοσ", true),
            ("\u{212A}pass", "#kpass", true),
            ("ϐeta", "#Βeta", true),
            ("ẞ", "#ß", true),
            ("tokén", "#TOKÉN", true),
            ("İstanbul", "#istanbul", false),
            ("i\u{307}stanbul", "#İstanbul", false),
            ("straße", "#STRASSE", false),
            ("token", "#tokén", false),
        ] {
            let holder = Subj {
                user: 3,
                channel: 2,
                tokens: vec![token.into()],
                ..Default::default()
            };
            assert_eq!(
                is_member(&t, 2, 2, group, &holder),
                want,
                "token {token:?}, group {group:?}"
            );
        }
        // The empty name is false, even inverted.
        assert!(!is_member(&t, 2, 2, "", &s));
        assert!(!is_member(&t, 2, 2, "!", &s));
        // `~` evaluates in the ACL's channel rather than the target.
        assert!(is_member(&t, 2, 1, "in", &s) == (s.channel == 2));
        assert!(
            !is_member(&t, 2, 1, "~in", &s),
            "s is in 2, the ACL is on 1"
        );
        assert!(is_member(&t, 2, 2, "~in", &s));
    }

    #[test]
    fn sub_groups() {
        let mut t = default_tree();
        t.add(1, 0).add(2, 1).add(3, 2);
        // A user in channel 3: depth 3 below the root.
        let s = Subj {
            channel: 3,
            ..Default::default()
        };
        // From the root: descendants from depth 1 to 1000.
        assert!(is_member(&t, 0, 0, "sub", &s));
        // Exactly 3 levels below the evaluated channel.
        assert!(is_member(&t, 0, 0, "sub,0,3,3", &s));
        assert!(!is_member(&t, 0, 0, "sub,0,1,2", &s));
        // The evaluated channel is not on the user's path: murmur's RET_FALSE.
        let other = Subj {
            channel: 1,
            ..Default::default()
        };
        assert!(!is_member(&t, 2, 2, "sub", &other));
        assert!(is_member(&t, 2, 2, "!sub", &other), "inverted RET_FALSE");
        // An offset past the chain.
        assert!(!is_member(&t, 0, 0, "sub,5", &s));
    }

    #[test]
    fn group_members_follow_inherit_inheritable_add_remove() {
        let mut t = default_tree();
        t.add(1, 0).add(2, 1).add(3, 2);
        t.groups(0, vec![named("mods", true, true, &[1, 2, 3], &[])]);
        t.groups(1, vec![named("mods", true, true, &[4], &[2])]);
        // Channel 2 is not inheritable below: a stop for 3.
        t.groups(2, vec![named("mods", false, false, &[9], &[])]);
        assert_eq!(group_members(&t, 0, "mods"), vec![1, 2, 3]);
        assert_eq!(group_members(&t, 1, "mods"), vec![1, 3, 4]);
        assert_eq!(
            group_members(&t, 2, "mods"),
            vec![9],
            "inherit=false stops the walk"
        );
        // Channel 3 has no own definition and channel 2's is not inheritable.
        assert_eq!(group_members(&t, 3, "mods"), Vec::<UserId>::new());
        assert_eq!(group_members(&t, 0, "nope"), Vec::<UserId>::new());
    }

    #[test]
    fn a_later_group_definition_replaces_an_earlier_one() {
        let mut t = default_tree();
        t.groups(
            0,
            vec![
                named("g", true, true, &[1], &[]),
                named("g", true, true, &[2], &[]),
            ],
        );
        assert_eq!(group_members(&t, 0, "g"), vec![2]);
    }

    #[test]
    fn a_named_group_entry_grants_to_its_members() {
        let mut t = default_tree();
        t.add(1, 0);
        t.groups(0, vec![named("djs", true, true, &[8], &[])]);
        t.entries(
            1,
            vec![group_entry("djs", true, true, PERM_WHISPER, PERM_SPEAK)],
        );
        let dj = Subj {
            user: 8,
            ..Default::default()
        };
        let other = Subj {
            user: 9,
            ..Default::default()
        };
        assert!(!has_bits(evaluate(&t, &dj, 1), PERM_SPEAK));
        assert!(has_bits(evaluate(&t, &other, 1), PERM_SPEAK));
    }

    #[test]
    fn a_parent_cycle_does_not_hang() {
        let mut t = FakeTree::new();
        t.add(1, 2).add(2, 1);
        let _ = evaluate(&t, &Subj::default(), 1);
        let _ = group_members(&t, 1, "x");
        let _ = effective(&t, 1);
    }

    #[test]
    fn the_cache_follows_invalidation() {
        let mut t = default_tree();
        t.add(1, 0);
        let s = Subj {
            session: 4,
            ..Default::default()
        };
        let mut c = Cache::new();
        assert!(c.has(&t, &s, 1, PERM_SPEAK));
        assert_eq!(c.peek(4, 1), Some(evaluate(&t, &s, 1)));
        t.entries(1, vec![group_entry("all", true, true, 0, PERM_SPEAK)]);
        assert!(c.has(&t, &s, 1, PERM_SPEAK), "stale until invalidated");
        c.invalidate();
        assert_eq!(c.peek(4, 1), None);
        assert!(!c.has(&t, &s, 1, PERM_SPEAK));
        c.forget(4);
        assert_eq!(c.peek(4, 1), None);
        assert_eq!(c.generation(), 1);
    }

    #[test]
    fn effective_acl_lists_inherited_entries_first() {
        let mut t = default_tree();
        t.add(1, 0);
        t.entries(1, vec![group_entry("all", true, false, PERM_WHISPER, 0)]);
        let e = effective(&t, 1);
        assert!(e.inherit_acl);
        // Root's two entries that apply to subs come first (admin, auth), the
        // here-only `all` entry of the root does not; then the channel's own.
        let from: Vec<(ChannelId, bool)> =
            e.entries.iter().map(|x| (x.from, x.inherited)).collect();
        assert_eq!(from, vec![(0, true), (0, true), (1, false)]);
        assert_eq!(e.groups.len(), 1);
        assert_eq!(e.groups[0].group.name, "admin");
        assert!(e.groups[0].inherited);
        let root = effective(&t, 0);
        assert_eq!(
            root.entries.len(),
            3,
            "a channel's own entries include here-only"
        );
        assert!(!root.groups[0].inherited);
    }

    #[test]
    fn effective_stops_at_a_non_inheriting_ancestor() {
        let mut t = default_tree();
        t.add(1, 0).add(2, 1);
        t.no_inherit(1);
        t.entries(1, vec![group_entry("all", true, true, PERM_WHISPER, 0)]);
        let e = effective(&t, 2);
        let from: Vec<ChannelId> = e.entries.iter().map(|x| x.from).collect();
        assert_eq!(
            from,
            vec![1],
            "the root is above the non-inheriting channel"
        );
    }

    #[test]
    fn root_only_bits_come_from_root_entries_aimed_at_the_root() {
        let mut t = default_tree();
        t.add(1, 0);
        // Granted on a child: root-only bits are ignored there.
        t.entries(1, vec![group_entry("all", true, true, PERM_KICK, 0)]);
        assert!(!has(&t, &Subj::default(), 1, PERM_KICK));
        // Granted on the root for everyone below.
        let mut t2 = default_tree();
        t2.add(1, 0);
        t2.entries(0, vec![group_entry("all", true, true, PERM_KICK, 0)]);
        assert!(has(&t2, &Subj::default(), 0, PERM_KICK));
        assert!(
            has(&t2, &Subj::default(), 1, PERM_KICK),
            "checked in the root"
        );
    }

    #[test]
    fn perm_cached_is_never_part_of_the_answer() {
        let t = default_tree();
        let s = Subj::default();
        assert!(has(&t, &s, 0, PERM_CACHED | PERM_SPEAK));
        assert_eq!(evaluate(&t, &s, 0) & PERM_CACHED, 0);
    }
}
