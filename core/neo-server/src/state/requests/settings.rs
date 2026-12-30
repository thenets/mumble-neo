//! Runtime settings (Go: `state/handle_settings.go`): `ServerConfigSet`
//! changes the settings an admin may change while the server runs, stores
//! them in the config table (keyed by flag name, in flag syntax, as Go does)
//! and applies them at once, announcing the complete new `ServerConfig` to
//! every session.

use super::*;

/// The fields `m` sets, by flag name, in flag syntax (what the store keeps
/// and [`Config::set_setting`] parses), in the order of `config::SETTINGS`
/// (Go: `settingValues`).
fn setting_values(m: &pb::ServerConfigSet) -> Vec<(&'static str, String)> {
    let num = |v: Option<u32>| v.map(|v| v.to_string());
    let boolean = |v: Option<bool>| v.map(|v| v.to_string());
    [
        ("server-name", m.server_name.clone()),
        ("max-users", num(m.max_users)),
        ("registered-only", boolean(m.registered_only)),
        ("max-bandwidth", num(m.max_bandwidth)),
        ("allow-recording", boolean(m.allow_recording)),
        ("screen-share", boolean(m.screen_share_enabled)),
        ("text-message-length", num(m.text_message_length)),
        ("max-attachment-bytes", num(m.max_attachment_bytes)),
        ("max-avatar-bytes", num(m.max_avatar_bytes)),
        ("message-limit", num(m.message_limit)),
        ("message-burst", num(m.message_burst)),
        ("channel-nesting-limit", num(m.channel_nesting_limit)),
        ("welcome-text", m.welcome_text.clone()),
        ("camera", boolean(m.camera_enabled)),
        ("max-registered-users", num(m.max_registered_users)),
    ]
    .into_iter()
    .filter_map(|(flag, v)| v.map(|v| (flag, v)))
    .collect()
}

fn invalid(message: impl Into<String>) -> Status {
    status(pb::Code::InvalidArgument, message)
}

impl State {
    /// `ServerConfigSet`: Write in root (never from a bridged session);
    /// builds the whole new configuration and validates it
    /// (INVALID_ARGUMENT naming the field, nothing applied), stores the
    /// changes in one transaction, then applies them ([`State::apply_config`]),
    /// which re-sends `ServerConfig` to everyone before the Result.
    pub(super) fn server_config_set(&mut self, call: &Call, m: pb::ServerConfigSet) -> Res {
        if self.clients[&call.session].bridged {
            return Err(denied(acl::PERM_WRITE, store::ROOT_CHANNEL));
        }
        self.need(call.session, store::ROOT_CHANNEL, acl::PERM_WRITE)?;
        let set = setting_values(&m);
        let mut reset: Vec<&'static str> = Vec::new();
        for field in &m.reset_fields {
            let Some(flag) = config::setting_by_field(field) else {
                return Err(invalid(format!(
                    "reset: {} is not a setting",
                    crate::relay::go_quote(field)
                )));
            };
            if set.iter().any(|(f, _)| *f == flag) {
                return Err(invalid(format!("{field} is both set and reset")));
            }
            if !reset.contains(&flag) {
                reset.push(flag);
            }
        }
        if set.is_empty() && reset.is_empty() {
            return Ok(());
        }
        let mut next = self.cfg.clone();
        for (flag, v) in &set {
            if let Err(e) = next.set_setting(flag, v) {
                let field = config::setting_field(flag).unwrap_or(flag);
                return Err(invalid(format!("{field}: {e}")));
            }
        }
        for name in &reset {
            next.reset_setting(name, &self.base).map_err(invalid)?;
        }
        next.check_settings().map_err(invalid)?;
        let mut welcome = self.welcome.clone();
        if let Some(w) = &m.welcome_text {
            if w.len() as u64 > u64::from(next.max_comment_length) {
                return Err(invalid(format!(
                    "welcome_text must be at most {} bytes (max_comment_length)",
                    next.max_comment_length
                )));
            }
            welcome = w.clone();
        } else if reset.contains(&"welcome-text") {
            // Back to -welcome-text, or -welcome-text-file read again now.
            welcome = next
                .welcome()
                .map_err(|e| status(pb::Code::Internal, format!("welcome_text: {e}")))?;
        }
        next.validate().map_err(invalid)?;
        let values: Vec<(&str, &str)> = set.iter().map(|(f, v)| (*f, v.as_str())).collect();
        if let Err(e) = self.opts.store.update_config_values(&values, &reset) {
            self.log(&format!("state: store settings: {e}"));
            return Err(status(pb::Code::Internal, "could not store the settings"));
        }
        let mut keys: Vec<&str> = set.iter().map(|(f, _)| *f).collect();
        keys.sort_unstable();
        self.log(&format!(
            "server settings changed by={} set=[{}] reset=[{}]",
            slog_value(&self.clients[&call.session].name),
            keys.join(" "),
            reset.join(" ")
        ));
        self.apply_config(next, welcome, call.session);
        Ok(())
    }

    /// Makes `next` the configuration in effect (and `welcome` the welcome
    /// text) for everything that reads it: the owner's own checks and the
    /// session layer's limits at once, voice routing with the next snapshot
    /// when the bandwidth limit changed. Turning screen sharing or cameras off
    /// ends every live one. Everyone gets the complete new `ServerConfig`,
    /// with the welcome text when it changed (Go: `applyConfig`).
    fn apply_config(&mut self, next: Config, welcome: String, actor: u32) {
        let prev = std::mem::replace(&mut self.cfg, next);
        if prev.max_bandwidth != self.cfg.max_bandwidth {
            self.voice_dirty = true;
        }
        let sessions: Vec<u32> = self.clients.keys().copied().collect();
        if prev.screen_share && !self.cfg.screen_share {
            for &s in &sessions {
                self.end_share(s, None, actor);
            }
        }
        if prev.camera && !self.cfg.camera {
            for &s in &sessions {
                self.end_camera(s, None, actor);
            }
        }
        let mut sc = self.server_config();
        sc.actor = actor;
        if welcome != self.welcome {
            sc.welcome_text = Some(welcome.clone());
            self.welcome = welcome;
        }
        let msg = pb::ServerMessage {
            msg: Some(Out::ServerConfig(sc)),
            ..Default::default()
        };
        let frame = match encode_frame(&msg) {
            Ok(f) => f,
            Err(e) => {
                self.log(&format!("state: encode: {e}"));
                return;
            }
        };
        for s in sessions {
            self.send_frame(s, &frame);
        }
    }
}

/// What the session tests cannot reach: bridged sessions (the classic bridge
/// is not ported) and the transport a session reports, at the state level.
#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    struct Sink(Mutex<Vec<u8>>);

    impl Conn for Sink {
        fn send(&self, frame: Vec<u8>) -> bool {
            self.0.lock().unwrap().extend_from_slice(&frame);
            true
        }
        fn close(&self, _: CloseCode, _: &str) {}
    }

    impl Sink {
        /// Every message sent since the last call.
        fn take(&self) -> Vec<pb::ServerMessage> {
            let buf = std::mem::take(&mut *self.0.lock().unwrap());
            let mut b = buf.as_slice();
            let mut out = Vec::new();
            while !b.is_empty() {
                out.push(pb::ServerMessage::decode_length_delimited(&mut b).unwrap());
            }
            out
        }
    }

    fn fp(seed: u8) -> String {
        hex(&[seed; 32])
    }

    fn new_state(dir: &std::path::Path) -> State {
        let config = Config {
            admin_fingerprints: vec![fp(1), fp(2)],
            ..Config::default()
        };
        State::new(Options {
            config,
            store: Arc::new(Store::open_dir(dir).unwrap()),
            server_id: vec![7; 16],
            now: Arc::new(|| 1_700_000_000_000_000_000),
            log: Arc::new(|_| {}),
            router: Arc::new(crate::voice::Router::new()),
            video: Arc::new(crate::video::Relay::new()),
            monitor: None,
            wake: Arc::new(|_| {}),
        })
        .unwrap()
    }

    fn join(
        st: &mut State,
        seed: u8,
        name: &str,
        bridged: bool,
        transport: pb::SessionTransport,
    ) -> (u32, Arc<Sink>) {
        let sink = Arc::new(Sink::default());
        let j = Join {
            conn: sink.clone(),
            hello: pb::Hello::default(),
            auth: pb::Authenticate {
                username: name.into(),
                ..Default::default()
            },
            fingerprint: fp(seed),
            public_key: Vec::new(),
            e2ee_key: pb::E2eeKey::default(),
            addr: "192.0.2.1".parse().unwrap(),
            bridged,
            transport,
        };
        match st.join(j) {
            JoinResult::Joined(s) => {
                sink.take();
                (s, sink)
            }
            other => panic!("{other:?}"),
        }
    }

    fn result(msgs: &[pb::ServerMessage]) -> &pb::Result {
        match &msgs.last().unwrap().msg {
            Some(Out::Result(r)) => r,
            other => panic!("expected a Result, got {other:?}"),
        }
    }

    #[test]
    fn a_bridged_admin_may_not_change_settings_or_read_the_status() {
        let dir = tempfile::tempdir().unwrap();
        let mut st = new_state(dir.path());
        let (classic, sink) = join(&mut st, 1, "classic", true, pb::SessionTransport::Classic);
        let set = pb::ServerConfigSet {
            max_users: Some(5),
            ..Default::default()
        };
        st.request(classic, 3, Msg::ServerConfigSet(set));
        let r = result(&sink.take()).clone();
        assert_eq!(
            (r.code, r.permission, r.channel_id),
            (pb::Code::PermissionDenied as i32, acl::PERM_WRITE as u64, 0)
        );
        st.request(classic, 4, Msg::ServerStatusGet(pb::ServerStatusGet {}));
        let msgs = sink.take();
        assert_eq!(msgs.len(), 1);
        assert_eq!(result(&msgs).code, pb::Code::PermissionDenied as i32);
        assert_eq!(st.config().max_users, 100);
        assert!(st.opts.store.config_values().unwrap().is_empty());
    }

    #[test]
    fn the_status_counts_sessions_by_transport() {
        let dir = tempfile::tempdir().unwrap();
        let mut st = new_state(dir.path());
        let (admin, sink) = join(&mut st, 2, "admin", false, pb::SessionTransport::Relay);
        join(&mut st, 1, "classic", true, pb::SessionTransport::Classic);
        join(&mut st, 3, "quic", false, pb::SessionTransport::Quic);
        join(
            &mut st,
            4,
            "plain",
            false,
            pb::SessionTransport::Unspecified,
        );
        st.request(admin, 4, Msg::ServerStatusGet(pb::ServerStatusGet {}));
        let msgs = sink.take();
        let Some(Out::ServerStatus(s)) = &msgs.last().unwrap().msg else {
            panic!("{msgs:?}");
        };
        assert_eq!(s.now_ms, 1_700_000_000_000);
        let ov = s.overview.as_ref().unwrap();
        assert_eq!((ov.users, ov.max_users, ov.channels), (4, 100, 1), "{ov:?}");
        assert_eq!(
            (ov.sessions_quic, ov.sessions_relay, ov.sessions_classic),
            (1, 1, 1)
        );
    }

    /// A connection whose video streams go out at a set rate.
    struct PacedViewer(Sink, Arc<dyn crate::video::Out>);

    impl Conn for PacedViewer {
        fn send(&self, frame: Vec<u8>) -> bool {
            self.0.send(frame)
        }
        fn close(&self, code: CloseCode, msg: &str) {
            self.0.close(code, msg)
        }
        fn video(&self) -> Option<Arc<dyn crate::video::Out>> {
            Some(self.1.clone())
        }
    }

    /// The `estimate_bits` of `viewer` in `share`'s status entry, read as the
    /// admin's status window does.
    fn status_estimate(st: &mut State, admin: u32, sink: &Sink, share: u32, viewer: u32) -> u64 {
        sink.take();
        st.request(admin, 9, Msg::ServerStatusGet(pb::ServerStatusGet {}));
        let msgs = sink.take();
        let Some(Out::ServerStatus(s)) = &msgs.last().unwrap().msg else {
            panic!("{msgs:?}");
        };
        let sh = s.shares.iter().find(|x| x.share_id == share).unwrap();
        sh.viewers
            .iter()
            .find(|v| v.session == viewer)
            .unwrap()
            .estimate_bits
    }

    /// The status window's `estimate_bits` is the relay's measure of the
    /// viewer's link (Go: handle_status.go `videoStatus` from adapt.go): a
    /// viewer whose connection takes 2 Mbit/s, fed a backlog of the share it
    /// watches, shows about that rate there; 0 before any estimate.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_status_shows_a_viewers_bandwidth_estimate() {
        let dir = tempfile::tempdir().unwrap();
        let mut st = new_state(dir.path());
        let (admin, sink) = join(&mut st, 2, "admin", false, pb::SessionTransport::Quic);
        // A web client's join: it advertises screen sharing.
        let mut sharing = |seed: u8, name: &str, conn: Arc<dyn Conn>| match st.join(Join {
            conn,
            hello: pb::Hello {
                capabilities: vec!["screen-share-v2".into()],
                ..Default::default()
            },
            auth: pb::Authenticate {
                username: name.into(),
                ..Default::default()
            },
            fingerprint: fp(seed),
            public_key: Vec::new(),
            e2ee_key: pb::E2eeKey::default(),
            addr: "192.0.2.1".parse().unwrap(),
            bridged: false,
            transport: pb::SessionTransport::Quic,
        }) {
            JoinResult::Joined(s) => s,
            other => panic!("{other:?}"),
        };
        let alice_sink = Arc::new(Sink::default());
        let alice = sharing(3, "alice", alice_sink.clone());
        let bob = sharing(
            4,
            "bob",
            Arc::new(PacedViewer(
                Sink::default(),
                Arc::new(crate::video::paced::PacedOut(2_000_000.0)),
            )),
        );
        alice_sink.take();
        let start = pb::ScreenShareStart {
            codec: "vp09.00.10.08".into(),
            coded_width: 320,
            coded_height: 180,
            framerate: 15,
            ..Default::default()
        };
        st.request(alice, 1, Msg::ScreenShareStart(start));
        let msgs = alice_sink.take();
        let share = msgs
            .iter()
            .find_map(|m| match &m.msg {
                Some(Out::ScreenShareStarted(s)) => Some(s.share_id),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no ScreenShareStarted: {msgs:?}"));
        let watch = pb::ScreenShareWatch {
            session: alice,
            watch: true,
        };
        st.request(bob, 2, Msg::ScreenShareWatch(watch));
        assert_eq!(status_estimate(&mut st, admin, &sink, share, bob), 0);

        let video = st.opts.video.clone();
        video.relay_test_frame(share, 1, true, 5000);
        for _ in 0..30 {
            video.relay_test_frame(share, 1, false, 5000);
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let est = loop {
            let est = status_estimate(&mut st, admin, &sink, share, bob);
            if est > 0 {
                break est;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "no estimate in the status within 5 s"
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        };
        assert!(
            (1_500_000..=2_500_000).contains(&est),
            "estimate {est} bit/s in the status for a 2 Mbit/s link"
        );
    }

    /// What Administration > Overview shows of each session: its transport
    /// in `UserStats` (Go: `admin_overview_test.go`, `TestUserStatsTransport`).
    #[test]
    fn user_stats_carry_each_sessions_transport() {
        let dir = tempfile::tempdir().unwrap();
        let mut st = new_state(dir.path());
        let (admin, sink) = join(&mut st, 2, "admin", false, pb::SessionTransport::Quic);
        let cases = [
            (admin, pb::SessionTransport::Quic),
            (
                join(&mut st, 3, "relay", false, pb::SessionTransport::Relay).0,
                pb::SessionTransport::Relay,
            ),
            (
                join(&mut st, 1, "classic", true, pb::SessionTransport::Classic).0,
                pb::SessionTransport::Classic,
            ),
            (
                join(
                    &mut st,
                    4,
                    "plain",
                    false,
                    pb::SessionTransport::Unspecified,
                )
                .0,
                pb::SessionTransport::Unspecified,
            ),
        ];
        for (session, want) in cases {
            sink.take();
            let get = pb::UserStatsGet {
                session,
                stats_only: true,
            };
            st.request(admin, 5, Msg::UserStatsGet(get));
            let msgs = sink.take();
            let Some(Out::UserStats(us)) = &msgs.last().unwrap().msg else {
                panic!("{msgs:?}");
            };
            assert_eq!(us.transport, want as i32, "session {session}");
        }
    }
}
