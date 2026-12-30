//! The requests of an admitted session (Go: `state/dispatch.go` and the
//! `handle_*` files it routes to), all of them:
//!
//! * `UserStateChange` (`handle_users.go`): move, mute / deafen / suppress /
//!   priority, self flags, recording, comment, avatar reset, listening,
//!   plugin identity;
//! * `ChannelCreate`, `ChannelUpdate`, `ChannelRemove` (`handle_channels.go`);
//! * `TextMessageSend` (`handle_text.go`);
//! * `PermissionQuery`, `TokensSet`, `PluginDataSend`;
//! * `VoiceTargetSet`, `E2eeSenderKeys`, `E2eeKeyRequest`;
//! * screen shares and cameras (`requests/video.rs`), blobs
//!   (`requests/blobs.rs`);
//! * `RegisterUser`, `UserListGet`, `UserListUpdate`, `KeyList`,
//!   `KeyRemove` (`requests/accounts.rs`; `KeyLinkCreate` is in `state.rs`);
//! * `AclGet`, `AclSet`, `QueryUsers` (`requests/acls.rs`);
//! * `Kick`, `BanListGet`, `BanListSet` (`requests/bans.rs`);
//! * `Ping`, `UserStatsGet` (`requests/stats.rs`);
//! * `ServerConfigSet` (`requests/settings.rs`) and `ServerStatusGet`
//!   (`requests/status.rs`; Go's `monitor` part of the status is not
//!   ported).
//!
//! `KeyLinkCreate` is answered in `state.rs`, the handshake messages by the
//! session layer; anything else is `UNIMPLEMENTED`, as in Go.
//!
//! A handler validates everything first, persists second, then changes the
//! memory and broadcasts the deltas, as in Go. A failure is a [`Status`], which
//! becomes the `Result` of the request (when it has an id). Screen shares,
//! cameras and voice routing are not ported, so what Go does to them on a
//! move, a mute or a removal is not done here.

use super::*;
use pb::client_message::Msg;
use pb::server_message::Msg as Out;

mod accounts;
mod acls;
mod bans;
mod blobs;
mod settings;
mod stats;
mod status;
mod video;

/// Bounds the addressees of one text message.
const MAX_TEXT_TARGETS: usize = 256;
/// Bounds the attachments of one text message.
const MAX_ATTACHMENTS: usize = 16;
/// Bounds `plugin_context` and `plugin_identity`.
const MAX_PLUGIN_FIELD: usize = 256;
/// Bounds channel names (bytes).
const MAX_CHANNEL_NAME: usize = 512;
const MAX_TOKENS: usize = 64;
const MAX_TOKEN_LEN: usize = 256;
const MAX_PLUGIN_DATA_ID: usize = 100;
const MAX_PLUGIN_DATA: usize = 1000;
/// Receivers that left just before the message arrived are tolerated.
const PLUGIN_RECEIVER_SLACK: usize = 20;

const PERM_NAMES: &[(Perm, &str)] = &[
    (acl::PERM_WRITE, "Write"),
    (acl::PERM_TRAVERSE, "Traverse"),
    (acl::PERM_ENTER, "Enter"),
    (acl::PERM_SPEAK, "Speak"),
    (acl::PERM_MUTE_DEAFEN, "MuteDeafen"),
    (acl::PERM_MOVE, "Move"),
    (acl::PERM_MAKE_CHANNEL, "MakeChannel"),
    (acl::PERM_LINK_CHANNEL, "LinkChannel"),
    (acl::PERM_WHISPER, "Whisper"),
    (acl::PERM_TEXT_MESSAGE, "TextMessage"),
    (acl::PERM_MAKE_TEMP_CHANNEL, "MakeTempChannel"),
    (acl::PERM_LISTEN, "Listen"),
    (acl::PERM_SCREEN_SHARE, "ScreenShare"),
    (acl::PERM_CAMERA, "Camera"),
    (acl::PERM_KICK, "Kick"),
    (acl::PERM_BAN, "Ban"),
    (acl::PERM_REGISTER, "Register"),
    (acl::PERM_SELF_REGISTER, "SelfRegister"),
    (acl::PERM_RESET_USER_CONTENT, "ResetUserContent"),
    (acl::PERM_CACHED, "Cached"),
];

/// A permission mask as Go prints it: the set bits by name, `Traverse|Enter`.
fn perm_string(mut p: Perm) -> String {
    if p == 0 {
        return "None".into();
    }
    let mut parts: Vec<String> = Vec::new();
    for (bit, name) in PERM_NAMES {
        if p & bit != 0 {
            parts.push((*name).into());
            p &= !bit;
        }
    }
    if p != 0 {
        parts.push(format!("0x{p:x}"));
    }
    parts.join("|")
}

/// Why a request failed: the `Result` the client gets.
#[derive(Debug)]
pub struct Status {
    code: pb::Code,
    message: String,
    permission: u64,
    channel: u32,
    session: u32,
}

type Res<T = ()> = Result<T, Status>;

fn status(code: pb::Code, message: impl Into<String>) -> Status {
    Status {
        code,
        message: message.into(),
        permission: 0,
        channel: 0,
        session: 0,
    }
}

fn denied(perm: Perm, ch: ChannelId) -> Status {
    Status {
        permission: perm as u64,
        channel: ch as u32,
        ..status(
            pb::Code::PermissionDenied,
            format!("permission denied: {}", perm_string(perm)),
        )
    }
}

fn not_found_channel(id: u32) -> Status {
    Status {
        channel: id,
        ..status(pb::Code::NotFound, "no such channel")
    }
}

fn not_found_session(id: u32) -> Status {
    Status {
        session: id,
        ..status(pb::Code::NotFound, "no such session")
    }
}

/// One request being handled.
struct Call {
    session: u32,
    req: u32,
    replied: bool,
    /// Replaces the plain `Result{OK}` on success (ChannelCreate's id).
    result: Option<pb::Result>,
}

fn channel_msg(cs: pb::ChannelState) -> pb::ServerMessage {
    pb::ServerMessage {
        msg: Some(Out::ChannelState(cs)),
        ..Default::default()
    }
}

/// Whether a user delta carries nothing but who it is about.
fn is_empty_user_delta(us: &pb::UserState) -> bool {
    let mut cp = us.clone();
    cp.session = 0;
    cp.actor = 0;
    cp.encoded_len() == 0
}

/// Go's `strings.EqualFold`.
fn equal_fold(a: &str, b: &str) -> bool {
    a.chars().count() == b.chars().count()
        && a.chars()
            .zip(b.chars())
            .all(|(x, y)| fold_key(x) == fold_key(y))
}

fn set_flag(field: &mut bool, v: bool, out: &mut Option<bool>) {
    if *field != v {
        *field = v;
        *out = Some(v);
    }
}

impl State {
    /// Whether [`State::request`] serves this message (the others are
    /// answered by the session layer).
    pub fn serves(msg: &Msg) -> bool {
        matches!(
            msg,
            Msg::UserState(_)
                | Msg::ChannelCreate(_)
                | Msg::ChannelUpdate(_)
                | Msg::ChannelRemove(_)
                | Msg::Text(_)
                | Msg::PermissionQuery(_)
                | Msg::Tokens(_)
                | Msg::PluginData(_)
                | Msg::VoiceTarget(_)
                | Msg::SenderKeys(_)
                | Msg::KeyRequest(_)
                | Msg::ScreenShareStart(_)
                | Msg::ScreenShareUpdate(_)
                | Msg::ScreenShareStop(_)
                | Msg::ScreenShareWatch(_)
                | Msg::CameraStart(_)
                | Msg::CameraStop(_)
                | Msg::CameraWatch(_)
                | Msg::Register(_)
                | Msg::UserListGet(_)
                | Msg::UserListUpdate(_)
                | Msg::KeyList(_)
                | Msg::KeyRemove(_)
                | Msg::AclGet(_)
                | Msg::AclSet(_)
                | Msg::QueryUsers(_)
                | Msg::Kick(_)
                | Msg::BanListGet(_)
                | Msg::BanListSet(_)
                | Msg::Ping(_)
                | Msg::UserStatsGet(_)
                | Msg::ServerConfigSet(_)
                | Msg::ServerStatusGet(_)
        )
    }

    /// Handles one request of an admitted session and sends the reply and
    /// the deltas it causes.
    pub fn request(&mut self, session: u32, req: u32, msg: Msg) {
        let now = self.now();
        match self.clients.get_mut(&session) {
            Some(c) => c.last_active = now,
            None => return,
        }
        let mut call = Call {
            session,
            req,
            replied: false,
            result: None,
        };
        let out = match msg {
            Msg::UserState(m) => self.user_state_change(&call, m),
            Msg::ChannelCreate(m) => self.channel_create(&mut call, m),
            Msg::ChannelUpdate(m) => self.channel_update(&call, m),
            Msg::ChannelRemove(m) => self.channel_remove(&call, m),
            Msg::Text(m) => self.text_message(&call, m),
            Msg::PermissionQuery(m) => self.permission_query(&mut call, m),
            Msg::Tokens(m) => self.tokens_set(&call, m),
            Msg::PluginData(m) => self.plugin_data(&call, m),
            Msg::VoiceTarget(m) => self.voice_target_set(&call, m),
            Msg::SenderKeys(m) => self.sender_keys(&call, m),
            Msg::KeyRequest(m) => self.key_request(&call, m),
            Msg::ScreenShareStart(m) => self.screen_share_start(&mut call, m),
            Msg::ScreenShareUpdate(m) => self.screen_share_update(&call, m),
            Msg::ScreenShareStop(_) => self.screen_share_stop(&call),
            Msg::ScreenShareWatch(m) => self.screen_share_watch(&call, m),
            Msg::CameraStart(m) => self.camera_start(&mut call, m),
            Msg::CameraStop(_) => self.camera_stop(&call),
            Msg::CameraWatch(m) => self.camera_watch(&call, m),
            Msg::Register(m) => self.register_user(&mut call, m),
            Msg::UserListGet(_) => self.user_list_get(&mut call),
            Msg::UserListUpdate(m) => self.user_list_update(&call, m),
            Msg::KeyList(m) => self.key_list(&mut call, m),
            Msg::KeyRemove(m) => self.key_remove(&call, m),
            Msg::AclGet(m) => self.acl_get(&mut call, m),
            Msg::AclSet(m) => self.acl_set(&call, m),
            Msg::QueryUsers(m) => self.query_users(&mut call, m),
            Msg::Kick(m) => self.kick(&call, m),
            Msg::BanListGet(_) => self.ban_list_get(&mut call),
            Msg::BanListSet(m) => self.ban_list_set(&call, m),
            Msg::Ping(m) => self.ping(&mut call, m),
            Msg::UserStatsGet(m) => self.user_stats_get(&mut call, m),
            Msg::ServerConfigSet(m) => self.server_config_set(&call, m),
            Msg::ServerStatusGet(_) => self.server_status_get(&mut call),
            _ => Err(status(pb::Code::Unimplemented, "this request")),
        };
        self.finish(&call, out);
        self.after_drain();
    }

    /// Sends the `Result` a request is owed.
    fn finish(&mut self, call: &Call, out: Res) {
        if call.req == 0 {
            return;
        }
        let result = match out {
            Err(s) => pb::Result {
                code: s.code as i32,
                permission: s.permission,
                channel_id: s.channel,
                session: s.session,
                message: s.message,
                ..Default::default()
            },
            Ok(()) if call.replied => return,
            Ok(()) => call.result.clone().unwrap_or(pb::Result {
                code: pb::Code::Ok as i32,
                ..Default::default()
            }),
        };
        self.send_msg(call.session, call.req, Out::Result(result));
    }

    /// Sends one non-state message to one session.
    fn send_msg(&mut self, session: u32, req: u32, msg: Out) {
        let m = pb::ServerMessage {
            req,
            msg: Some(msg),
            ..Default::default()
        };
        match encode_frame(&m) {
            Ok(f) => self.send_frame(session, &f),
            Err(e) => self.log(&format!("state: encode: {e}")),
        }
    }

    // --- lookups ---------------------------------------------------------

    fn channel_id(&self, id: u32) -> Res<ChannelId> {
        let id = ChannelId::from(id);
        if self.chans.0.contains_key(&id) {
            Ok(id)
        } else {
            Err(not_found_channel(id as u32))
        }
    }

    fn target(&self, call: &Call, session: u32) -> Res<u32> {
        if session == 0 || session == call.session {
            Ok(call.session)
        } else if self.clients.contains_key(&session) {
            Ok(session)
        } else {
            Err(not_found_session(session))
        }
    }

    fn users_in(&self, ch: ChannelId) -> usize {
        self.clients.values().filter(|c| c.channel == ch).count()
    }

    /// The number of edges from the root to `id`.
    fn depth(&self, id: ChannelId) -> usize {
        let (mut id, mut d) = (id, 0);
        while id != store::ROOT_CHANNEL && d < 4096 {
            let Some(c) = self.chans.0.get(&id) else {
                break;
            };
            id = c.ch.parent;
            d += 1;
        }
        d
    }

    /// Whether `ch` is `anc` or below it.
    fn is_descendant(&self, ch: ChannelId, anc: ChannelId) -> bool {
        let mut ch = ch;
        for _ in 0..4096 {
            if ch == anc {
                return true;
            }
            if ch == store::ROOT_CHANNEL {
                return false;
            }
            match self.chans.0.get(&ch) {
                Some(c) => ch = c.ch.parent,
                None => return false,
            }
        }
        false
    }

    fn listener_count(&self, ch: ChannelId) -> usize {
        self.clients
            .values()
            .filter(|c| c.listening.contains_key(&ch))
            .count()
    }

    // --- permissions -----------------------------------------------------

    /// Ok when `session` holds `perm` in `ch`, else PERMISSION_DENIED naming
    /// the bit and the channel it was checked in.
    fn need(&mut self, session: u32, ch: ChannelId, perm: Perm) -> Res {
        if self.has(session, ch, perm) {
            return Ok(());
        }
        let place = if perm & acl::PERM_ROOT_ONLY == perm {
            store::ROOT_CHANNEL
        } else {
            ch
        };
        Err(denied(perm, place))
    }

    /// ADMIN_PROTECTED when `target` is an immutable superuser and the actor
    /// is not one.
    fn protected(&self, actor: u32, target: u32) -> Res {
        let (a, t) = (&self.clients[&actor], &self.clients[&target]);
        if t.super_user && !a.super_user && actor != target {
            return Err(Status {
                session: target,
                ..status(
                    pb::Code::AdminProtected,
                    "the user is a protected administrator",
                )
            });
        }
        Ok(())
    }

    // --- sending ---------------------------------------------------------

    fn broadcast(&mut self, msg: pb::ServerMessage) {
        self.broadcast_except(None, msg);
    }

    /// One state delta whose content depends on the recipient: everyone
    /// gets `build(itself)` stamped with the same new `state_version`; `None`
    /// skips a client.
    fn delta_each(&mut self, mut build: impl FnMut(&mut State, u32) -> Option<pb::ServerMessage>) {
        let v = self.bump();
        let sessions: Vec<u32> = self.clients.keys().copied().collect();
        for s in sessions {
            let Some(mut m) = build(self, s) else {
                continue;
            };
            m.state_version = v;
            match encode_frame(&m) {
                Ok(f) => self.send_frame(s, &f),
                Err(e) => self.log(&format!("state: encode: {e}")),
            }
        }
    }

    /// A state delta for one session only (its own new `state_version`).
    fn delta_to(&mut self, session: u32, msg: pb::ServerMessage) {
        if let Some(f) = self.encode_delta(msg) {
            self.send_frame(session, &f);
        }
    }

    /// Broadcasts a UserState delta about `session`. `listening_volume` is
    /// only for the session itself.
    fn broadcast_user(&mut self, session: u32, us: pb::UserState) {
        if us.listening_volume.is_empty() {
            self.broadcast(user_msg(us));
            return;
        }
        self.delta_each(|_, v| {
            let mut cp = us.clone();
            if v != session {
                cp.listening_volume.clear();
                if is_empty_user_delta(&cp) {
                    return None;
                }
            }
            Some(user_msg(cp))
        });
    }

    // --- permission follow-ups -------------------------------------------

    /// Tells a session to drop its cached permissions, carrying its fresh
    /// root mask.
    fn send_flush(&mut self, session: u32) {
        let mask = self.perm_in(session, store::ROOT_CHANNEL) | acl::PERM_CACHED;
        self.send_msg(
            session,
            0,
            Out::Permission(pb::PermissionInfo {
                channel_id: store::ROOT_CHANNEL as u32,
                permissions: mask as u64,
                flush: true,
            }),
        );
    }

    /// Sets suppress to "no Speak here" when that changed, broadcasting it.
    fn refresh_suppress(&mut self, session: u32, actor: u32) {
        let ch = self.clients[&session].channel;
        let sup = !self.has(session, ch, acl::PERM_SPEAK);
        let c = self.clients.get_mut(&session).unwrap();
        if sup == c.suppress {
            return;
        }
        c.suppress = sup;
        self.broadcast(user_msg(pb::UserState {
            session,
            suppress: Some(sup),
            actor,
            ..Default::default()
        }));
    }

    /// Sends `ChannelState{can_enter}` for every channel whose value changed
    /// since the session was last told.
    fn refresh_can_enter(&mut self, session: u32) {
        let ids: Vec<ChannelId> = self.chans.0.keys().copied().collect();
        for id in ids {
            let ce = self.has(session, id, acl::PERM_ENTER);
            let Some(c) = self.clients.get_mut(&session) else {
                return;
            };
            if c.can_enter.get(&id) == Some(&ce) {
                continue;
            }
            c.can_enter.insert(id, ce);
            self.delta_to(
                session,
                channel_msg(pb::ChannelState {
                    channel_id: id as u32,
                    can_enter: Some(ce),
                    ..Default::default()
                }),
            );
        }
    }

    /// For any ACL, group, token, registration or tree change: drops the
    /// permission cache, flushes every client's, and re-evaluates
    /// `enter_restricted`, suppress and `can_enter`.
    pub(super) fn acl_changed(&mut self) {
        self.perms.invalidate();
        let sessions: Vec<u32> = self.clients.keys().copied().collect();
        for s in &sessions {
            self.send_flush(*s);
        }
        let ids: Vec<ChannelId> = self.chans.0.keys().copied().collect();
        for id in ids {
            let r = self.compute_enter_restricted(id);
            if self.enter_restricted.insert(id, r) != Some(r) {
                self.broadcast(channel_msg(pb::ChannelState {
                    channel_id: id as u32,
                    enter_restricted: Some(r),
                    ..Default::default()
                }));
            }
        }
        for s in sessions {
            self.refresh_suppress(s, 0);
            self.refresh_can_enter(s);
        }
        self.check_share_perms(None);
    }

    /// `acl_changed` for one session (its tokens or registration changed).
    fn session_perms_changed(&mut self, session: u32) {
        self.perms.invalidate_session(session);
        // Tokens and registration feed Speak / Whisper in linked channels and
        // `#token` group filters (Go: sessionPermsChanged sets voiceDirty).
        self.voice_dirty = true;
        self.send_flush(session);
        self.refresh_suppress(session, 0);
        self.refresh_can_enter(session);
        self.check_share_perms(Some(session));
    }

    // --- moving users ----------------------------------------------------

    /// Moves a session to `ch`, filling the delta's channel and suppress;
    /// [`State::after_move`] follows once the delta is sent. Returns the
    /// channel it left.
    fn set_channel(&mut self, session: u32, ch: ChannelId, us: &mut pb::UserState) -> ChannelId {
        self.perms.invalidate_session(session);
        let old = {
            let c = self.clients.get_mut(&session).unwrap();
            std::mem::replace(&mut c.channel, ch)
        };
        us.channel_id = Some(ch as u32);
        let sup = !self.has(session, ch, acl::PERM_SPEAK);
        let c = self.clients.get_mut(&session).unwrap();
        if sup != c.suppress {
            c.suppress = sup;
            us.suppress = Some(sup);
        }
        self.voice_dirty = true;
        self.leave_shares(session, us);
        old
    }

    fn after_move(&mut self, session: u32, old: ChannelId) {
        self.refresh_can_enter(session);
        self.cleanup_temp(old);
    }

    /// Moves a session without permission checks and broadcasts it; `actor`
    /// is the session responsible (0 = the server).
    fn move_user(&mut self, session: u32, ch: ChannelId, actor: u32) {
        if self.clients[&session].channel == ch {
            return;
        }
        let mut us = pb::UserState {
            session,
            actor,
            ..Default::default()
        };
        let old = self.set_channel(session, ch, &mut us);
        self.broadcast_user(session, us);
        self.after_move(session, old);
    }

    /// Deletes `id` when it is an empty temporary channel, then walks upward
    /// doing the same.
    pub(super) fn cleanup_temp(&mut self, id: ChannelId) {
        let mut id = id;
        for _ in 0..4096 {
            let Some(ch) = self.chans.0.get(&id) else {
                return;
            };
            if !ch.ch.temporary
                || id == store::ROOT_CHANNEL
                || !ch.children.is_empty()
                || self.users_in(id) > 0
            {
                return;
            }
            let parent = ch.ch.parent;
            self.drop_channels(&[id], 0);
            id = parent;
        }
    }

    /// Removes channels from memory (parents first; the users are already
    /// out), unlinks them, stops their listeners, deletes the permanent ones
    /// from the store and broadcasts `ChannelRemoved`, children first.
    fn drop_channels(&mut self, ids: &[ChannelId], actor: u32) {
        let gone: BTreeSet<ChannelId> = ids.iter().copied().collect();
        let sessions: Vec<u32> = self.clients.keys().copied().collect();
        for s in sessions {
            let c = self.clients.get_mut(&s).unwrap();
            let rm: Vec<u32> = c
                .listening
                .keys()
                .filter(|l| gone.contains(l))
                .map(|l| *l as u32)
                .collect();
            for l in &rm {
                c.listening.remove(&ChannelId::from(*l));
            }
            for id in ids {
                c.can_enter.remove(id);
            }
            if !rm.is_empty() {
                self.broadcast(user_msg(pb::UserState {
                    session: s,
                    listening_remove: rm,
                    actor,
                    ..Default::default()
                }));
            }
        }
        let mut persisted = Vec::new();
        for id in ids {
            let Some(ch) = self.chans.0.get(id) else {
                continue;
            };
            let links: Vec<ChannelId> = ch.links.iter().copied().collect();
            let temporary = ch.ch.temporary;
            for l in links {
                if let Some(o) = self.chans.0.get_mut(&l) {
                    o.links.remove(id);
                }
            }
            if !temporary {
                persisted.push(*id);
            }
        }
        if !persisted.is_empty()
            && let Err(e) = self.opts.store.delete_channels(&persisted)
        {
            self.log(&format!("state: delete channels {persisted:?}: {e}"));
        }
        for id in ids.iter().rev() {
            let Some(ch) = self.chans.0.get(id) else {
                continue;
            };
            let parent = ch.ch.parent;
            if let Some(p) = self.chans.0.get_mut(&parent) {
                p.children.retain(|x| x != id);
            }
            self.chans.0.remove(id);
            self.enter_restricted.remove(id);
            self.broadcast(pb::ServerMessage {
                msg: Some(Out::ChannelRemoved(pb::ChannelRemoved {
                    channel_id: *id as u32,
                    actor,
                })),
                ..Default::default()
            });
        }
    }

    /// Deletes `id` and its subtree: users inside move to its parent,
    /// listeners stop, links go. No permission checks.
    fn remove_channel(&mut self, id: ChannelId, actor: u32) {
        let Some(ch) = self.chans.0.get(&id) else {
            return;
        };
        if id == store::ROOT_CHANNEL {
            return;
        }
        let parent = ch.ch.parent;
        let ids = self.subtree(id);
        let gone: BTreeSet<ChannelId> = ids.iter().copied().collect();
        let mut moved = Vec::new();
        let sessions: Vec<u32> = self.clients.keys().copied().collect();
        for s in sessions {
            if gone.contains(&self.clients[&s].channel) {
                let mut us = pb::UserState {
                    session: s,
                    actor,
                    ..Default::default()
                };
                self.set_channel(s, parent, &mut us);
                self.broadcast_user(s, us);
                moved.push(s);
            }
        }
        self.drop_channels(&ids, actor);
        for s in moved {
            self.refresh_can_enter(s);
        }
        self.cleanup_temp(parent);
    }

    // --- storing ---------------------------------------------------------

    /// Persists a registered session's comment and avatar; a guest's avatar
    /// is remembered by key fingerprint.
    fn store_user(&mut self, session: u32) {
        let c = &self.clients[&session];
        let store = self.opts.store.clone();
        let now = self.now();
        if c.user_id == 0 {
            if let Err(e) = store.set_guest_avatar(&c.fingerprint, &c.avatar_hash, now) {
                self.log(&format!("state: store guest avatar: {e}"));
                return;
            }
            if c.avatar_hash != [0; 32]
                && self.cfg.guest_avatar_max > 0
                && let Err(e) = store.prune_guest_avatars(0, i64::from(self.cfg.guest_avatar_max))
            {
                self.log(&format!("state: prune guest avatars: {e}"));
            }
            return;
        }
        let mut u = match store.user(c.user_id) {
            Ok(u) => u,
            Err(e) => {
                self.log(&format!("state: load user {}: {e}", c.user_id));
                return;
            }
        };
        u.comment = c.comment.clone();
        u.comment_hash = c.comment_hash;
        u.avatar_hash = c.avatar_hash;
        if let Err(e) = store.update_user(&u) {
            self.log(&format!("state: update user {}: {e}", c.user_id));
        }
    }

    /// Checks that attachments name stored blobs and publishes them when the
    /// message has recipients.
    fn check_attachments(&self, hashes: &[Vec<u8>], publish: bool) -> Res {
        let mut checked: Vec<Hash> = Vec::new();
        for h in hashes {
            match <Hash>::try_from(h.as_slice()) {
                Ok(h) => checked.push(h),
                Err(_) => {
                    return Err(status(
                        pb::Code::InvalidArgument,
                        "attachment hashes are 32-byte SHA-256 digests",
                    ));
                }
            }
        }
        if checked.is_empty() {
            return Ok(());
        }
        match self.opts.store.use_blobs(&checked, self.now(), publish) {
            Ok(()) => Ok(()),
            Err(StoreError::NotFound) => {
                Err(status(pb::Code::NotFound, "a blob is missing or expired"))
            }
            Err(e) => {
                self.log(&format!("state: check blobs: {e}"));
                Err(status(pb::Code::Internal, "could not check a blob"))
            }
        }
    }

    // --- UserStateChange -------------------------------------------------

    fn user_state_change(&mut self, call: &Call, m: pb::UserStateChange) -> Res {
        let src = call.session;
        let t = self.target(call, m.session)?;
        let is_self = t == src;

        // --- validation ---
        let self_only = m.self_mute.is_some()
            || m.self_deaf.is_some()
            || m.recording.is_some()
            || !m.listening_add.is_empty()
            || !m.listening_remove.is_empty()
            || !m.listening_volume.is_empty()
            || m.plugin_context.is_some()
            || m.plugin_identity.is_some();
        if self_only && !is_self {
            return Err(status(
                pb::Code::InvalidArgument,
                "self_mute, self_deaf, recording, listening and plugin fields apply only to yourself",
            ));
        }

        let t_channel = self.clients[&t].channel;
        let mut dest: Option<ChannelId> = None;
        if let Some(want) = m.channel_id
            && ChannelId::from(want) != t_channel
        {
            let d = self.channel_id(want)?;
            if !is_self {
                self.need(src, t_channel, acl::PERM_MOVE)?;
            }
            if !self.has(src, d, acl::PERM_MOVE) && !self.has(t, d, acl::PERM_ENTER) {
                return Err(denied(acl::PERM_ENTER, d));
            }
            let max = self.chans.0[&d].ch.max_users;
            if max > 0 && self.users_in(d) as i64 >= max && !self.has(src, d, acl::PERM_WRITE) {
                return Err(Status {
                    channel: d as u32,
                    ..status(pb::Code::ChannelFull, "the channel is full")
                });
            }
            dest = Some(d);
        }

        if m.mute.is_some()
            || m.deaf.is_some()
            || m.suppress.is_some()
            || m.priority_speaker.is_some()
        {
            self.protected(src, t)?;
            self.need(src, t_channel, acl::PERM_MUTE_DEAFEN)?;
        }

        if m.recording == Some(true) && !self.cfg.allow_recording {
            return Err(status(
                pb::Code::InvalidArgument,
                "recording is not allowed on this server",
            ));
        }

        if let Some(comment) = &m.comment {
            if !is_self {
                self.protected(src, t)?;
                self.need(src, store::ROOT_CHANNEL, acl::PERM_RESET_USER_CONTENT)?;
                if !comment.is_empty() {
                    return Err(status(
                        pb::Code::InvalidArgument,
                        "another user's comment can only be cleared",
                    ));
                }
            }
            if comment.len() as u64 > u64::from(self.cfg.max_comment_length) {
                return Err(status(
                    pb::Code::TextTooLong,
                    format!("comment longer than {} bytes", self.cfg.max_comment_length),
                ));
            }
        }
        if m.reset_avatar == Some(true) && !is_self {
            self.protected(src, t)?;
            self.need(src, store::ROOT_CHANNEL, acl::PERM_RESET_USER_CONTENT)?;
        }

        if m.plugin_context
            .as_ref()
            .is_some_and(|p| p.len() > MAX_PLUGIN_FIELD)
            || m.plugin_identity
                .as_ref()
                .is_some_and(|p| p.len() > MAX_PLUGIN_FIELD)
        {
            return Err(status(
                pb::Code::InvalidArgument,
                format!("plugin context/identity longer than {MAX_PLUGIN_FIELD} bytes"),
            ));
        }

        // Listening.
        let mut add_l: Vec<ChannelId> = Vec::new();
        for id in &m.listening_add {
            let ch = self.channel_id(*id)?;
            if self.clients[&t].listening.contains_key(&ch) || add_l.contains(&ch) {
                continue;
            }
            self.need(t, ch, acl::PERM_LISTEN)?;
            let lim = self.cfg.max_listeners_per_channel;
            if lim > 0 && self.listener_count(ch) as u64 >= u64::from(lim) {
                return Err(Status {
                    channel: ch as u32,
                    ..status(
                        pb::Code::ChannelListenerLimit,
                        "too many listeners in that channel",
                    )
                });
            }
            add_l.push(ch);
        }
        let mut rm_l: Vec<ChannelId> = Vec::new();
        for id in &m.listening_remove {
            let ch = ChannelId::from(*id);
            if self.clients[&t].listening.contains_key(&ch) && !rm_l.contains(&ch) {
                rm_l.push(ch);
            }
        }
        let lim = self.cfg.max_listeners_per_user;
        if lim > 0
            && !add_l.is_empty()
            && (self.clients[&t].listening.len() + add_l.len()).saturating_sub(rm_l.len()) as u64
                > u64::from(lim)
        {
            return Err(status(
                pb::Code::UserListenerLimit,
                "you listen to too many channels",
            ));
        }
        for (id, v) in &m.listening_volume {
            let ch = ChannelId::from(*id);
            if !self.clients[&t].listening.contains_key(&ch) && !add_l.contains(&ch) {
                return Err(status(
                    pb::Code::InvalidArgument,
                    format!("not listening to channel {id}"),
                ));
            }
            if v.is_nan() || *v < 0.0 || *v > 100.0 {
                return Err(status(
                    pb::Code::InvalidArgument,
                    "listening volume out of range",
                ));
            }
        }

        // Long comments are stored before anything changes.
        let mut comment_hash: Hash = [0; 32];
        if let Some(comment) = &m.comment {
            comment_hash = self.text_as_blob(comment).map_err(|e| {
                self.log(&format!("state: store comment blob: {e}"));
                status(pb::Code::Internal, "could not store the comment")
            })?;
        }

        // --- apply ---
        let mut us = pb::UserState {
            session: t,
            actor: src,
            ..Default::default()
        };
        let mut user_changed = false;
        // Not broadcast, but positions are forwarded only between equal
        // contexts (Go: handleUserUpdate sets voiceDirty): rebuild now.
        if m.plugin_context.is_some() {
            self.voice_dirty = true;
        }
        {
            let c = self.clients.get_mut(&t).unwrap();
            if let Some(v) = m.mute {
                set_flag(&mut c.mute, v, &mut us.mute);
                if !v {
                    set_flag(&mut c.deaf, false, &mut us.deaf);
                }
            }
            if let Some(v) = m.deaf {
                set_flag(&mut c.deaf, v, &mut us.deaf);
                if v {
                    set_flag(&mut c.mute, true, &mut us.mute);
                }
            }
            if let Some(v) = m.suppress {
                set_flag(&mut c.suppress, v, &mut us.suppress);
            }
            if let Some(v) = m.priority_speaker {
                set_flag(&mut c.priority_speaker, v, &mut us.priority_speaker);
            }
            if let Some(v) = m.self_mute {
                set_flag(&mut c.self_mute, v, &mut us.self_mute);
            }
            // Self-deafen is independent of self-mute: it only stops what you hear.
            if let Some(v) = m.self_deaf {
                set_flag(&mut c.self_deaf, v, &mut us.self_deaf);
            }
            if let Some(v) = m.recording {
                set_flag(&mut c.recording, v, &mut us.recording);
            }
            if let Some(comment) = &m.comment
                && (*comment != c.comment || comment_hash != c.comment_hash)
            {
                c.comment = comment.clone();
                c.comment_hash = comment_hash;
                if comment_hash == [0; 32] {
                    us.comment = Some(c.comment.clone());
                    us.comment_hash = Some(Vec::new());
                } else {
                    us.comment_hash = Some(comment_hash.to_vec());
                }
                user_changed = true;
            }
            if m.reset_avatar == Some(true) && c.avatar_hash != [0; 32] {
                c.avatar_hash = [0; 32];
                us.avatar_hash = Some(Vec::new());
                user_changed = true;
            }
            if let Some(p) = &m.plugin_context {
                c.plugin_context = p.clone();
            }
            if let Some(pi) = &m.plugin_identity
                && *pi != c.plugin_identity
            {
                c.plugin_identity = pi.clone();
                us.plugin_identity = Some(pi.clone());
            }
            for ch in &add_l {
                c.listening.insert(*ch, 1.0);
                us.listening_add.push(*ch as u32);
            }
            for ch in &rm_l {
                c.listening.remove(ch);
                us.listening_remove.push(*ch as u32);
            }
            for (id, v) in &m.listening_volume {
                if let Some(slot) = c.listening.get_mut(&ChannelId::from(*id)) {
                    *slot = *v;
                    us.listening_volume.insert(*id, *v);
                }
            }
        }
        // An admin mute (or deafen) ends a screen share and a camera;
        // self-mute does not.
        if us.mute == Some(true) {
            self.end_share(t, Some(&mut us), src);
            self.end_camera(t, Some(&mut us), src);
        }
        let mut old = None;
        if let Some(d) = dest {
            old = Some(self.set_channel(t, d, &mut us));
        }

        if !is_empty_user_delta(&us) {
            self.broadcast_user(t, us);
        }
        if let Some(old) = old {
            self.after_move(t, old);
        }
        if user_changed {
            self.store_user(t);
        }
        Ok(())
    }

    // --- channels --------------------------------------------------------

    /// Checks the name regex and sibling uniqueness under `parent`,
    /// ignoring `own`.
    fn valid_channel_name(&self, name: &str, parent: ChannelId, own: ChannelId) -> Res {
        let bad = |m: &str| status(pb::Code::InvalidChannelName, m);
        if name.is_empty()
            || name.len() > MAX_CHANNEL_NAME
            || name.trim() != name
            || !self.channel_re.is_match(name.as_bytes())
        {
            return Err(bad("invalid channel name"));
        }
        if let Some(p) = self.chans.0.get(&parent) {
            for sib in &p.children {
                if *sib != own && equal_fold(&self.chans.0[sib].ch.name, name) {
                    return Err(bad("a sibling channel already has that name"));
                }
            }
        }
        Ok(())
    }

    fn persist_channel(&self, ch: &store::Channel) -> Res {
        if ch.temporary {
            return Ok(());
        }
        self.opts.store.put_channel(ch).map_err(|e| {
            self.log(&format!("state: put channel {}: {e}", ch.id));
            status(pb::Code::Internal, "could not save the channel")
        })
    }

    fn channel_create(&mut self, call: &mut Call, m: pb::ChannelCreate) -> Res {
        let parent = self.channel_id(m.parent)?;
        let perm = if m.temporary {
            acl::PERM_MAKE_TEMP_CHANNEL
        } else {
            acl::PERM_MAKE_CHANNEL
        };
        self.need(call.session, parent, perm)?;
        if self.chans.0[&parent].ch.temporary && !m.temporary {
            return Err(Status {
                channel: parent as u32,
                ..status(
                    pb::Code::TemporaryChannel,
                    "a temporary channel cannot have permanent subchannels",
                )
            });
        }
        self.valid_channel_name(&m.name, parent, ChannelId::from(u32::MAX))?;
        if (self.depth(parent) + 1) as u64 > u64::from(self.cfg.channel_nesting_limit) {
            return Err(Status {
                channel: parent as u32,
                ..status(pb::Code::NestingLimit, "channel nesting limit reached")
            });
        }
        if self.chans.0.len() as u64 >= u64::from(self.cfg.channel_count_limit) {
            return Err(status(
                pb::Code::ChannelCountLimit,
                "channel count limit reached",
            ));
        }
        if m.description.len() as u64 > u64::from(self.cfg.max_comment_length) {
            return Err(status(
                pb::Code::TextTooLong,
                format!(
                    "description longer than {} bytes",
                    self.cfg.max_comment_length
                ),
            ));
        }
        let description_hash = self
            .text_as_blob(&m.description)
            .map_err(|_| status(pb::Code::Internal, "could not store the description"))?;
        let id = self.next_channel;
        let ch = store::Channel {
            id,
            parent,
            name: m.name.clone(),
            description: m.description.clone(),
            description_hash,
            position: i64::from(m.position),
            max_users: i64::from(m.max_users),
            inherit_acl: true,
            temporary: m.temporary,
        };
        self.persist_channel(&ch)?;
        self.next_channel += 1;
        self.chans.0.insert(
            id,
            Chan {
                ch,
                acl: ChannelAcl {
                    inherit_acl: true,
                    ..Default::default()
                },
                children: Vec::new(),
                links: BTreeSet::new(),
            },
        );
        self.chans.0.get_mut(&parent).unwrap().children.push(id);
        self.sort_children(parent);
        let r = self.compute_enter_restricted(id);
        self.enter_restricted.insert(id, r);

        // A registered creator who cannot administer the new permanent channel
        // joins its admin group (murmur does the same).
        let mut acl_dirty = false;
        let uid = self.clients[&call.session].user_id;
        if !m.temporary && uid != 0 && !self.has(call.session, id, acl::PERM_WRITE) {
            let mut next = self.chans.0[&id].acl.clone();
            next.groups = vec![store::Group {
                name: ADMIN_GROUP.into(),
                inherit: true,
                inheritable: true,
                add: vec![uid],
                remove: Vec::new(),
            }];
            match self.opts.store.set_acl(id, &next) {
                Ok(()) => {
                    self.chans.0.get_mut(&id).unwrap().acl = next;
                    acl_dirty = true;
                }
                Err(e) => self.log(&format!("state: creator admin group: channel={id}: {e}")),
            }
        }

        let actor = call.session;
        self.delta_each(|st, v| {
            let mut cs = st.channel_state_full(id, Some(v));
            cs.actor = actor;
            Some(channel_msg(cs))
        });
        if acl_dirty {
            self.acl_changed();
        }
        call.result = Some(pb::Result {
            code: pb::Code::Ok as i32,
            channel_id: id as u32,
            ..Default::default()
        });
        if m.temporary {
            self.move_user(call.session, id, call.session);
        }
        Ok(())
    }

    fn channel_update(&mut self, call: &Call, m: pb::ChannelUpdate) -> Res {
        let src = call.session;
        let id = self.channel_id(m.channel_id)?;
        let edits = m.parent.is_some()
            || m.name.is_some()
            || m.description.is_some()
            || m.position.is_some()
            || m.max_users.is_some();
        if edits {
            self.need(src, id, acl::PERM_WRITE)?;
        }
        let cur = self.chans.0[&id].ch.clone();
        let mut upd = cur.clone();
        let mut cs = pb::ChannelState {
            channel_id: id as u32,
            actor: src,
            ..Default::default()
        };
        let mut reparent = false;
        if let Some(p) = m.parent
            && ChannelId::from(p) != cur.parent
        {
            if id == store::ROOT_CHANNEL {
                return Err(status(
                    pb::Code::InvalidArgument,
                    "the root channel cannot be moved",
                ));
            }
            let np = self.channel_id(p)?;
            if self.is_descendant(np, id) {
                return Err(status(
                    pb::Code::InvalidArgument,
                    "a channel cannot move below itself",
                ));
            }
            self.need(src, np, acl::PERM_WRITE)?;
            if self.chans.0[&np].ch.temporary && !cur.temporary {
                return Err(Status {
                    channel: np as u32,
                    ..status(
                        pb::Code::TemporaryChannel,
                        "a temporary channel cannot have permanent subchannels",
                    )
                });
            }
            let height = self
                .subtree(id)
                .iter()
                .map(|d| self.depth(*d) - self.depth(id))
                .max()
                .unwrap_or(0);
            if (self.depth(np) + 1 + height) as u64 > u64::from(self.cfg.channel_nesting_limit) {
                return Err(Status {
                    channel: np as u32,
                    ..status(pb::Code::NestingLimit, "channel nesting limit reached")
                });
            }
            upd.parent = np;
            cs.parent = Some(np as u32);
            reparent = true;
        }
        if let Some(name) = &m.name
            && *name != cur.name
        {
            if id == store::ROOT_CHANNEL && name.is_empty() {
                return Err(status(pb::Code::InvalidChannelName, "invalid channel name"));
            }
            self.valid_channel_name(name, upd.parent, id)?;
            upd.name = name.clone();
            cs.name = Some(name.clone());
        } else if reparent {
            self.valid_channel_name(&cur.name, upd.parent, id)?;
        }
        if let Some(d) = &m.description
            && *d != cur.description
        {
            if d.len() as u64 > u64::from(self.cfg.max_comment_length) {
                return Err(status(
                    pb::Code::TextTooLong,
                    format!(
                        "description longer than {} bytes",
                        self.cfg.max_comment_length
                    ),
                ));
            }
            let h = self
                .text_as_blob(d)
                .map_err(|_| status(pb::Code::Internal, "could not store the description"))?;
            upd.description = d.clone();
            upd.description_hash = h;
            if h == [0; 32] {
                cs.description = Some(d.clone());
                cs.description_hash = Some(Vec::new());
            } else {
                cs.description_hash = Some(h.to_vec());
            }
        }
        if let Some(p) = m.position
            && i64::from(p) != cur.position
        {
            upd.position = i64::from(p);
            cs.position = Some(p);
        }
        if let Some(mu) = m.max_users
            && i64::from(mu) != cur.max_users
        {
            upd.max_users = i64::from(mu);
            cs.max_users = Some(mu);
        }

        // Links.
        let mut add_l: Vec<ChannelId> = Vec::new();
        for l in &m.links_add {
            let o = self.channel_id(*l)?;
            if o == id {
                return Err(status(
                    pb::Code::InvalidArgument,
                    "a channel cannot link to itself",
                ));
            }
            if self.chans.0[&id].links.contains(&o) || add_l.contains(&o) {
                continue;
            }
            add_l.push(o);
        }
        let mut rm_l: Vec<ChannelId> = Vec::new();
        for l in &m.links_remove {
            let o = ChannelId::from(*l);
            if self.chans.0.contains_key(&o)
                && self.chans.0[&id].links.contains(&o)
                && !rm_l.contains(&o)
            {
                rm_l.push(o);
            }
        }
        if !add_l.is_empty() || !rm_l.is_empty() {
            self.need(src, id, acl::PERM_LINK_CHANNEL)?;
            for o in add_l.iter().chain(rm_l.iter()) {
                self.need(src, *o, acl::PERM_LINK_CHANNEL)?;
            }
        }

        // Persist, then apply.
        if upd != cur {
            self.persist_channel(&upd)?;
        }
        let temp = |st: &State, ch: ChannelId| st.chans.0[&ch].ch.temporary;
        for o in &add_l {
            if !cur.temporary && !temp(self, *o) {
                self.opts
                    .store
                    .add_link(store::ChannelLink { a: id, b: *o })
                    .map_err(|e| {
                        self.log(&format!("state: add link: {e}"));
                        status(pb::Code::Internal, "could not save the link")
                    })?;
            }
        }
        for o in &rm_l {
            if !cur.temporary && !temp(self, *o) {
                self.opts
                    .store
                    .remove_link(store::ChannelLink { a: id, b: *o })
                    .map_err(|e| {
                        self.log(&format!("state: remove link: {e}"));
                        status(pb::Code::Internal, "could not save the link")
                    })?;
            }
        }

        let old_parent = cur.parent;
        self.chans.0.get_mut(&id).unwrap().ch = upd.clone();
        if reparent {
            if let Some(p) = self.chans.0.get_mut(&old_parent) {
                p.children.retain(|x| *x != id);
            }
            self.chans.0.get_mut(&upd.parent).unwrap().children.push(id);
        }
        self.sort_children(upd.parent);
        for o in &add_l {
            self.chans.0.get_mut(&id).unwrap().links.insert(*o);
            self.chans.0.get_mut(o).unwrap().links.insert(id);
            cs.links_add.push(*o as u32);
        }
        for o in &rm_l {
            self.chans.0.get_mut(&id).unwrap().links.remove(o);
            self.chans.0.get_mut(o).unwrap().links.remove(&id);
            cs.links_remove.push(*o as u32);
        }
        if cs.parent.is_some()
            || cs.name.is_some()
            || cs.description.is_some()
            || cs.description_hash.is_some()
            || cs.position.is_some()
            || cs.max_users.is_some()
            || !cs.links_add.is_empty()
            || !cs.links_remove.is_empty()
        {
            self.broadcast(channel_msg(cs));
        }
        // The other ends of the links see their own delta.
        for o in &add_l {
            self.broadcast(channel_msg(pb::ChannelState {
                channel_id: *o as u32,
                links_add: vec![id as u32],
                actor: src,
                ..Default::default()
            }));
        }
        for o in &rm_l {
            self.broadcast(channel_msg(pb::ChannelState {
                channel_id: *o as u32,
                links_remove: vec![id as u32],
                actor: src,
                ..Default::default()
            }));
        }
        if reparent {
            // The ACL chain changed for the whole subtree.
            self.acl_changed();
            self.cleanup_temp(old_parent);
        }
        Ok(())
    }

    fn channel_remove(&mut self, call: &Call, m: pb::ChannelRemove) -> Res {
        let id = self.channel_id(m.channel_id)?;
        if id == store::ROOT_CHANNEL {
            return Err(status(
                pb::Code::InvalidArgument,
                "the root channel cannot be removed",
            ));
        }
        self.need(call.session, id, acl::PERM_WRITE)?;
        self.remove_channel(id, call.session);
        Ok(())
    }

    // --- text ------------------------------------------------------------

    fn text_message(&mut self, call: &Call, m: pb::TextMessageSend) -> Res {
        let src = call.session;
        let invalid = |m: &str| status(pb::Code::InvalidArgument, m);
        if m.message.is_empty() && m.attachments.is_empty() {
            return Err(invalid("empty message"));
        }
        if m.message.len() as u64 > u64::from(self.cfg.text_message_length) {
            return Err(status(
                pb::Code::TextTooLong,
                format!("message longer than {} bytes", self.cfg.text_message_length),
            ));
        }
        let n = m.sessions.len() + m.channel_ids.len() + m.tree_ids.len();
        if n == 0 {
            return Err(invalid("no recipients"));
        }
        if n > MAX_TEXT_TARGETS {
            return Err(invalid("too many recipients"));
        }
        if m.attachments.len() > MAX_ATTACHMENTS {
            return Err(invalid("too many attachments"));
        }
        if m.attachments.iter().any(|h| h.len() != 32) {
            return Err(invalid("attachment hashes are 32-byte SHA-256 digests"));
        }

        let mut to: BTreeSet<u32> = BTreeSet::new();
        for s in &m.sessions {
            let Some(r) = self.clients.get(s) else {
                return Err(not_found_session(*s));
            };
            let ch = r.channel;
            self.need(src, ch, acl::PERM_TEXT_MESSAGE)?;
            to.insert(*s);
        }
        let mut chans: Vec<ChannelId> = Vec::new();
        for id in &m.channel_ids {
            chans.push(self.channel_id(*id)?);
        }
        for id in &m.tree_ids {
            let ch = self.channel_id(*id)?;
            chans.extend(self.subtree(ch));
        }
        chans.sort_unstable();
        chans.dedup();
        for ch in &chans {
            self.need(src, *ch, acl::PERM_TEXT_MESSAGE)?;
        }
        for c in self.clients.values() {
            if chans.contains(&c.channel) {
                to.insert(c.session);
            }
        }
        to.remove(&src);
        let frame = encode_frame(&pb::ServerMessage {
            msg: Some(Out::Text(pb::TextMessage {
                actor: src,
                sessions: m.sessions.clone(),
                channel_ids: m.channel_ids.clone(),
                tree_ids: m.tree_ids.clone(),
                message: m.message.clone(),
                attachments: m.attachments.clone(),
            })),
            ..Default::default()
        })
        .map_err(|_| status(pb::Code::Internal, "could not encode the message"))?;
        self.check_attachments(&m.attachments, !to.is_empty())?;
        for s in to {
            self.send_frame(s, &frame);
        }
        Ok(())
    }

    // --- the small ones --------------------------------------------------

    fn permission_query(&mut self, call: &mut Call, m: pb::PermissionQuery) -> Res {
        let ch = self.channel_id(m.channel_id)?;
        let mask = self.perm_in(call.session, ch) | acl::PERM_CACHED;
        call.replied = true;
        self.send_msg(
            call.session,
            call.req,
            Out::Permission(pb::PermissionInfo {
                channel_id: ch as u32,
                permissions: mask as u64,
                flush: false,
            }),
        );
        Ok(())
    }

    fn tokens_set(&mut self, call: &Call, m: pb::TokensSet) -> Res {
        if m.tokens.len() > MAX_TOKENS {
            return Err(status(
                pb::Code::InvalidArgument,
                format!("at most {MAX_TOKENS} tokens"),
            ));
        }
        let mut tokens: Vec<String> = Vec::new();
        for t in &m.tokens {
            if t.is_empty() || t.len() > MAX_TOKEN_LEN || t.chars().any(char::is_control) {
                return Err(status(pb::Code::InvalidArgument, "invalid token"));
            }
            if !tokens.iter().any(|o| equal_fold(o, t)) {
                tokens.push(t.clone());
            }
        }
        let c = self.clients.get_mut(&call.session).unwrap();
        let same = tokens.len() == c.tokens.len()
            && tokens
                .iter()
                .all(|t| c.tokens.iter().any(|o| equal_fold(o, t)));
        c.tokens = tokens;
        // An unchanged set (re-sent after a reconnect) needs no flush.
        if !same {
            self.session_perms_changed(call.session);
        }
        Ok(())
    }

    fn plugin_data(&mut self, call: &Call, m: pb::PluginDataSend) -> Res {
        let invalid = |m: String| status(pb::Code::InvalidArgument, m);
        if m.data_id.is_empty() {
            return Err(invalid("data_id is required".into()));
        }
        if m.data_id.len() > MAX_PLUGIN_DATA_ID {
            return Err(invalid(format!(
                "data_id longer than {MAX_PLUGIN_DATA_ID} bytes"
            )));
        }
        if m.data.len() > MAX_PLUGIN_DATA {
            return Err(invalid(format!("data longer than {MAX_PLUGIN_DATA} bytes")));
        }
        if m.receivers.len() > self.clients.len() + PLUGIN_RECEIVER_SLACK {
            return Err(invalid("too many receivers".into()));
        }
        let frame = encode_frame(&pb::ServerMessage {
            msg: Some(Out::PluginData(pb::PluginData {
                sender: call.session,
                data_id: m.data_id.clone(),
                data: m.data.clone(),
            })),
            ..Default::default()
        })
        .map_err(|_| status(pb::Code::Internal, "encode plugin data"))?;
        let mut seen: BTreeSet<u32> = BTreeSet::new();
        for r in &m.receivers {
            if *r == call.session || !seen.insert(*r) || !self.clients.contains_key(r) {
                continue;
            }
            self.send_frame(*r, &frame);
        }
        Ok(())
    }
}

// --- voice targets and end-to-end keys -------------------------------------

/// Limits on one `VoiceTargetSet` (checked before anything else).
const MAX_TARGET_ENTRIES_PER_MESSAGE: usize = 32;
const MAX_TARGET_SESSIONS_PER_ENTRY: usize = 256;
const MAX_GROUP_NAME: usize = 256;
/// The most entries one `E2eeSenderKeys` may carry.
const MAX_SENDER_KEY_ENTRIES: usize = 1024;
/// A wrapped sender key: nonce(12) || ciphertext(32) || tag(16).
const WRAPPED_SIZE: usize = 12 + 32 + 16;
/// The audio stream of screen share audio.
const STREAM_SHARE_AUDIO: u32 = 32;

impl State {
    /// `VoiceTargetSet` (Go: `handleVoiceTargetSet`): id 1..30; stores the
    /// target (an empty list clears it). The routing table resolves it.
    fn voice_target_set(&mut self, call: &Call, m: pb::VoiceTargetSet) -> Res {
        use crate::voice::{
            MAX_TARGET_ENTRIES, MAX_TARGET_GROUPS, MAX_TARGET_SESSIONS, TargetEntry,
        };
        let invalid = |m: &str| status(pb::Code::InvalidArgument, m);
        if !(1..=30).contains(&m.id) {
            return Err(invalid("voice target id must be 1..30"));
        }
        let id = m.id as u8;
        if m.targets.is_empty() {
            if let Some(c) = self.clients.get_mut(&call.session) {
                c.targets.remove(&id);
            }
            self.voice_dirty = true;
            return Ok(());
        }
        if m.targets.len() > MAX_TARGET_ENTRIES_PER_MESSAGE {
            return Err(invalid("too many target entries"));
        }
        let mut entries: Vec<TargetEntry> = Vec::new();
        for t in &m.targets {
            if t.sessions.len() > MAX_TARGET_SESSIONS_PER_ENTRY || t.group.len() > MAX_GROUP_NAME {
                return Err(invalid("voice target entry too large"));
            }
            let mut sessions = t.sessions.clone();
            sessions.sort_unstable();
            sessions.dedup();
            let channel = match t.channel_id {
                Some(ch) => {
                    if !self.chans.0.contains_key(&ChannelId::from(ch)) {
                        return Err(not_found_channel(ch));
                    }
                    Some(ch)
                }
                None => None,
            };
            // A group, links or children only mean something on a channel.
            let (group, links, children) = if channel.is_some() {
                (t.group.clone(), t.links, t.children)
            } else {
                (String::new(), false, false)
            };
            if sessions.is_empty() && channel.is_none() {
                continue; // reaches nobody
            }
            let e = TargetEntry {
                sessions,
                channel,
                group,
                links,
                children,
            };
            if !entries.contains(&e) {
                entries.push(e);
            }
        }
        // Per-session totals, counting this definition instead of the old one.
        let (mut n_entries, mut n_sessions) = (entries.len(), 0usize);
        let mut groups: BTreeSet<String> = BTreeSet::new();
        let mut count = |es: &[TargetEntry]| {
            for e in es {
                n_sessions += e.sessions.len();
                if !e.group.is_empty() {
                    groups.insert(e.group.clone());
                }
            }
        };
        count(&entries);
        if let Some(c) = self.clients.get(&call.session) {
            for (oid, oes) in &c.targets {
                if *oid != id {
                    n_entries += oes.len();
                    count(oes);
                }
            }
        }
        if n_entries > MAX_TARGET_ENTRIES {
            return Err(status(
                pb::Code::InvalidArgument,
                format!("at most {MAX_TARGET_ENTRIES} voice target entries in all"),
            ));
        }
        if n_sessions > MAX_TARGET_SESSIONS {
            return Err(status(
                pb::Code::InvalidArgument,
                format!("at most {MAX_TARGET_SESSIONS} whispered sessions in all voice targets"),
            ));
        }
        if groups.len() > MAX_TARGET_GROUPS {
            return Err(status(
                pb::Code::InvalidArgument,
                format!("at most {MAX_TARGET_GROUPS} distinct voice target groups"),
            ));
        }
        if let Some(c) = self.clients.get_mut(&call.session) {
            c.targets.insert(id, entries);
        }
        self.voice_dirty = true;
        Ok(())
    }

    /// `E2eeSenderKeys` (Go: `handleSenderKeys`): each listed, connected
    /// recipient gets its own wrapped copy as `E2eeSenderKey`. The server
    /// only carries keys it cannot read.
    fn sender_keys(&mut self, call: &Call, m: pb::E2eeSenderKeys) -> Res {
        let invalid = |m: String| status(pb::Code::InvalidArgument, m);
        if !(m.stream <= 30 || m.stream == STREAM_SHARE_AUDIO) {
            return Err(invalid(format!(
                "stream {} cannot be distributed",
                m.stream
            )));
        }
        if m.key_id == 0 {
            return Err(invalid("key_id 0".into()));
        }
        if m.entries.is_empty() || m.entries.len() > MAX_SENDER_KEY_ENTRIES {
            return Err(invalid(format!("1 to {MAX_SENDER_KEY_ENTRIES} entries")));
        }
        let mut seen = BTreeSet::new();
        for e in &m.entries {
            if e.wrapped.len() != WRAPPED_SIZE {
                return Err(invalid(format!(
                    "wrapped key of {} bytes, want {WRAPPED_SIZE}",
                    e.wrapped.len()
                )));
            }
            if e.session == call.session {
                return Err(invalid("a key for yourself".into()));
            }
            if !seen.insert(e.session) {
                return Err(invalid(format!("session {} listed twice", e.session)));
            }
        }
        for e in &m.entries {
            if !self.clients.contains_key(&e.session) {
                continue;
            }
            let frame = encode_frame(&pb::ServerMessage {
                msg: Some(Out::SenderKey(pb::E2eeSenderKey {
                    sender: call.session,
                    stream: m.stream,
                    key_id: m.key_id,
                    wrapped: e.wrapped.clone(),
                })),
                ..Default::default()
            })
            .map_err(|_| status(pb::Code::Internal, "encode sender key"))?;
            self.send_frame(e.session, &frame);
        }
        Ok(())
    }

    /// `E2eeKeyRequest` (Go: `handleKeyRequest`): relays a request for a
    /// sender's current keys to that sender, naming the requester.
    fn key_request(&mut self, call: &Call, m: pb::E2eeKeyRequest) -> Res {
        if m.session == call.session {
            return Err(status(
                pb::Code::InvalidArgument,
                "a key request to yourself",
            ));
        }
        if !self.clients.contains_key(&m.session) {
            return Err(status(
                pb::Code::NotFound,
                format!("no session {}", m.session),
            ));
        }
        let frame = encode_frame(&pb::ServerMessage {
            msg: Some(Out::KeyRequest(pb::E2eeKeyRequest {
                session: call.session,
            })),
            ..Default::default()
        })
        .map_err(|_| status(pb::Code::Internal, "encode key request"))?;
        self.send_frame(m.session, &frame);
        Ok(())
    }
}
