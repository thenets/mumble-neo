use std::time::Instant;

use neo_proto::neo::v1::{
    self as pb, client_message, e2ee_sender_keys, server_message, voice_target_set,
};

use crate::{
    Announcement, ChannelState, Client, Error, Opened, Request, RequestMessage, ServerEvent,
    Target, UserState,
};

impl Announcement {
    /// The server supplies identity_spki when it republishes this announcement.
    pub fn authenticate_key(&self) -> pb::E2eeKey {
        pb::E2eeKey {
            dh_public: self.dh_public.clone(),
            signature: self.signature.clone(),
            identity_spki: Vec::new(),
        }
    }
}

impl From<&pb::E2eeKey> for Announcement {
    fn from(key: &pb::E2eeKey) -> Self {
        Self {
            dh_public: key.dh_public.clone(),
            signature: key.signature.clone(),
            identity_spki: key.identity_spki.clone(),
        }
    }
}

impl From<&voice_target_set::Target> for Target {
    fn from(target: &voice_target_set::Target) -> Self {
        Self {
            sessions: target.sessions.clone(),
            channel_id: target.channel_id,
            group: target.group.clone(),
            links: target.links,
            children: target.children,
        }
    }
}

impl From<Target> for voice_target_set::Target {
    fn from(target: Target) -> Self {
        Self {
            sessions: target.sessions,
            channel_id: target.channel_id,
            group: target.group,
            links: target.links,
            children: target.children,
        }
    }
}

impl From<Request> for pb::ClientMessage {
    fn from(request: Request) -> Self {
        use client_message::Msg;
        let msg = match request.message {
            RequestMessage::SenderKeys {
                stream,
                key_id,
                entries,
            } => Msg::SenderKeys(pb::E2eeSenderKeys {
                stream: stream.into(),
                key_id,
                entries: entries
                    .into_iter()
                    .map(|entry| e2ee_sender_keys::Entry {
                        session: entry.session,
                        wrapped: entry.wrapped.to_vec(),
                    })
                    .collect(),
            }),
            RequestMessage::KeyRequest { session } => {
                Msg::KeyRequest(pb::E2eeKeyRequest { session })
            }
            RequestMessage::VoiceTarget { id, targets } => Msg::VoiceTarget(pb::VoiceTargetSet {
                id: id.into(),
                targets: targets.into_iter().map(Into::into).collect(),
            }),
        };
        Self {
            req: request.id,
            msg: Some(msg),
        }
    }
}

impl Client {
    /// Applies a control message and returns buffered frames it released.
    pub fn apply_message(&mut self, message: &pb::ServerMessage, now: Instant) -> Vec<Opened> {
        use server_message::Msg;

        let event = match message.msg.as_ref() {
            Some(Msg::ServerSync(sync)) => ServerEvent::Sync {
                session: sync.session,
            },
            Some(Msg::UserState(user)) => ServerEvent::User(UserState {
                session: user.session,
                channel_id: user.channel_id,
                fingerprint: user.fingerprint.clone(),
                listening: user.listening.clone(),
                listening_add: user.listening_add.clone(),
                listening_remove: user.listening_remove.clone(),
                announcement: user.e2ee_key.as_ref().map(Into::into),
                bridged: user.bridged,
            }),
            Some(Msg::UserRemoved(removed)) => ServerEvent::UserRemoved {
                session: removed.session,
            },
            Some(Msg::ChannelState(channel)) => ServerEvent::Channel(ChannelState {
                channel_id: channel.channel_id,
                parent: channel.parent,
                links: channel.links.clone(),
                links_add: channel.links_add.clone(),
                links_remove: channel.links_remove.clone(),
            }),
            Some(Msg::ChannelRemoved(removed)) => ServerEvent::ChannelRemoved {
                channel_id: removed.channel_id,
            },
            Some(Msg::SenderKey(key)) => ServerEvent::SenderKey {
                sender: key.sender,
                stream: key.stream,
                key_id: key.key_id,
                wrapped: key.wrapped.clone(),
            },
            Some(Msg::KeyRequest(request)) => ServerEvent::KeyRequest {
                session: request.session,
            },
            Some(Msg::Result(result)) => ServerEvent::Result {
                request_id: message.req,
                ok: result.code == pb::Code::Ok as i32,
            },
            _ => return Vec::new(),
        };
        self.apply(event, now)
    }

    pub fn drain_messages(&mut self) -> Vec<pb::ClientMessage> {
        self.drain_requests().into_iter().map(Into::into).collect()
    }

    /// Tracks an application-owned VoiceTargetSet that the caller sends
    /// directly. Its normal server Result settles the proposal.
    pub fn propose_voice_target(
        &mut self,
        target: &pb::VoiceTargetSet,
        request_id: u32,
        now: Instant,
    ) -> Result<(), Error> {
        let id = u8::try_from(target.id).map_err(|_| Error::Stream)?;
        let definition = target.targets.iter().map(Target::from).collect();
        self.track_voice_target(id, definition, request_id, now)
    }
}
