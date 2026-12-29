//! Uploaded blobs (Go: `state/handle_blobs.go` and the live references of
//! `blobs_support.go`): whether a session may upload for a purpose and
//! target (asked before the body is read), and applying a stored upload:
//! AVATAR and COMMENT set the uploader's own avatar or comment, another
//! user's is refused (with ResetUserContent it can only be cleared, through
//! `UserStateChange`); CHANNEL_DESCRIPTION needs Write on the channel;
//! ATTACHMENT waits for a later `TextMessageSend` to publish it.
//!
//! The session layer (`session/blobs.rs`) has already checked the size, the
//! media type, UTF-8 and the hash, and stored the blob.

use super::*;

/// The `Result` a failed check becomes.
fn result_of(s: Status) -> pb::Result {
    pb::Result {
        code: s.code as i32,
        permission: s.permission,
        channel_id: s.channel,
        session: s.session,
        message: s.message,
        ..Default::default()
    }
}

fn ok_result(hash: Option<&Hash>) -> pb::Result {
    pb::Result {
        code: pb::Code::Ok as i32,
        hash: hash.map(|h| h.to_vec()).unwrap_or_default(),
        ..Default::default()
    }
}

impl State {
    /// Answers the permission part of [`State::blob_uploaded`], before any
    /// body byte is read (Go: `handleBlobCheck`).
    pub fn blob_check(&mut self, session: u32, put: &pb::BlobPut) -> pb::Result {
        if !self.clients.contains_key(&session) {
            return result_of(status(pb::Code::NotFound, "session is gone"));
        }
        let call = blob_call(session);
        match self.check_blob_purpose(&call, put) {
            Ok(()) => ok_result(None),
            Err(s) => result_of(s),
        }
    }

    /// Applies a stored upload of `hash` for `put`; a refused upload that
    /// stored new content (`fresh`) is deleted again unless something
    /// published it meanwhile (Go: `handleBlobUploaded`). The `Result` for
    /// the upload stream carries the hash on OK.
    pub fn blob_uploaded(
        &mut self,
        session: u32,
        put: &pb::BlobPut,
        hash: Hash,
        fresh: bool,
    ) -> pb::Result {
        if !self.clients.contains_key(&session) {
            if fresh {
                self.discard_blob(&hash);
            }
            return result_of(status(pb::Code::NotFound, "session is gone"));
        }
        if hash == [0; 32] {
            return result_of(status(pb::Code::InvalidArgument, "missing blob"));
        }
        let call = blob_call(session);
        let out = self
            .check_blob_purpose(&call, put)
            .and_then(|()| self.apply_blob(&call, put, hash));
        self.after_drain();
        match out {
            Ok(()) => ok_result(Some(&hash)),
            Err(s) => {
                if fresh {
                    self.discard_blob(&hash);
                }
                result_of(s)
            }
        }
    }

    /// Whether `call.session` may upload for `put`: its own avatar or
    /// comment (another user's is refused, see `other_user_content`), the
    /// description of a channel it has Write on, or an attachment when it
    /// has TextMessage in its channel.
    fn check_blob_purpose(&mut self, call: &Call, put: &pb::BlobPut) -> Res {
        use pb::BlobPurpose as P;
        match P::try_from(put.purpose) {
            Ok(p @ (P::Avatar | P::Comment)) => {
                let t = self.target(call, put.target_id)?;
                if t != call.session {
                    let what = if p == P::Comment { "comment" } else { "avatar" };
                    return self.other_user_content(call, t, what);
                }
                Ok(())
            }
            Ok(P::ChannelDescription) => {
                let ch = self.channel_id(put.target_id)?;
                self.need(call.session, ch, acl::PERM_WRITE)
            }
            Ok(P::Attachment) => {
                let ch = self.clients[&call.session].channel;
                self.need(call.session, ch, acl::PERM_TEXT_MESSAGE)
            }
            _ => Err(status(pb::Code::InvalidArgument, "unknown blob purpose")),
        }
    }

    /// Applies an upload `check_blob_purpose` allowed.
    fn apply_blob(&mut self, call: &Call, put: &pb::BlobPut, hash: Hash) -> Res {
        use pb::BlobPurpose as P;
        match P::try_from(put.purpose) {
            Ok(P::Avatar) => self.apply_avatar(call, put.target_id, hash),
            Ok(P::Comment) => self.apply_comment(call, put.target_id, hash),
            Ok(P::ChannelDescription) => self.apply_description(call, put.target_id, hash),
            Ok(P::Attachment) => self.use_blobs(&[hash], false),
            _ => Err(status(pb::Code::InvalidArgument, "unknown blob purpose")),
        }
    }

    /// Deletes a refused upload unless another operation published it.
    fn discard_blob(&self, hash: &Hash) {
        if let Err(e) = self.opts.store.delete_pending_blob(hash) {
            self.log(&format!("state: delete refused upload: {e}"));
        }
    }

    /// An upload aimed at another user's avatar or comment: with
    /// ResetUserContent it may only be cleared (`UserStateChange`), never
    /// replaced, so the upload fails either way.
    fn other_user_content(&mut self, call: &Call, target: u32, what: &str) -> Res {
        self.protected(call.session, target)?;
        self.need(
            call.session,
            store::ROOT_CHANNEL,
            acl::PERM_RESET_USER_CONTENT,
        )?;
        Err(status(
            pb::Code::InvalidArgument,
            format!("another user's {what} can only be cleared"),
        ))
    }

    /// Checks that the blobs exist and have not expired; `publish` releases
    /// their pending budget (Go: `useBlobs`).
    fn use_blobs(&self, hashes: &[Hash], publish: bool) -> Res {
        if hashes.is_empty() {
            return Ok(());
        }
        match self.opts.store.use_blobs(hashes, self.now(), publish) {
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

    fn apply_avatar(&mut self, call: &Call, target: u32, hash: Hash) -> Res {
        let t = self.target(call, target)?;
        if t != call.session {
            return self.other_user_content(call, t, "avatar");
        }
        self.use_blobs(&[hash], true)?;
        if self.clients[&t].avatar_hash == hash {
            return Ok(());
        }
        self.clients.get_mut(&t).unwrap().avatar_hash = hash;
        self.broadcast_user(
            t,
            pb::UserState {
                session: t,
                actor: call.session,
                avatar_hash: Some(hash_bytes(&hash)),
                ..Default::default()
            },
        );
        self.store_user(t);
        Ok(())
    }

    fn apply_comment(&mut self, call: &Call, target: u32, hash: Hash) -> Res {
        let t = self.target(call, target)?;
        if t != call.session {
            return self.other_user_content(call, t, "comment");
        }
        let text = self.blob_text(&hash)?;
        // The UserStateChange path checks the length, decides inline vs
        // hash, broadcasts and persists.
        self.user_state_change(
            call,
            pb::UserStateChange {
                comment: Some(text),
                ..Default::default()
            },
        )
    }

    fn apply_description(&mut self, call: &Call, target: u32, hash: Hash) -> Res {
        let ch = self.channel_id(target)?;
        self.need(call.session, ch, acl::PERM_WRITE)?;
        let text = self.blob_text(&hash)?;
        self.channel_update(
            call,
            pb::ChannelUpdate {
                channel_id: ch as u32,
                description: Some(text),
                ..Default::default()
            },
        )
    }

    /// Loads a (small) text blob the session layer just stored.
    fn blob_text(&self, hash: &Hash) -> Res<String> {
        let b = match self.opts.store.get_blob(hash) {
            Ok(b) => b,
            Err(e) => {
                self.log(&format!("state: load uploaded text blob: {e}"));
                return Err(status(
                    pb::Code::Internal,
                    "could not load the uploaded text",
                ));
            }
        };
        if b.data.len() as u64 > u64::from(self.cfg.max_comment_length) {
            return Err(status(
                pb::Code::TextTooLong,
                format!("text longer than {} bytes", self.cfg.max_comment_length),
            ));
        }
        String::from_utf8(b.data)
            .map_err(|_| status(pb::Code::InvalidArgument, "text is not UTF-8"))
    }

    /// The blob hashes the live state points at: online users' avatars and
    /// long comments, channel descriptions (Go: `referencedBlobs`).
    pub fn referenced_blobs(&self) -> BTreeSet<Hash> {
        let mut refs = BTreeSet::new();
        let mut add = |h: &Hash| {
            if *h != [0; 32] {
                refs.insert(*h);
            }
        };
        for c in self.clients.values() {
            add(&c.avatar_hash);
            add(&c.comment_hash);
        }
        for ch in self.chans.0.values() {
            add(&ch.ch.description_hash);
        }
        refs
    }
}

/// The call a blob stream acts as: no request id, so nothing is replied on
/// the control stream.
fn blob_call(session: u32) -> Call {
    Call {
        session,
        req: 0,
        replied: false,
        result: None,
    }
}
