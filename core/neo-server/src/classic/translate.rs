//! Message translation between the neo protocol and Mumble's (Go:
//! `bridge/translate.go`). Both sides use the same ids (a neo session id is
//! the Mumble session id, a neo channel id the Mumble channel id; root is 0
//! on both), the same permission bits, and deltas with field presence, so
//! most of it is a field-by-field copy. What differs:
//!
//! - text: Markdown on neo, HTML on Mumble ([`super::text`]);
//! - registered user ids: neo has none for 0 (unregistered) where Mumble
//!   uses 0 for SuperUser and -1 for none;
//! - user hashes: Mumble shows a certificate hash, neo has the identity
//!   fingerprint (the gateway's key for a classic user is stable per
//!   certificate, so the fingerprint is just as stable an identity);
//! - long comments and descriptions travel as SHA-256 blob hashes on neo
//!   and as SHA-1 hashes fetched with RequestBlob on Mumble: those are not
//!   bridged (the classic client sees no comment), and neither are avatars.

use neo_proto::neo::v1 as npb;

use super::pb;
use super::text::{html_to_markdown, markdown_to_html};

/// Mumble's "not registered" user id (-1 as u32).
pub const MUMBLE_NO_USER: u32 = u32::MAX;

// Bandwidth accounting (bits per second at 50 frames/s of 20 ms):
//
// - the router charges a bridged frame body + the voice packet overhead,
//   body = 8 + Opus + 16 (docs/e2ee.md section 3.5): Opus + 64 bytes, so
//   the Opus bitrate that fits max_bandwidth M is M - 64*400;
// - a Mumble client sizes its bitrate so that bitrate plus its own estimate
//   of the overhead (IP, UDP, crypto, header, sequence and length bytes: 37
//   bytes a packet at 20 ms) stays under the max_bandwidth it is told, B:
//   bitrate <= B - 37*400.
//
// Telling it B = M - (64-37)*400 makes the two agree, so a stock client at
// 20 ms never has frames dropped for bandwidth.
pub const ROUTER_FRAME_OVERHEAD: u32 = 64;
pub const CLASSIC_FRAME_OVERHEAD: u32 = 37;
pub const FRAMES_PER_SECOND: u32 = 50;

/// The max_bandwidth to tell Mumble clients for neo's max_bandwidth (0,
/// unlimited, stays 0).
pub fn classic_bandwidth(neo: u32) -> u32 {
    let cut = (ROUTER_FRAME_OVERHEAD - CLASSIC_FRAME_OVERHEAD) * 8 * FRAMES_PER_SECOND;
    if neo == 0 {
        return 0;
    }
    if neo <= cut + 8000 {
        return 8000;
    }
    neo - cut
}

/// The highest Opus bitrate whose 20 ms frames fit neo's max_bandwidth: the
/// ceiling for re-encoding.
pub fn opus_bitrate_cap(neo: u32) -> i64 {
    if neo == 0 {
        return 128_000;
    }
    (i64::from(neo) - i64::from(ROUTER_FRAME_OVERHEAD * 8 * FRAMES_PER_SECOND)).max(8000)
}

/// Converts a neo ChannelState (snapshot or delta). With `with_links` false
/// the full links list is left out: the snapshot sends links in a second
/// pass, once every channel exists on the client.
pub fn channel_to_mumble(c: &npb::ChannelState, with_links: bool) -> pb::ChannelState {
    let mut m = pb::ChannelState {
        channel_id: Some(c.channel_id),
        parent: c.parent,
        name: c.name.clone(),
        position: c.position,
        temporary: c.temporary,
        max_users: c.max_users,
        is_enter_restricted: c.enter_restricted,
        can_enter: c.can_enter,
        links_add: c.links_add.clone(),
        links_remove: c.links_remove.clone(),
        ..Default::default()
    };
    if c.channel_id == 0 {
        m.parent = None;
    }
    if with_links {
        m.links = c.links.clone();
    }
    if let Some(d) = &c.description {
        m.description = Some(markdown_to_html(d));
    }
    m
}

/// Converts a neo UserState (snapshot, join or delta).
pub fn user_to_mumble(u: &npb::UserState) -> pb::UserState {
    let mut m = pb::UserState {
        session: Some(u.session),
        name: u.name.clone(),
        channel_id: u.channel_id,
        mute: u.mute,
        deaf: u.deaf,
        suppress: u.suppress,
        self_mute: u.self_mute,
        self_deaf: u.self_deaf,
        priority_speaker: u.priority_speaker,
        recording: u.recording,
        plugin_identity: u.plugin_identity.clone(),
        hash: u.fingerprint.clone(),
        ..Default::default()
    };
    if u.actor != 0 {
        m.actor = Some(u.actor);
    }
    if let Some(id) = u.user_id {
        m.user_id = Some(if id != 0 { id } else { MUMBLE_NO_USER });
    }
    if let Some(c) = &u.comment {
        m.comment = Some(markdown_to_html(c));
    }
    m.listening_channel_add = u
        .listening
        .iter()
        .chain(u.listening_add.iter())
        .copied()
        .collect();
    m.listening_channel_remove = u.listening_remove.clone();
    // Go ranges over a map (random order); the order carries no meaning.
    let mut vols: Vec<_> = u.listening_volume.iter().collect();
    vols.sort_by_key(|(ch, _)| **ch);
    for (ch, v) in vols {
        m.listening_volume_adjustment
            .push(pb::user_state::VolumeAdjustment {
                listening_channel: Some(*ch),
                volume_adjustment: Some(*v),
            });
    }
    m
}

/// Converts a departure. A kick or ban carries its actor and reason, so the
/// Mumble client says who removed whom and why.
pub fn user_removed_to_mumble(r: &npb::UserRemoved) -> pb::UserRemove {
    let mut m = pb::UserRemove {
        session: r.session,
        ..Default::default()
    };
    let reason = npb::RemoveReason::try_from(r.reason).unwrap_or(npb::RemoveReason::Left);
    if matches!(
        reason,
        npb::RemoveReason::Kicked | npb::RemoveReason::Banned
    ) {
        m.actor = Some(r.actor);
        m.reason = Some(r.message.clone());
        if reason == npb::RemoveReason::Banned {
            m.ban = Some(true);
        }
    }
    m
}

/// Converts a delivered text message.
pub fn text_to_mumble(t: &npb::TextMessage) -> pb::TextMessage {
    let mut msg = markdown_to_html(&t.message);
    if !t.attachments.is_empty() {
        if !msg.is_empty() {
            msg.push_str("<br/>");
        }
        msg.push_str("<i>(an attachment, which classic Mumble clients cannot show)</i>");
    }
    pb::TextMessage {
        actor: (t.actor != 0).then_some(t.actor),
        session: t.sessions.clone(),
        channel_id: t.channel_ids.clone(),
        tree_id: t.tree_ids.clone(),
        message: msg,
    }
}

/// Maps a neo handshake refusal. `has_cert` says whether the classic client
/// presented a certificate (a registered-only server can then tell a guest
/// that it needs one).
pub fn reject_to_mumble(r: &npb::Reject, has_cert: bool) -> pb::Reject {
    use pb::reject::RejectType as T;
    let mut t = T::None;
    let mut reason = r.message.clone();
    let rr = npb::RejectReason::try_from(r.reason).unwrap_or(npb::RejectReason::None);
    match rr {
        npb::RejectReason::WrongVersion => t = T::WrongVersion,
        npb::RejectReason::InvalidUsername => t = T::InvalidUsername,
        npb::RejectReason::WrongServerPassword => t = T::WrongServerPw,
        npb::RejectReason::UsernameInUse => t = T::UsernameInUse,
        npb::RejectReason::ServerFull => t = T::ServerFull,
        npb::RejectReason::Banned => {
            // Murmur refuses a banned client with no type and this text.
            if reason.is_empty() {
                reason = "You are banned from this server.".into();
            }
        }
        npb::RejectReason::RegisteredOnly => {
            if !has_cert {
                t = T::NoCertificate;
            }
            if reason.is_empty() {
                reason = "This server only admits registered users.".into();
            }
        }
        npb::RejectReason::RateLimited => {
            if reason.is_empty() {
                reason = "Too many connection attempts; try again later.".into();
            }
        }
        _ => {}
    }
    if reason.is_empty() {
        reason = enum_name_reject(r.reason);
    }
    pb::Reject {
        r#type: Some(t as i32),
        reason: Some(reason),
    }
}

/// Go's `RejectReason.String()`: the name, or the number for an unknown one.
fn enum_name_reject(v: i32) -> String {
    match npb::RejectReason::try_from(v) {
        Ok(r) => r.as_str_name().to_string(),
        Err(_) => v.to_string(),
    }
}

/// Go's `Code.String()`.
fn enum_name_code(v: i32) -> String {
    match npb::Code::try_from(v) {
        Ok(c) => c.as_str_name().to_string(),
        Err(_) => v.to_string(),
    }
}

/// Maps a refused request to the PermissionDenied a Mumble client shows.
/// `name` is the channel or user name the request was about, for the
/// denial types that show one.
pub fn result_to_denied(r: &npb::Result, name: &str) -> pb::PermissionDenied {
    use pb::permission_denied::DenyType as D;
    let mut m = pb::PermissionDenied::default();
    let code = npb::Code::try_from(r.code).ok();
    let t = match code {
        Some(npb::Code::PermissionDenied) => {
            // Mumble's permission field is 32 bits wide.
            m.permission = Some(r.permission as u32);
            m.channel_id = Some(r.channel_id);
            if r.session != 0 {
                m.session = Some(r.session);
            }
            D::Permission
        }
        Some(npb::Code::AdminProtected) => D::SuperUser,
        Some(npb::Code::InvalidChannelName) => {
            m.name = Some(name.to_string());
            D::ChannelName
        }
        Some(npb::Code::TextTooLong) => D::TextTooLong,
        Some(npb::Code::TemporaryChannel) => D::TemporaryChannel,
        Some(npb::Code::InvalidUsername) => {
            m.name = Some(name.to_string());
            D::UserName
        }
        Some(npb::Code::ChannelFull) => D::ChannelFull,
        Some(npb::Code::NestingLimit) => D::NestingLimit,
        Some(npb::Code::ChannelCountLimit) => D::ChannelCountLimit,
        Some(npb::Code::ChannelListenerLimit) => D::ChannelListenerLimit,
        Some(npb::Code::UserListenerLimit) => D::UserListenerLimit,
        _ => D::Text,
    };
    m.r#type = Some(t as i32);
    if t == D::Text || !r.message.is_empty() {
        let reason = if r.message.is_empty() {
            enum_name_code(r.code)
        } else {
            r.message.clone()
        };
        m.reason = Some(reason);
    }
    m
}

/// A PermissionDenied carrying only a text, for what the gateway refuses
/// itself.
pub fn denied_text(reason: &str) -> pb::PermissionDenied {
    pb::PermissionDenied {
        r#type: Some(pb::permission_denied::DenyType::Text as i32),
        reason: Some(reason.to_string()),
        ..Default::default()
    }
}

/// What a classic UserState request asks of neo.
#[derive(Debug, Default, PartialEq)]
pub struct UserStateRequest {
    /// The UserStateChange, `None` when nothing in the request maps to one.
    pub change: Option<npb::UserStateChange>,
    /// The request asks to register the user (user_id 0 is how a Mumble
    /// client asks for that).
    pub register: bool,
    /// New access tokens (only for the client itself; `None`: unchanged).
    pub tokens: Option<Vec<String>>,
}

/// Converts a classic client's UserState request. `me` is the client's
/// session (Mumble sends its own session, or none, for itself).
pub fn user_state_from_mumble(m: &pb::UserState, me: u32) -> UserStateRequest {
    let mut target = m.session();
    if target == me {
        target = 0;
    }
    let mut c = npb::UserStateChange {
        session: target,
        channel_id: m.channel_id,
        mute: m.mute,
        deaf: m.deaf,
        suppress: m.suppress,
        priority_speaker: m.priority_speaker,
        listening_add: m.listening_channel_add.clone(),
        listening_remove: m.listening_channel_remove.clone(),
        ..Default::default()
    };
    let mut tokens = None;
    if target == 0 {
        c.self_mute = m.self_mute;
        c.self_deaf = m.self_deaf;
        c.recording = m.recording;
        c.plugin_context = m.plugin_context.clone();
        c.plugin_identity = m.plugin_identity.clone();
        for v in &m.listening_volume_adjustment {
            c.listening_volume
                .insert(v.listening_channel(), v.volume_adjustment());
        }
        // Go hands the (possibly nil) slice on: an empty list is "no
        // change" there too, since TokensSet is only sent for a non-nil one
        // and protobuf decodes an absent repeated field as nil.
        if !m.temporary_access_tokens.is_empty() {
            tokens = Some(m.temporary_access_tokens.clone());
        }
    }
    if let Some(cm) = &m.comment {
        c.comment = Some(html_to_markdown(cm));
    }
    if m.texture.as_ref().is_some_and(|t| t.is_empty()) && target != 0 {
        c.reset_avatar = Some(true);
    }
    let register = m.user_id == Some(0);
    let empty = npb::UserStateChange {
        session: target,
        ..Default::default()
    };
    UserStateRequest {
        change: (c != empty).then_some(c),
        register,
        tokens,
    }
}

/// Converts a VoiceTarget's recipient sets.
pub fn voice_target_from_mumble(m: &pb::VoiceTarget) -> Vec<npb::voice_target_set::Target> {
    m.targets
        .iter()
        .map(|t| npb::voice_target_set::Target {
            sessions: t.session.clone(),
            channel_id: t.channel_id,
            group: t.group().to_string(),
            links: t.links(),
            children: t.children(),
        })
        .collect()
}

/// Maps a neo voice context to Mumble's. Loopback has no context of its own
/// in Mumble (murmur echoes it as normal speech).
pub fn context_to_mumble(c: u8) -> u32 {
    match c {
        neo_wire::CONTEXT_SHOUT => 1,
        neo_wire::CONTEXT_WHISPER => 2,
        neo_wire::CONTEXT_LISTEN => 3,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// TestClassicBandwidth: the bandwidth told to Mumble clients makes
    /// their bitrate fit what the router charges for the same audio.
    #[test]
    fn classic_bandwidth_matches_the_routers_charge() {
        let neo = 82000; // the default max_bandwidth
        let b = classic_bandwidth(neo);
        let mumble_bitrate =
            i64::from(b) - i64::from(CLASSIC_FRAME_OVERHEAD * 8 * FRAMES_PER_SECOND);
        let router_charge =
            mumble_bitrate + i64::from(ROUTER_FRAME_OVERHEAD * 8 * FRAMES_PER_SECOND);
        assert_eq!(router_charge, i64::from(neo), "classic {b}");
        assert_eq!(opus_bitrate_cap(neo), mumble_bitrate);
        assert_eq!(classic_bandwidth(0), 0);
        assert_eq!(classic_bandwidth(9000), 8000);
    }

    #[test]
    fn reject_to_mumble_maps_each_reason() {
        use npb::RejectReason as R;
        use pb::reject::RejectType as T;
        for (neo, has_cert, want) in [
            (R::WrongServerPassword, true, T::WrongServerPw),
            (R::UsernameInUse, true, T::UsernameInUse),
            (R::InvalidUsername, true, T::InvalidUsername),
            (R::ServerFull, true, T::ServerFull),
            (R::WrongVersion, true, T::WrongVersion),
            (R::Banned, true, T::None),
            (R::RegisteredOnly, false, T::NoCertificate),
            (R::RegisteredOnly, true, T::None),
            (R::RateLimited, true, T::None),
        ] {
            let m = reject_to_mumble(
                &npb::Reject {
                    reason: neo as i32,
                    ..Default::default()
                },
                has_cert,
            );
            assert_eq!(m.r#type(), want, "{neo:?} cert {has_cert}");
            assert!(!m.reason().is_empty(), "{neo:?}");
        }
        let m = reject_to_mumble(
            &npb::Reject {
                reason: R::Banned as i32,
                ..Default::default()
            },
            true,
        );
        assert_eq!(m.reason(), "You are banned from this server.");
    }

    #[test]
    fn result_to_denied_maps_each_code() {
        use npb::Code as C;
        use pb::permission_denied::DenyType as D;
        let m = result_to_denied(
            &npb::Result {
                code: C::PermissionDenied as i32,
                permission: 0x4,
                channel_id: 7,
                ..Default::default()
            },
            "",
        );
        assert_eq!(m.r#type(), D::Permission);
        assert_eq!((m.permission(), m.channel_id()), (0x4, 7));
        let m = result_to_denied(
            &npb::Result {
                code: C::InvalidChannelName as i32,
                ..Default::default()
            },
            "bad/name",
        );
        assert_eq!((m.r#type(), m.name()), (D::ChannelName, "bad/name"));
        for (code, want) in [
            (C::TextTooLong, D::TextTooLong),
            (C::ChannelFull, D::ChannelFull),
            (C::NestingLimit, D::NestingLimit),
            (C::AdminProtected, D::SuperUser),
            (C::TemporaryChannel, D::TemporaryChannel),
            (C::UserListenerLimit, D::UserListenerLimit),
            (C::ChannelListenerLimit, D::ChannelListenerLimit),
            (C::ChannelCountLimit, D::ChannelCountLimit),
        ] {
            let got = result_to_denied(
                &npb::Result {
                    code: code as i32,
                    ..Default::default()
                },
                "",
            );
            assert_eq!(got.r#type(), want, "{code:?}");
        }
        let m = result_to_denied(
            &npb::Result {
                code: C::RateLimited as i32,
                message: "slow down".into(),
                ..Default::default()
            },
            "",
        );
        assert_eq!((m.r#type(), m.reason()), (D::Text, "slow down"));
        let m = result_to_denied(
            &npb::Result {
                code: C::Internal as i32,
                ..Default::default()
            },
            "",
        );
        assert_eq!(m.reason(), "CODE_INTERNAL");
    }

    #[test]
    fn user_to_mumble_copies_with_presence() {
        let u = user_to_mumble(&npb::UserState {
            session: 5,
            name: Some("nina".into()),
            channel_id: Some(0),
            user_id: Some(0),
            self_mute: Some(true),
            fingerprint: Some("ab12".into()),
            comment: Some("**hi**".into()),
            listening: vec![3],
            listening_add: vec![4],
            actor: 2,
            ..Default::default()
        });
        assert_eq!(u.session(), 5);
        assert_eq!(u.name(), "nina");
        assert_eq!(u.channel_id, Some(0));
        assert_eq!(u.user_id(), MUMBLE_NO_USER);
        assert!(u.self_mute());
        assert_eq!(u.hash(), "ab12");
        assert_eq!(u.comment(), "<b>hi</b>");
        assert_eq!(u.listening_channel_add.len(), 2);
        assert_eq!(u.actor(), 2);
        let u = user_to_mumble(&npb::UserState {
            session: 5,
            user_id: Some(9),
            ..Default::default()
        });
        assert_eq!(u.user_id(), 9);
        assert!(u.name.is_none());
        let u = user_to_mumble(&npb::UserState {
            session: 5,
            self_deaf: Some(false),
            ..Default::default()
        });
        assert!(u.user_id.is_none() && u.self_deaf.is_some());
    }

    #[test]
    fn channel_to_mumble_root_and_child() {
        let c = channel_to_mumble(
            &npb::ChannelState {
                channel_id: 0,
                name: Some("Root".into()),
                links: vec![2],
                ..Default::default()
            },
            false,
        );
        assert!(c.parent.is_none() && c.links.is_empty() && c.name() == "Root");
        let c = channel_to_mumble(
            &npb::ChannelState {
                channel_id: 3,
                parent: Some(0),
                links: vec![2],
                description: Some("*x*".into()),
                ..Default::default()
            },
            true,
        );
        assert_eq!(c.parent, Some(0));
        assert_eq!(c.links.len(), 1);
        assert_eq!(c.description(), "<i>x</i>");
    }

    #[test]
    fn user_state_from_mumble_self_other_register_empty_comment() {
        let r = user_state_from_mumble(
            &pb::UserState {
                session: Some(4),
                self_mute: Some(true),
                channel_id: Some(2),
                ..Default::default()
            },
            4,
        );
        let c = r.change.expect("self change");
        assert!(!r.register);
        assert_eq!(c.session, 0);
        assert_eq!(c.self_mute, Some(true));
        assert_eq!(c.channel_id, Some(2));
        // Self-only fields are ignored for another user.
        let r = user_state_from_mumble(
            &pb::UserState {
                session: Some(9),
                self_mute: Some(true),
                mute: Some(true),
                ..Default::default()
            },
            4,
        );
        let c = r.change.unwrap();
        assert_eq!(c.session, 9);
        assert!(c.self_mute.is_none());
        assert_eq!(c.mute, Some(true));
        let r = user_state_from_mumble(
            &pb::UserState {
                session: Some(4),
                user_id: Some(0),
                ..Default::default()
            },
            4,
        );
        assert!(r.register && r.change.is_none());
        let r = user_state_from_mumble(&pb::UserState::default(), 4);
        assert!(r.change.is_none() && !r.register);
        let r = user_state_from_mumble(
            &pb::UserState {
                comment: Some("<b>x</b>".into()),
                ..Default::default()
            },
            4,
        );
        assert_eq!(r.change.unwrap().comment.as_deref(), Some("**x**"));
    }

    #[test]
    fn voice_target_from_mumble_copies_targets() {
        let ts = voice_target_from_mumble(&pb::VoiceTarget {
            id: Some(3),
            targets: vec![
                pb::voice_target::Target {
                    session: vec![5, 6],
                    ..Default::default()
                },
                pb::voice_target::Target {
                    channel_id: Some(2),
                    links: Some(true),
                    children: Some(true),
                    group: Some("admin".into()),
                    ..Default::default()
                },
            ],
        });
        assert_eq!(ts.len(), 2);
        assert_eq!(ts[0].sessions.len(), 2);
        assert!(ts[0].channel_id.is_none());
        assert_eq!(ts[1].channel_id, Some(2));
        assert!(ts[1].links && ts[1].children);
        assert_eq!(ts[1].group, "admin");
    }

    #[test]
    fn context_to_mumble_maps_loopback_to_normal() {
        for (neo, want) in [
            (neo_wire::CONTEXT_NORMAL, 0),
            (neo_wire::CONTEXT_SHOUT, 1),
            (neo_wire::CONTEXT_WHISPER, 2),
            (neo_wire::CONTEXT_LISTEN, 3),
            (neo_wire::CONTEXT_LOOPBACK, 0),
        ] {
            assert_eq!(context_to_mumble(neo), want, "context {neo}");
        }
    }
}
