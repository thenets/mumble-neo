//! Channel ACLs (Go: `state/handle_acl.go` and `acl_support.go`): `AclGet`,
//! `AclSet` and `QueryUsers`, with Go's permission checks, limits, codes and
//! messages. The permission engine itself is `crate::acl`.

use super::*;

/// Limits on what one `AclSet` / `QueryUsers` may carry. They only bound
/// memory and store work; murmur has none.
const MAX_ACL_ENTRIES: usize = 512;
const MAX_ACL_GROUPS: usize = 256;
const MAX_GROUP_MEMBERS: usize = 4096;
const MAX_GROUP_NAME: usize = 64;
const MAX_GROUP_EXPR: usize = 256;
const MAX_QUERY_USERS: usize = 64;

/// The built-in group names a channel may not define.
const SPECIAL_GROUPS: &[&str] = &["none", "all", "auth", "strong", "in", "out", "sub"];

/// No control or white space characters (Go: `aclPrintable`; a `String` is
/// already valid UTF-8).
fn printable(s: &str) -> bool {
    !s.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// The name of a group a channel defines: printable, no prefix character, no
/// comma, not a built-in group (Go: `aclValidGroupName`).
fn valid_group_name(name: &str) -> bool {
    if name.is_empty() || name.len() > MAX_GROUP_NAME || !printable(name) {
        return false;
    }
    if matches!(name.as_bytes()[0], b'!' | b'~' | b'#' | b'$') || name.contains(',') {
        return false;
    }
    // Go's strings.ToLower, char by char ("İ" is "i").
    !SPECIAL_GROUPS.contains(&store::norm_fp(name).as_str())
}

/// An ACL entry's group expression: any run of the prefixes `! ~ # $`, then
/// a token / fingerprint (after `#` or `$`), a built-in group (`sub` may take
/// up to three comma-separated integers), or a group name (Go:
/// `aclValidGroupExpr`).
fn valid_group_expr(expr: &str) -> bool {
    if expr.is_empty() || expr.len() > MAX_GROUP_EXPR || expr.chars().any(char::is_control) {
        return false;
    }
    let mut name = expr;
    let (mut is_token, mut is_hash) = (false, false);
    while let Some(b) = name.as_bytes().first() {
        match b {
            b'#' => is_token = true,
            b'$' => is_hash = true,
            b'!' | b'~' => {}
            _ => break,
        }
        name = &name[1..];
    }
    if name.is_empty() || (is_token && is_hash) {
        return false;
    }
    if is_token || is_hash {
        return true; // tokens may contain spaces
    }
    if !printable(name) {
        return false;
    }
    if name == "sub" || name.starts_with("sub,") {
        let args: Vec<&str> = name.split(',').skip(1).collect();
        // strconv.ParseInt(a, 10, 32) takes a sign, like i32's parser.
        return args.len() <= 3
            && args
                .iter()
                .all(|a| a.is_empty() || a.parse::<i32>().is_ok());
    }
    if SPECIAL_GROUPS.contains(&name) {
        return true;
    }
    !name.contains(',') && name.len() <= MAX_GROUP_NAME
}

fn ids_u32(ids: &[UserId]) -> Vec<u32> {
    ids.iter().map(|id| *id as u32).collect()
}

fn invalid(msg: impl Into<String>) -> Status {
    status(pb::Code::InvalidArgument, msg)
}

impl State {
    /// murmur's msgACL check: Write in the channel, or Write in the root (so
    /// a channel owner cannot lock the administrators out).
    fn can_edit_acl(&mut self, session: u32, ch: ChannelId) -> Res {
        if self.has(session, ch, acl::PERM_WRITE)
            || self.has(session, store::ROOT_CHANNEL, acl::PERM_WRITE)
        {
            return Ok(());
        }
        Err(denied(acl::PERM_WRITE, ch))
    }

    /// `AclGet` (Go: `handleAclGet`): Write on the channel; replies
    /// `AclState`, inherited entries and groups included.
    pub(super) fn acl_get(&mut self, call: &mut Call, m: pb::AclGet) -> Res {
        let ch = self.channel_id(m.channel_id)?;
        self.can_edit_acl(call.session, ch)?;
        let eff = acl::effective(&self.chans, ch);
        let mut out = pb::AclState {
            channel_id: ch as u32,
            inherit_acls: eff.inherit_acl,
            ..Default::default()
        };
        for g in &eff.groups {
            out.groups.push(pb::Group {
                name: g.group.name.clone(),
                inherited: g.inherited,
                inherit: g.group.inherit,
                inheritable: g.group.inheritable,
                add: ids_u32(&g.group.add),
                remove: ids_u32(&g.group.remove),
                inherited_members: ids_u32(&g.inherited_members),
            });
        }
        for e in &eff.entries {
            let (user_id, group) = match e.entry.user_id {
                Some(uid) => (Some(uid as u32), None),
                None => (None, Some(e.entry.group.clone())),
            };
            out.acls.push(pb::AclEntry {
                apply_here: e.entry.apply_here,
                apply_subs: e.entry.apply_subs,
                inherited: e.inherited,
                user_id,
                group,
                grant: e.entry.grant as u64,
                deny: e.entry.deny as u64,
            });
        }
        call.replied = true;
        self.send_msg(call.session, call.req, Out::Acl(out));
        Ok(())
    }

    /// `AclSet` (Go: `handleAclSet`): Write on the channel; replaces its own
    /// entries and groups, persists them, then flushes everyone's
    /// permissions and re-evaluates suppress, `can_enter` and
    /// `enter_restricted`.
    pub(super) fn acl_set(&mut self, call: &Call, m: pb::AclSet) -> Res {
        let ch = self.channel_id(m.channel_id)?;
        self.can_edit_acl(call.session, ch)?;
        if self.chans.0[&ch].ch.temporary {
            return Err(status(
                pb::Code::TemporaryChannel,
                "temporary channels have no editable ACL",
            ));
        }
        let mut next = self.parse_acl(&m)?;

        // murmur: if the editor would lose Write here, give them Write and
        // Traverse in this channel so they can still undo the change.
        let keeps = {
            let c = self.chans.0.get_mut(&ch).unwrap();
            let old = std::mem::replace(&mut c.acl, next.clone());
            let old_inherit = std::mem::replace(&mut c.ch.inherit_acl, next.inherit_acl);
            let p = acl::evaluate(&self.chans, &self.clients[&call.session], ch);
            let c = self.chans.0.get_mut(&ch).unwrap();
            c.acl = old;
            c.ch.inherit_acl = old_inherit;
            p & acl::PERM_WRITE != 0
        };
        if !keeps {
            let me = &self.clients[&call.session];
            let mut e = store::AclEntry {
                apply_here: true,
                grant: acl::PERM_WRITE | acl::PERM_TRAVERSE,
                ..Default::default()
            };
            if me.user_id != 0 {
                e.user_id = Some(me.user_id);
            } else {
                e.group = format!("${}", me.fingerprint);
            }
            next.entries.push(e);
        }

        match self.opts.store.set_acl(ch, &next) {
            Ok(()) => {}
            Err(StoreError::Conflict) => return Err(invalid("duplicate group names")),
            Err(e) => {
                self.log(&format!("state: store ACL: channel={ch}: {e}"));
                return Err(status(pb::Code::Internal, "could not store the ACL"));
            }
        }
        let (n_entries, n_groups) = (next.entries.len(), next.groups.len());
        let c = self.chans.0.get_mut(&ch).unwrap();
        c.ch.inherit_acl = next.inherit_acl;
        c.acl = next;
        self.log(&format!(
            "ACL updated: channel={ch} by={} entries={n_entries} groups={n_groups}",
            call.session
        ));
        self.acl_changed();
        Ok(())
    }

    /// Validates an `AclSet` and converts it, dropping inherited entries and
    /// groups and (like murmur's removeInvalidUserIDs) user ids that are not
    /// registered (Go: `parseACL`).
    fn parse_acl(&self, m: &pb::AclSet) -> Res<ChannelAcl> {
        let mut out = ChannelAcl {
            inherit_acl: m.inherit_acls,
            ..Default::default()
        };
        if m.acls.len() > MAX_ACL_ENTRIES {
            return Err(invalid(format!("at most {MAX_ACL_ENTRIES} ACL entries")));
        }
        if m.groups.len() > MAX_ACL_GROUPS {
            return Err(invalid(format!("at most {MAX_ACL_GROUPS} groups")));
        }

        // Every user id the request names, resolved in one batched query.
        let mut ids: Vec<UserId> = Vec::new();
        let mut total = 0;
        for g in &m.groups {
            total += g.add.len() + g.remove.len();
            ids.extend(g.add.iter().chain(&g.remove).map(|id| UserId::from(*id)));
        }
        if total > MAX_GROUP_MEMBERS {
            return Err(invalid(format!(
                "at most {MAX_GROUP_MEMBERS} group members in total"
            )));
        }
        ids.extend(m.acls.iter().filter_map(|e| e.user_id.map(UserId::from)));
        let mut known: BTreeSet<UserId> = BTreeSet::new();
        if !ids.is_empty() {
            let users = self.opts.store.users_by_ids(&ids).map_err(|e| {
                self.log(&format!("state: look up users for ACL: {e}"));
                status(pb::Code::Internal, "could not look up users")
            })?;
            known.extend(users.iter().map(|u| u.id));
        }
        let members = |ids: &[u32]| {
            let mut out: Vec<UserId> = Vec::new();
            for id in ids {
                let id = UserId::from(*id);
                if known.contains(&id) && !out.contains(&id) {
                    out.push(id);
                }
            }
            out
        };

        let mut names: BTreeSet<&str> = BTreeSet::new();
        for g in &m.groups {
            if g.inherited && g.add.is_empty() && g.remove.is_empty() && g.inherit && g.inheritable
            {
                // An echo of an inherited group the channel does not define
                // itself (AclGet shows it with these defaults): defining it
                // locally like this would mean the same, so it is dropped. An
                // inherited group with local changes is the channel's own
                // definition and is kept.
                continue;
            }
            if !valid_group_name(&g.name) {
                return Err(invalid(format!(
                    "invalid group name {}",
                    crate::relay::go_quote(&g.name)
                )));
            }
            if !names.insert(g.name.as_str()) {
                return Err(invalid(format!(
                    "group {} defined twice",
                    crate::relay::go_quote(&g.name)
                )));
            }
            if g.add.len() + g.remove.len() > MAX_GROUP_MEMBERS {
                return Err(invalid(format!(
                    "group {} has too many members",
                    crate::relay::go_quote(&g.name)
                )));
            }
            out.groups.push(Group {
                name: g.name.clone(),
                inherit: g.inherit,
                inheritable: g.inheritable,
                add: members(&g.add),
                remove: members(&g.remove),
            });
        }

        for e in &m.acls {
            if e.inherited {
                continue;
            }
            if e.user_id.is_some() == e.group.is_some() {
                return Err(invalid(
                    "an ACL entry needs exactly one of user_id and group",
                ));
            }
            if (e.grant | e.deny) & !(acl::PERM_ALL as u64) != 0 {
                return Err(invalid("unknown permission bits"));
            }
            let mut me = store::AclEntry {
                apply_here: e.apply_here,
                apply_subs: e.apply_subs,
                grant: e.grant as i64,
                deny: e.deny as i64,
                ..Default::default()
            };
            match (&e.user_id, &e.group) {
                (Some(uid), _) => {
                    let uid = UserId::from(*uid);
                    if !known.contains(&uid) {
                        continue; // murmur drops entries for unknown users
                    }
                    me.user_id = Some(uid);
                }
                (None, Some(g)) => {
                    if !valid_group_expr(g) {
                        return Err(invalid(format!(
                            "invalid group expression {}",
                            crate::relay::go_quote(g)
                        )));
                    }
                    me.group = g.clone();
                }
                (None, None) => unreachable!("checked above"),
            }
            out.entries.push(me);
        }
        Ok(out)
    }

    /// `QueryUsers` (Go: `handleQueryUsers`): replies `QueryUsersResult`
    /// resolving registered ids and names (at most 64, two batched store
    /// reads), in request order; unknown ones are skipped.
    pub(super) fn query_users(&mut self, call: &mut Call, m: pb::QueryUsers) -> Res {
        if m.ids.len() + m.names.len() > MAX_QUERY_USERS {
            return Err(invalid(format!("at most {MAX_QUERY_USERS} ids and names")));
        }
        let failed = |st: &State, e: StoreError| {
            st.log(&format!("state: query users: {e}"));
            status(pb::Code::Internal, "could not look up users")
        };
        let mut by_id: BTreeMap<UserId, RegisteredUser> = BTreeMap::new();
        let mut by_name: BTreeMap<String, RegisteredUser> = BTreeMap::new();
        if !m.ids.is_empty() {
            let ids: Vec<UserId> = m.ids.iter().map(|id| UserId::from(*id)).collect();
            let us = self
                .opts
                .store
                .users_by_ids(&ids)
                .map_err(|e| failed(self, e))?;
            for u in us {
                by_id.insert(u.id, u);
            }
        }
        if !m.names.is_empty() {
            let names: Vec<&str> = m.names.iter().map(String::as_str).collect();
            let us = self
                .opts
                .store
                .users_by_names(&names)
                .map_err(|e| failed(self, e))?;
            for u in us {
                by_name.insert(store::fold_name(&u.name), u);
            }
        }
        let mut out = pb::QueryUsersResult::default();
        let found = m
            .ids
            .iter()
            .filter_map(|id| by_id.get(&UserId::from(*id)))
            .chain(
                m.names
                    .iter()
                    .filter_map(|n| by_name.get(&store::fold_name(n))),
            );
        for u in found {
            out.ids.push(u.id as u32);
            out.names.push(u.name.clone());
        }
        call.replied = true;
        self.send_msg(call.session, call.req, Out::QueryUsers(out));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_names_follow_go() {
        for bad in [
            "", "all", "Auth", "sub", "#x", "!x", "~x", "$x", "a,b", "a b", "\u{130}n",
        ] {
            assert!(!valid_group_name(bad), "{bad:?} accepted");
        }
        for good in ["mods", "x!", "Ünïcode", "admin"] {
            assert!(valid_group_name(good), "{good:?} rejected");
        }
        assert!(!valid_group_name(&"x".repeat(65)));
    }

    #[test]
    fn group_expressions_follow_go() {
        for bad in [
            "",
            "!",
            "~!#",
            "a,b",
            "sub,x",
            "sub,1,2,3,4",
            "#$x",
            "has space",
            "ctl\u{1}",
            "#ctl\u{1}",
        ] {
            assert!(!valid_group_expr(bad), "{bad:?} accepted");
        }
        for good in [
            "all",
            "auth",
            "in",
            "out",
            "none",
            "strong",
            "~in",
            "!~sub,1",
            "sub",
            "sub,-1,2,3",
            "sub,,1",
            "sub,+1",
            "!#tok",
            "#my token",
            "$abc",
            "admin",
            "~mods",
            "!admin",
        ] {
            assert!(valid_group_expr(good), "{good:?} rejected");
        }
    }
}
