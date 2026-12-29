//! Account administration (Go: `state/handle_registration.go`,
//! `registration_support.go` and `accounts.go`): `RegisterUser`,
//! `UserListGet`, `UserListUpdate` (rename and delete), `KeyList` and
//! `KeyRemove`, with Go's permission checks, codes and messages; and the
//! account expiry of `-account-retention` (Go's `PruneAccounts`), which
//! shares `delete_account` with a delete.

use super::*;

/// When account `u` was last used: the latest of its key use, last seen and
/// creation times (0 when none is known; Go: `lastUse`).
fn last_use(u: &RegisteredUser) -> i64 {
    u.last_used.max(u.last_seen).max(u.created)
}

impl State {
    /// The most accounts one expiry turn deletes while holding the state, so
    /// a large backlog does not stall it (Go: `pruneAccountsBatch`).
    pub const PRUNE_ACCOUNTS_BATCH: usize = 64;

    /// The candidates of an expiry run: the accounts of `users` last used
    /// (and used at all) before `cutoff` (ns), other than `protected` (the
    /// holders of `-admin-fingerprints` keys). Go: `PruneAccounts`.
    pub fn stale_accounts(
        users: &[RegisteredUser],
        cutoff: i64,
        protected: &BTreeSet<UserId>,
    ) -> Vec<UserId> {
        users
            .iter()
            .filter(|u| {
                let last = last_use(u);
                last != 0 && last < cutoff && !protected.contains(&u.id)
            })
            .map(|u| u.id)
            .collect()
    }

    /// The accounts `-account-retention` never deletes, whatever their age:
    /// those online now and those named in any channel's ACL (a group
    /// member, the admin group's too, or a user entry), so expiry cannot
    /// lock an admin out (Go: `keptAccounts`). Accounts holding an
    /// `-admin-fingerprints` key are kept by the caller.
    fn kept_accounts(&self) -> BTreeSet<UserId> {
        let mut kept: BTreeSet<UserId> = self
            .clients
            .values()
            .filter(|c| c.user_id != 0)
            .map(|c| c.user_id)
            .collect();
        for ch in self.chans.0.values() {
            kept.extend(ch.acl.entries.iter().filter_map(|e| e.user_id));
            for g in &ch.acl.groups {
                kept.extend(g.add.iter().chain(&g.remove).copied());
            }
        }
        kept
    }

    /// `-account-retention` and the `-admin-fingerprints`, for the expiry
    /// run that works mostly without the state.
    pub fn account_expiry_inputs(&self) -> (std::time::Duration, Vec<String>) {
        (
            self.cfg.account_retention,
            self.super_fps.iter().cloned().collect(),
        )
    }

    /// Deletes those of `ids` that are still unused since before `cutoff`
    /// (ns) and not kept, re-reading each, since a session may have come and
    /// gone since the candidates were listed (Go: `expireAccounts`). Returns
    /// how many were deleted, and the error that stopped it, if any.
    pub fn expire_accounts(&mut self, ids: &[UserId], cutoff: i64) -> (usize, Option<String>) {
        let kept = self.kept_accounts();
        let users = match self.opts.store.users_by_ids(ids) {
            Ok(u) => u,
            Err(e) => return (0, Some(format!("re-read users: {e}"))),
        };
        let mut n = 0;
        let mut err = None;
        for u in users {
            if kept.contains(&u.id) || last_use(&u) >= cutoff {
                continue;
            }
            match self.delete_account(u.id, 0) {
                Ok(()) | Err(StoreError::NotFound) => {}
                Err(e) => {
                    err = Some(format!("delete user: {e}"));
                    break;
                }
            }
            self.log(&format!(
                "registration expired: user_id={} name={:?} last_used={}",
                u.id,
                u.name,
                last_use(&u)
            ));
            n += 1;
        }
        if n > 0 {
            self.acl_changed();
        }
        (n, err)
    }

    /// The sessions of registered account `uid`, by session id (none for 0).
    /// The sessions of registered account `uid`, by session id (none for 0).
    pub(super) fn clients_of_user(&self, uid: UserId) -> Vec<u32> {
        if uid == 0 {
            return Vec::new();
        }
        self.clients
            .values()
            .filter(|c| c.user_id == uid)
            .map(|c| c.session)
            .collect()
    }

    /// ADMIN_PROTECTED when account `uid` holds an `-admin-fingerprints` key
    /// and `actor` is not a superuser: such an account cannot be renamed,
    /// deleted or have keys removed, online or not.
    fn protected_account(&self, actor: u32, uid: UserId) -> Res {
        if self.clients[&actor].super_user || self.super_fps.is_empty() {
            return Ok(());
        }
        let keys = self
            .opts
            .store
            .user_keys(uid)
            .map_err(|e| self.store_status("list keys", e))?;
        if keys
            .iter()
            .any(|k| self.super_fps.contains(&store::norm_fp(&k.fingerprint)))
        {
            return Err(status(
                pb::Code::AdminProtected,
                "the account belongs to a protected administrator",
            ));
        }
        Ok(())
    }

    /// Maps a store error to the request's status (Go: `storeStatus`).
    pub(super) fn store_status(&self, what: &str, e: StoreError) -> Status {
        match e {
            StoreError::Conflict => status(pb::Code::Conflict, format!("{what}: conflict")),
            StoreError::NotFound => status(pb::Code::NotFound, format!("{what}: not found")),
            e => {
                self.log(&format!("state: {what}: {e}"));
                status(pb::Code::Internal, format!("{what} failed"))
            }
        }
    }

    /// Turns an online session into an unregistered one and tells everyone
    /// (`UserState{user_id: 0}`). The caller runs `acl_changed` (or
    /// `session_perms_changed`).
    fn unregister(&mut self, session: u32, actor: u32) {
        let Some(c) = self.clients.get_mut(&session) else {
            return;
        };
        if c.user_id == 0 {
            return;
        }
        c.user_id = 0;
        self.broadcast(user_msg(pb::UserState {
            session,
            user_id: Some(0),
            actor,
            ..Default::default()
        }));
    }

    /// Re-reads every channel's ACL from the store (after `delete_user`
    /// dropped `uid`'s group memberships and user entries); temporary
    /// channels, which are never stored, have `uid` stripped in memory. The
    /// caller runs `acl_changed`.
    fn reload_acls(&mut self, uid: UserId) -> Result<(), StoreError> {
        let mut acls = self.opts.store.acls()?;
        for (id, ch) in self.chans.0.iter_mut() {
            if ch.ch.temporary {
                ch.acl = without_user(&ch.acl, uid);
                continue;
            }
            let mut cacl = acls.remove(id).unwrap_or_default();
            cacl.inherit_acl = ch.ch.inherit_acl;
            ch.acl = cacl;
        }
        Ok(())
    }

    /// Deletes registered account `uid` with what the store keeps for it
    /// (keys, group memberships, user ACL entries), drops its pending link
    /// codes and turns its online sessions into unregistered ones (Go:
    /// `deleteAccount`). The caller runs `acl_changed`.
    fn delete_account(&mut self, uid: UserId, actor: u32) -> Result<(), StoreError> {
        self.opts.store.delete_user(uid)?;
        self.drop_link_codes(uid);
        if let Err(e) = self.reload_acls(uid) {
            self.log(&format!(
                "state: reload ACLs after user delete: user={uid}: {e}"
            ));
        }
        for s in self.clients_of_user(uid) {
            self.unregister(s, actor);
        }
        Ok(())
    }

    /// `RegisterUser` (Go: `handleRegisterUser`): SelfRegister for yourself,
    /// Register for another; refused with REGISTRATION_LIMIT once
    /// `-max-registered-users` accounts exist; creates the account with the
    /// session's name, comment, avatar and key; broadcasts
    /// `UserState{user_id}`; the Result carries the session.
    pub(super) fn register_user(&mut self, call: &mut Call, m: pb::RegisterUser) -> Res {
        let t = self.target(call, m.session)?;
        let perm = if t == call.session {
            acl::PERM_SELF_REGISTER
        } else {
            acl::PERM_REGISTER
        };
        self.need(call.session, store::ROOT_CHANNEL, perm)?;
        let c = &self.clients[&t];
        if c.user_id != 0 {
            return Err(Status {
                session: t,
                ..status(pb::Code::Conflict, "already registered")
            });
        }
        if c.fingerprint.is_empty() {
            return Err(Status {
                session: t,
                ..status(pb::Code::InvalidArgument, "the session has no identity key")
            });
        }
        let now = self.now();
        let store = self.opts.store.clone();
        let limit = self.cfg.max_registered_users;
        if limit > 0 {
            let n = store
                .user_count()
                .map_err(|e| self.store_status("count users", e))?;
            if n >= i64::from(limit) {
                return Err(Status {
                    session: t,
                    ..status(
                        pb::Code::RegistrationLimit,
                        format!("the server already has its limit of {limit} registered users"),
                    )
                });
            }
        }
        let c = &self.clients[&t];
        let created = store.create_user(
            &RegisteredUser {
                name: c.name.clone(),
                comment: c.comment.clone(),
                comment_hash: c.comment_hash,
                avatar_hash: c.avatar_hash,
                created: now,
                last_channel: c.channel,
                ..Default::default()
            },
            &UserKey {
                fingerprint: c.fingerprint.clone(),
                spki: c.public_key.clone(),
                added: now,
                last_used: now,
                ..Default::default()
            },
        );
        let uid = match created {
            Ok(uid) => uid,
            Err(StoreError::Conflict) => {
                return Err(Status {
                    session: t,
                    ..status(pb::Code::Conflict, "that name or key is already registered")
                });
            }
            Err(e) => {
                self.log(&format!("state: register user: session={t}: {e}"));
                return Err(status(pb::Code::Internal, "registration failed"));
            }
        };
        let name = {
            let c = self.clients.get_mut(&t).unwrap();
            c.user_id = uid;
            c.name.clone()
        };
        self.broadcast(user_msg(pb::UserState {
            session: t,
            user_id: Some(uid as u32),
            actor: call.session,
            ..Default::default()
        }));
        self.session_perms_changed(t);
        self.log(&format!(
            "user registered: session={t} name={name:?} user_id={uid} by={}",
            call.session
        ));
        call.result = Some(pb::Result {
            code: pb::Code::Ok as i32,
            session: t,
            ..Default::default()
        });
        Ok(())
    }

    /// `UserListGet` (Go: `handleUserListGet`): Register in the root; replies
    /// `UserList`, by user id. An online account shows the channel it is in
    /// and no last-seen time.
    pub(super) fn user_list_get(&mut self, call: &mut Call) -> Res {
        self.need(call.session, store::ROOT_CHANNEL, acl::PERM_REGISTER)?;
        let store = self.opts.store.clone();
        let mut users = store
            .users()
            .map_err(|e| self.store_status("list users", e))?;
        users.sort_by_key(|u| u.id);
        let counts = store
            .key_counts()
            .map_err(|e| self.store_status("count keys", e))?;
        let mut out = pb::UserList {
            users: Vec::with_capacity(users.len()),
        };
        for u in &users {
            let mut e = pb::user_list::Entry {
                user_id: u.id as u32,
                name: u.name.clone(),
                last_channel: u.last_channel as u32,
                key_count: counts.get(&u.id).copied().unwrap_or(0) as u32,
                ..Default::default()
            };
            if let Some(s) = self.clients_of_user(u.id).first() {
                e.last_channel = self.clients[s].channel as u32;
            } else if u.last_seen != 0 {
                e.last_seen_unix = u.last_seen.div_euclid(1_000_000_000);
            }
            out.users.push(e);
        }
        call.replied = true;
        self.send_msg(call.session, call.req, Out::UserList(out));
        Ok(())
    }

    /// `UserListUpdate` (Go: `handleUserListUpdate`): Register in the root;
    /// renames (name rules, uniqueness among accounts and online users) or
    /// deletes a registration. A protected administrator's account, online
    /// or not, is left alone unless the caller is a superuser.
    pub(super) fn user_list_update(&mut self, call: &Call, m: pb::UserListUpdate) -> Res {
        self.need(call.session, store::ROOT_CHANNEL, acl::PERM_REGISTER)?;
        let uid = UserId::from(m.user_id);
        if uid == 0 {
            return Err(status(pb::Code::InvalidArgument, "user_id is required"));
        }
        if !m.remove && m.name.is_none() {
            return Err(status(pb::Code::InvalidArgument, "nothing to change"));
        }
        let store = self.opts.store.clone();
        let mut u = store.user(uid).map_err(|e| self.store_status("user", e))?;
        let online = self.clients_of_user(uid);
        for s in &online {
            self.protected(call.session, *s)?;
        }
        self.protected_account(call.session, uid)?;

        if m.remove {
            self.delete_account(uid, call.session)
                .map_err(|e| self.store_status("delete user", e))?;
            self.acl_changed();
            self.log(&format!(
                "registration removed: user_id={uid} name={:?} by={}",
                u.name, call.session
            ));
            return Ok(());
        }

        let name = sanitise_name(m.name.as_deref().unwrap_or(""));
        if name.is_empty() || !self.name_re.is_match(name.as_bytes()) {
            return Err(status(pb::Code::InvalidUsername, "invalid username"));
        }
        if name == u.name {
            return Ok(());
        }
        match store.user_by_name(&name) {
            Ok(other) if other.id != uid => {
                return Err(status(
                    pb::Code::Conflict,
                    "that name belongs to another registered user",
                ));
            }
            Ok(_) | Err(StoreError::NotFound) => {}
            Err(e) => return Err(self.store_status("name lookup", e)),
        }
        for c in self.clients.values() {
            if c.user_id != uid && same_name(&c.name, &name) {
                return Err(Status {
                    session: c.session,
                    ..status(pb::Code::Conflict, "that name is in use by an online user")
                });
            }
        }
        u.name = name.clone();
        store
            .update_user(&u)
            .map_err(|e| self.store_status("rename user", e))?;
        for s in online {
            if let Some(c) = self.clients.get_mut(&s) {
                c.name = name.clone();
            }
            self.broadcast(user_msg(pb::UserState {
                session: s,
                name: Some(name.clone()),
                actor: call.session,
                ..Default::default()
            }));
        }
        Ok(())
    }

    /// `KeyList` (Go: `handleKeyList`): your own account, or any with
    /// Register; replies `KeyListResult` (normalised fingerprints, sorted).
    pub(super) fn key_list(&mut self, call: &mut Call, m: pb::KeyList) -> Res {
        let own = self.clients[&call.session].user_id;
        let mut uid = own;
        if let Some(want) = m.user_id
            && UserId::from(want) != own
        {
            self.need(call.session, store::ROOT_CHANNEL, acl::PERM_REGISTER)?;
            uid = UserId::from(want);
        }
        if uid == 0 {
            return Err(status(pb::Code::NotRegistered, "not registered"));
        }
        let store = self.opts.store.clone();
        store.user(uid).map_err(|e| self.store_status("user", e))?;
        let keys = store
            .user_keys(uid)
            .map_err(|e| self.store_status("list keys", e))?;
        let mut fingerprints: Vec<String> = keys
            .iter()
            .map(|k| store::norm_fp(&k.fingerprint))
            .collect();
        fingerprints.sort();
        call.replied = true;
        self.send_msg(
            call.session,
            call.req,
            Out::Keys(pb::KeyListResult { fingerprints }),
        );
        Ok(())
    }

    /// `KeyRemove` (Go: `handleKeyRemove`): your own key, or any with
    /// Register; never the last key of an account, nor the key the caller is
    /// connected with. A session connected with the removed key is no longer
    /// the account.
    pub(super) fn key_remove(&mut self, call: &Call, m: pb::KeyRemove) -> Res {
        let fp = store::norm_fp(&m.fingerprint);
        if fp.is_empty() {
            return Err(status(pb::Code::InvalidArgument, "fingerprint is required"));
        }
        let store = self.opts.store.clone();
        let key = store
            .key_by_fingerprint(&fp)
            .map_err(|e| self.store_status("key", e))?;
        let me = &self.clients[&call.session];
        let own = me.user_id;
        let mine = me.fingerprint == fp;
        if key.user_id != own || own == 0 {
            self.need(call.session, store::ROOT_CHANNEL, acl::PERM_REGISTER)?;
        }
        if mine {
            return Err(status(
                pb::Code::Conflict,
                "you cannot remove the key you are connected with",
            ));
        }
        let using: Vec<u32> = self
            .clients_of_user(key.user_id)
            .into_iter()
            .filter(|s| self.clients[s].fingerprint == fp)
            .collect();
        for s in &using {
            self.protected(call.session, *s)?;
        }
        self.protected_account(call.session, key.user_id)?;
        match store.remove_key(&fp) {
            Ok(()) => {}
            Err(StoreError::Conflict) => {
                return Err(status(
                    pb::Code::Conflict,
                    "the last key of an account cannot be removed",
                ));
            }
            Err(e) => return Err(self.store_status("remove key", e)),
        }
        for s in using {
            self.unregister(s, call.session);
            self.session_perms_changed(s);
        }
        Ok(())
    }
}

/// Drops `uid`'s user entries and group memberships from an ACL (Go:
/// `withoutUser`).
fn without_user(acl: &ChannelAcl, uid: UserId) -> ChannelAcl {
    let mut out = ChannelAcl {
        inherit_acl: acl.inherit_acl,
        entries: acl
            .entries
            .iter()
            .filter(|e| e.user_id != Some(uid))
            .cloned()
            .collect(),
        groups: acl.groups.clone(),
    };
    for g in &mut out.groups {
        g.add.retain(|x| *x != uid);
        g.remove.retain(|x| *x != uid);
    }
    out
}
