//! Screen sharing and camera video (Go: `state/handle_screenshare.go` and
//! `handle_camera.go`; docs/protocol.md sections 9 and 12): the start,
//! update, stop and watch requests, the implicit ends (a move, an admin
//! mute, losing the permission, a disconnect, the relay's strike rule),
//! coalesced `KeyframeRequest`s, and the `video::Input` published to the
//! relay after each change.
//!
//! When the relay transcodes (`video::Relay::transcoding`), a share's
//! `layers` end with the transcoded layer (docs/protocol.md section 9,
//! "Transcoded layer"), and so do a camera's when its smallest layer is
//! larger than the cameras' transcoded size and `-camera-transcode` is on.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use super::*;
use crate::video::{self, Kind};

const MAX_LAYERS: usize = video::MAX_LAYERS;

/// The screen shares' transcoded layer: the smallest client layer fitted
/// into 640x360, at a nominal 250 kbit/s (the relay picks the running one;
/// Go `transcodeMaxW` ...).
const TRANSCODE_MAX_W: u32 = 640;
const TRANSCODE_MAX_H: u32 = 360;
const TRANSCODE_BITRATE: u32 = 250_000;
/// The cameras': fitted into 320x180 (180x320 upright), only when smaller
/// than the layer itself, at a nominal 150 kbit/s.
const CAMERA_TRANSCODE_LONG: u32 = 320;
const CAMERA_TRANSCODE_SHORT: u32 = 180;
const CAMERA_TRANSCODE_BITRATE: u32 = 150_000;

/// A transcoded layer of `src` fitted into `max_w` x `max_h` keeping its
/// aspect ratio (its own size when smaller), even dimensions, at least 16
/// (Go `fitLayer`).
fn fit_layer(
    src: &pb::ScreenShareLayer,
    max_w: u32,
    max_h: u32,
    bitrate: u32,
) -> pb::ScreenShareLayer {
    let (mut w, mut h) = (src.width, src.height);
    if w > max_w || h > max_h {
        let scale = (f64::from(max_w) / f64::from(w)).min(f64::from(max_h) / f64::from(h));
        (w, h) = ((f64::from(w) * scale) as u32, (f64::from(h) * scale) as u32);
    }
    let even = |v: u32| (v & !1).max(16);
    pb::ScreenShareLayer {
        width: even(w),
        height: even(h),
        bitrate,
        transcoded: true,
    }
}

/// The screen shares' transcoded layer of a smallest client layer `src`
/// (Go `transcodedLayer`).
fn transcoded_layer(src: &pb::ScreenShareLayer) -> pb::ScreenShareLayer {
    fit_layer(src, TRANSCODE_MAX_W, TRANSCODE_MAX_H, TRANSCODE_BITRATE)
}

/// The cameras' transcoded layer of a smallest client layer `src`, or
/// `None` when it would not be smaller (Go `cameraTranscodedLayer`).
fn camera_transcoded_layer(src: &pb::ScreenShareLayer) -> Option<pb::ScreenShareLayer> {
    let (mut max_w, mut max_h) = (CAMERA_TRANSCODE_LONG, CAMERA_TRANSCODE_SHORT);
    if src.height > src.width {
        (max_w, max_h) = (max_h, max_w);
    }
    let l = fit_layer(src, max_w, max_h, CAMERA_TRANSCODE_BITRATE);
    (l.width < src.width && l.height < src.height).then_some(l)
}

/// The layers and temporal layers of a start request whose coded size is
/// `w` x `h` (docs/protocol.md: empty or 1..2 layers, the first the coded
/// size, every later one even, at least 16 and strictly smaller in both
/// dimensions than the one before, bitrates above 0 summing to at most
/// `max_bitrate`, none transcoded; temporal layers 0..3).
fn check_layers(
    layers: &[pb::ScreenShareLayer],
    temporal: u32,
    w: u32,
    h: u32,
    max_bitrate: u32,
) -> Res {
    let bad = |m: String| Err(status(pb::Code::InvalidArgument, m));
    if temporal > video::MAX_TEMPORAL_LAYERS {
        return bad(format!(
            "temporal_layers must be 0 to {}",
            video::MAX_TEMPORAL_LAYERS
        ));
    }
    if layers.len() > MAX_LAYERS {
        return bad(format!("at most {MAX_LAYERS} layers"));
    }
    let mut sum: u64 = 0;
    for (i, l) in layers.iter().enumerate() {
        if l.transcoded {
            return bad(format!("layer {i}: transcoded layers are the server's"));
        }
        if l.bitrate == 0 {
            return bad(format!("layer {i}: bitrate must be above 0"));
        }
        if i == 0 && (l.width != w || l.height != h) {
            return bad(format!("layers[0] must be the coded size {w}x{h}"));
        }
        if i > 0 && (l.width < 16 || l.height < 16 || l.width % 2 != 0 || l.height % 2 != 0) {
            return bad(format!("layer {i}: size must be even, at least 16x16"));
        }
        if i > 0 && (l.width >= layers[i - 1].width || l.height >= layers[i - 1].height) {
            return bad(format!(
                "layer {i} must be smaller than layer {} in both width and height",
                i - 1
            ));
        }
        sum += u64::from(l.bitrate);
    }
    if sum > u64::from(max_bitrate) {
        return bad(format!(
            "layer bitrates sum to {sum}, over max_bitrate {max_bitrate}"
        ));
    }
    Ok(())
}

fn new_live(
    kind: Kind,
    id: u32,
    codec: &str,
    (width, height, framerate): (u32, u32, u32),
    (has_audio, audio_channels): (bool, u32),
    layers: Vec<pb::ScreenShareLayer>,
    temporal: u32,
) -> Live {
    Live {
        id,
        kind,
        codec: codec.to_string(),
        width,
        height,
        framerate,
        has_audio,
        audio_channels,
        client_layers: layers.len(),
        layers,
        temporal: temporal.max(1),
        viewers: BTreeMap::new(),
        last_keyframe: [None; 2],
        pending: [false; 2],
        started: 0,
        keyframe_asks: 0,
    }
}

fn client_layers(
    layers: &[pb::ScreenShareLayer],
    w: u32,
    h: u32,
    max_bitrate: u32,
) -> Vec<pb::ScreenShareLayer> {
    let mut out: Vec<pb::ScreenShareLayer> = layers
        .iter()
        .map(|l| pb::ScreenShareLayer {
            width: l.width,
            height: l.height,
            bitrate: l.bitrate,
            transcoded: false,
        })
        .collect();
    if out.is_empty() {
        out.push(pb::ScreenShareLayer {
            width: w,
            height: h,
            bitrate: max_bitrate,
            transcoded: false,
        });
    }
    out
}

impl State {
    /// Whether cameras get a transcoded layer: the relay transcodes and
    /// `-camera-transcode` is on (Go `cameraTranscode`).
    pub(in crate::state) fn camera_transcode(&self) -> bool {
        self.cfg.camera && self.opts.video.transcoding() && self.cfg.camera_transcode
    }

    fn share_gate(&self, session: u32) -> Res {
        if !self.cfg.screen_share {
            return Err(status(
                pb::Code::Unimplemented,
                "screen sharing is disabled on this server",
            ));
        }
        if !self.clients[&session].screen_share_v2 {
            return Err(status(
                pb::Code::InvalidArgument,
                "the client did not advertise the screen-share-v2 capability",
            ));
        }
        Ok(())
    }

    fn camera_gate(&self, session: u32) -> Res {
        if !self.cfg.camera {
            return Err(status(
                pb::Code::Unimplemented,
                "camera video is disabled on this server",
            ));
        }
        if !self.clients[&session].camera_v1 {
            return Err(status(
                pb::Code::InvalidArgument,
                "the client did not advertise the camera-v1 capability",
            ));
        }
        Ok(())
    }

    /// An unused, non-zero share id for a screen share or a camera. Ids are
    /// not reused until the counter wraps, so a stale stream never meets a
    /// new share with its id.
    fn alloc_share(&mut self) -> u32 {
        loop {
            let id = self.next_share;
            self.next_share = self.next_share.wrapping_add(1);
            if id != 0 && !self.shares.contains_key(&id) && !self.cameras.contains_key(&id) {
                return id;
            }
        }
    }

    fn lives_in(&self, ch: ChannelId, except: u32, kind: Kind) -> usize {
        let map = match kind {
            Kind::Screen => &self.shares,
            Kind::Camera => &self.cameras,
        };
        map.values()
            .filter(|s| **s != except && self.clients.get(*s).is_some_and(|c| c.channel == ch))
            .count()
    }

    fn reply_started(&mut self, call: &mut Call, msg: Out) {
        if call.req != 0 {
            self.send_msg(call.session, call.req, msg);
        }
        call.replied = true;
    }

    // --- screen share ----------------------------------------------------

    pub(super) fn screen_share_start(&mut self, call: &mut Call, m: pb::ScreenShareStart) -> Res {
        let session = call.session;
        self.share_gate(session)?;
        let ch = self.clients[&session].channel;
        self.need(session, ch, acl::PERM_SCREEN_SHARE)?;
        let cfg = &self.cfg;
        if !crate::vp9::codec_allowed(&m.codec) {
            return Err(status(
                pb::Code::InvalidArgument,
                format!(
                    "codec {:?} is not VP9 profile 0 8-bit (vp09.00.LL.08)",
                    m.codec
                ),
            ));
        }
        if m.coded_width < 16
            || m.coded_width > cfg.max_video_width
            || !m.coded_width.is_multiple_of(2)
            || m.coded_height < 16
            || m.coded_height > cfg.max_video_height
            || !m.coded_height.is_multiple_of(2)
        {
            return Err(status(
                pb::Code::InvalidArgument,
                format!(
                    "coded size must be even, 16x16 to {}x{}",
                    cfg.max_video_width, cfg.max_video_height
                ),
            ));
        }
        if m.framerate < 1 || m.framerate > cfg.max_video_fps {
            return Err(status(
                pb::Code::InvalidArgument,
                format!("framerate must be 1 to {}", cfg.max_video_fps),
            ));
        }
        if m.audio_channels > 2 {
            return Err(status(
                pb::Code::InvalidArgument,
                "audio_channels must be 0, 1 or 2",
            ));
        }
        if m.has_audio && m.audio_channels == 0 {
            return Err(status(
                pb::Code::InvalidArgument,
                "has_audio needs audio_channels 1 or 2",
            ));
        }
        check_layers(
            &m.layers,
            m.temporal_layers,
            m.coded_width,
            m.coded_height,
            cfg.max_video_bandwidth,
        )?;
        if self.lives_in(ch, session, Kind::Screen) >= cfg.max_screen_shares_per_channel as usize {
            return Err(Status {
                channel: ch as u32,
                ..status(pb::Code::Conflict, "too many screen shares in this channel")
            });
        }
        let id = self.alloc_share();
        let layers = client_layers(
            &m.layers,
            m.coded_width,
            m.coded_height,
            self.cfg.max_video_bandwidth,
        );
        let mut live = new_live(
            Kind::Screen,
            id,
            &m.codec,
            (m.coded_width, m.coded_height, m.framerate),
            (m.has_audio, m.audio_channels),
            layers,
            m.temporal_layers,
        );
        if self.opts.video.transcoding() {
            let tl = transcoded_layer(&live.layers[live.client_layers - 1]);
            live.layers.push(tl);
        }
        live.started = self.now();
        let c = self.clients.get_mut(&session).unwrap();
        if let Some(old) = c.share.take() {
            self.shares.remove(&old.id);
            live.viewers = old.viewers;
        }
        let info = live.share_info();
        c.share = Some(live);
        self.shares.insert(id, session);
        // Published now, not after the drain: the sender opens its first GOP
        // stream as soon as it reads the reply, and a relay that does not
        // know the share yet resets that stream.
        self.video_dirty = false;
        self.publish_video();
        self.reply_started(
            call,
            Out::ScreenShareStarted(pb::ScreenShareStarted { share_id: id }),
        );
        self.broadcast_user(
            session,
            pb::UserState {
                session,
                screen_share: Some(info),
                actor: session,
                ..Default::default()
            },
        );
        Ok(())
    }

    pub(super) fn screen_share_update(&mut self, call: &Call, m: pb::ScreenShareUpdate) -> Res {
        let session = call.session;
        self.share_gate(session)?;
        let Some(s) = self.clients[&session].share.as_ref() else {
            return Err(status(
                pb::Code::NotFound,
                "you are not sharing your screen",
            ));
        };
        if m.has_audio && s.audio_channels == 0 {
            return Err(status(
                pb::Code::InvalidArgument,
                "the share was started without audio",
            ));
        }
        if s.has_audio == m.has_audio {
            return Ok(());
        }
        let s = self
            .clients
            .get_mut(&session)
            .unwrap()
            .share
            .as_mut()
            .unwrap();
        s.has_audio = m.has_audio;
        let info = s.share_info();
        self.video_dirty = true;
        self.broadcast_user(
            session,
            pb::UserState {
                session,
                screen_share: Some(info),
                actor: session,
                ..Default::default()
            },
        );
        Ok(())
    }

    pub(super) fn screen_share_stop(&mut self, call: &Call) -> Res {
        self.share_gate(call.session)?;
        self.end_share(call.session, None, call.session);
        Ok(())
    }

    pub(super) fn screen_share_watch(&mut self, call: &Call, m: pb::ScreenShareWatch) -> Res {
        let session = call.session;
        self.share_gate(session)?;
        if m.session == session || m.session == 0 {
            return Err(status(
                pb::Code::InvalidArgument,
                "you cannot watch your own screen share",
            ));
        }
        if !m.watch {
            if let Some(s) = self
                .clients
                .get_mut(&m.session)
                .and_then(|t| t.share.as_mut())
                && s.viewers.remove(&session).is_some()
            {
                self.video_dirty = true;
            }
            return Ok(());
        }
        let Some(t) = self.clients.get(&m.session) else {
            return Err(not_found_session(m.session));
        };
        if t.share.is_none() {
            return Err(Status {
                session: m.session,
                ..status(pb::Code::NotFound, "that user is not sharing their screen")
            });
        }
        if t.channel != self.clients[&session].channel {
            return Err(Status {
                session: m.session,
                ..status(
                    pb::Code::InvalidArgument,
                    "you must be in the sharer's channel",
                )
            });
        }
        let s = self
            .clients
            .get_mut(&m.session)
            .unwrap()
            .share
            .as_mut()
            .unwrap();
        if s.viewers.insert(session, video::Cap::default()).is_none() {
            // Go's relay asks for the new viewer's first keyframe.
            s.keyframe_asks += 1;
            self.video_dirty = true;
        }
        // A viewer's first stream is of the smallest client layer.
        let last = s.client_layers - 1;
        self.request_keyframe(m.session, Kind::Screen, last);
        Ok(())
    }

    /// Ends `session`'s share, if any. With `us` the end rides that delta
    /// (`screen_share` with share_id 0); otherwise it is broadcast on its own
    /// with `actor` as the responsible session.
    pub(super) fn end_share(&mut self, session: u32, us: Option<&mut pb::UserState>, actor: u32) {
        let Some(c) = self.clients.get_mut(&session) else {
            return;
        };
        let Some(s) = c.share.take() else { return };
        self.shares.remove(&s.id);
        self.video_dirty = true;
        match us {
            Some(us) => us.screen_share = Some(pb::ScreenShareInfo::default()),
            None => self.broadcast_user(
                session,
                pb::UserState {
                    session,
                    screen_share: Some(pb::ScreenShareInfo::default()),
                    actor,
                    ..Default::default()
                },
            ),
        }
    }

    // --- camera ----------------------------------------------------------

    pub(super) fn camera_start(&mut self, call: &mut Call, m: pb::CameraStart) -> Res {
        let session = call.session;
        self.camera_gate(session)?;
        let ch = self.clients[&session].channel;
        self.need(session, ch, acl::PERM_CAMERA)?;
        let cfg = &self.cfg;
        let long = m.coded_width.max(m.coded_height);
        let short = m.coded_width.min(m.coded_height);
        if !crate::vp9::codec_allowed(&m.codec) {
            return Err(status(
                pb::Code::InvalidArgument,
                format!(
                    "codec {:?} is not VP9 profile 0 8-bit (vp09.00.LL.08)",
                    m.codec
                ),
            ));
        }
        if short < 16
            || long > cfg.max_camera_width
            || short > cfg.max_camera_height
            || !m.coded_width.is_multiple_of(2)
            || !m.coded_height.is_multiple_of(2)
        {
            return Err(status(
                pb::Code::InvalidArgument,
                format!(
                    "coded size must be even, at least 16x16, within {}x{} in either orientation",
                    cfg.max_camera_width, cfg.max_camera_height
                ),
            ));
        }
        if m.framerate < 1 || m.framerate > cfg.max_camera_fps {
            return Err(status(
                pb::Code::InvalidArgument,
                format!("framerate must be 1 to {}", cfg.max_camera_fps),
            ));
        }
        check_layers(
            &m.layers,
            m.temporal_layers,
            m.coded_width,
            m.coded_height,
            cfg.max_camera_bandwidth,
        )?;
        if self.lives_in(ch, session, Kind::Camera) >= cfg.max_cameras_per_channel as usize {
            return Err(Status {
                channel: ch as u32,
                ..status(pb::Code::Conflict, "too many cameras in this channel")
            });
        }
        let id = self.alloc_share();
        let layers = client_layers(
            &m.layers,
            m.coded_width,
            m.coded_height,
            self.cfg.max_camera_bandwidth,
        );
        let mut live = new_live(
            Kind::Camera,
            id,
            &m.codec,
            (m.coded_width, m.coded_height, m.framerate),
            (false, 0),
            layers,
            m.temporal_layers,
        );
        if self.camera_transcode()
            && let Some(tl) = camera_transcoded_layer(&live.layers[live.client_layers - 1])
        {
            live.layers.push(tl);
        }
        live.started = self.now();
        let c = self.clients.get_mut(&session).unwrap();
        if let Some(old) = c.camera.take() {
            self.cameras.remove(&old.id);
            live.viewers = old.viewers;
        }
        let info = live.camera_info();
        c.camera = Some(live);
        self.cameras.insert(id, session);
        self.video_dirty = false;
        self.publish_video();
        self.reply_started(call, Out::CameraStarted(pb::CameraStarted { share_id: id }));
        self.broadcast_user(
            session,
            pb::UserState {
                session,
                camera: Some(info),
                actor: session,
                ..Default::default()
            },
        );
        Ok(())
    }

    pub(super) fn camera_stop(&mut self, call: &Call) -> Res {
        self.camera_gate(call.session)?;
        self.end_camera(call.session, None, call.session);
        Ok(())
    }

    pub(super) fn camera_watch(&mut self, call: &Call, m: pb::CameraWatch) -> Res {
        let session = call.session;
        self.camera_gate(session)?;
        let subs = m.subscriptions;
        let limit = crate::config::MAX_CAMERAS_PER_CHANNEL_LIMIT as usize;
        if subs.is_empty() || subs.len() > limit {
            return Err(status(
                pb::Code::InvalidArgument,
                format!("subscriptions must have 1 to {limit} entries"),
            ));
        }
        let mut seen = BTreeSet::new();
        for sub in &subs {
            if sub.session == session || sub.session == 0 {
                return Err(Status {
                    session: sub.session,
                    ..status(
                        pb::Code::InvalidArgument,
                        "you cannot watch your own camera",
                    )
                });
            }
            if !seen.insert(sub.session) {
                return Err(Status {
                    session: sub.session,
                    ..status(pb::Code::InvalidArgument, "a session is listed twice")
                });
            }
            if !sub.watch {
                continue;
            }
            let Some(t) = self.clients.get(&sub.session) else {
                return Err(not_found_session(sub.session));
            };
            if t.camera.is_none() {
                return Err(Status {
                    session: sub.session,
                    ..status(pb::Code::NotFound, "that user has no camera on")
                });
            }
            if t.channel != self.clients[&session].channel {
                return Err(Status {
                    session: sub.session,
                    ..status(
                        pb::Code::InvalidArgument,
                        "you must be in the camera's channel",
                    )
                });
            }
        }
        for sub in subs {
            let Some(s) = self
                .clients
                .get_mut(&sub.session)
                .and_then(|t| t.camera.as_mut())
            else {
                continue; // only unwatch entries get here without a camera
            };
            if !sub.watch {
                if s.viewers.remove(&session).is_some() {
                    self.video_dirty = true;
                }
                continue;
            }
            let cap = sub
                .cap
                .as_ref()
                .map_or_else(video::Cap::default, |c| video::Cap {
                    max_short_side: c.max_short_side,
                    max_fps: c.max_fps,
                    max_bitrate: c.max_bitrate,
                });
            match s.viewers.insert(session, cap) {
                None => {
                    s.keyframe_asks += 1;
                    self.video_dirty = true;
                    let last = s.client_layers - 1;
                    self.request_keyframe(sub.session, Kind::Camera, last);
                }
                // A new cap for a viewer already subscribed applies at once.
                Some(old) if old != cap => self.video_dirty = true,
                Some(_) => {}
            }
        }
        Ok(())
    }

    pub(super) fn end_camera(&mut self, session: u32, us: Option<&mut pb::UserState>, actor: u32) {
        let Some(c) = self.clients.get_mut(&session) else {
            return;
        };
        let Some(s) = c.camera.take() else { return };
        self.cameras.remove(&s.id);
        self.video_dirty = true;
        match us {
            Some(us) => us.camera = Some(pb::CameraInfo::default()),
            None => self.broadcast_user(
                session,
                pb::UserState {
                    session,
                    camera: Some(pb::CameraInfo::default()),
                    actor,
                    ..Default::default()
                },
            ),
        }
    }

    // --- implicit ends -----------------------------------------------------

    /// Removes `session` from every share's and camera's viewers.
    pub(in crate::state) fn unwatch_all(&mut self, session: u32) {
        for c in self.clients.values_mut() {
            for s in [c.share.as_mut(), c.camera.as_mut()].into_iter().flatten() {
                if s.viewers.remove(&session).is_some() {
                    self.video_dirty = true;
                }
            }
        }
    }

    /// The channel move hook: `session`'s share and camera end (in `us`), and
    /// it stops watching the shares and cameras of the channel it left.
    pub(super) fn leave_shares(&mut self, session: u32, us: &mut pb::UserState) {
        self.end_share(session, Some(us), 0);
        self.end_camera(session, Some(us), 0);
        let here = self.clients[&session].channel;
        let others: Vec<u32> = self
            .clients
            .values()
            .filter(|c| c.channel != here)
            .map(|c| c.session)
            .collect();
        for o in others {
            let c = self.clients.get_mut(&o).unwrap();
            for s in [c.share.as_mut(), c.camera.as_mut()].into_iter().flatten() {
                if s.viewers.remove(&session).is_some() {
                    self.video_dirty = true;
                }
            }
        }
    }

    /// Ends the shares whose sharer lost ScreenShare in its channel, and the
    /// cameras whose user lost Camera.
    pub(super) fn check_share_perms(&mut self, only: Option<u32>) {
        let sessions: Vec<u32> = match only {
            Some(s) => vec![s],
            None => self.clients.keys().copied().collect(),
        };
        for s in sessions {
            let Some(c) = self.clients.get(&s) else {
                continue;
            };
            let (ch, has_share, has_camera) = (c.channel, c.share.is_some(), c.camera.is_some());
            if has_share && !self.has(s, ch, acl::PERM_SCREEN_SHARE) {
                self.end_share(s, None, 0);
            }
            if has_camera && !self.has(s, ch, acl::PERM_CAMERA) {
                self.end_camera(s, None, 0);
            }
        }
    }

    // --- keyframe requests -------------------------------------------------

    /// Sends the sharer a `KeyframeRequest` for a layer of its share or
    /// camera now, or once a second has passed since the last one.
    pub(super) fn request_keyframe(&mut self, sharer: u32, kind: Kind, layer: usize) {
        let now = self.now();
        let Some(c) = self.clients.get_mut(&sharer) else {
            return;
        };
        let live = match kind {
            Kind::Screen => c.share.as_mut(),
            Kind::Camera => c.camera.as_mut(),
        };
        let Some(s) = live else { return };
        if layer >= s.client_layers || layer >= MAX_LAYERS || s.pending[layer] {
            return;
        }
        let deferred = s.last_keyframe[layer]
            .filter(|last| now - last < KEYFRAME_INTERVAL)
            .map(|last| KEYFRAME_INTERVAL - (now - last));
        if let Some(wait) = deferred {
            s.pending[layer] = true;
            self.arm_wake(wait);
            return;
        }
        s.last_keyframe[layer] = Some(now);
        let id = s.id;
        self.send_msg(
            sharer,
            0,
            Out::KeyframeRequest(pb::KeyframeRequest {
                share_id: id,
                layer: layer as u32,
            }),
        );
    }

    fn arm_wake(&mut self, ns: i64) {
        if !self.kf_armed {
            self.kf_armed = true;
            (self.opts.wake)(Duration::from_nanos(ns.max(1) as u64));
        }
    }

    /// Sends the `KeyframeRequest`s that are due.
    pub(in crate::state) fn flush_keyframes(&mut self) {
        let now = self.now();
        let mut due = Vec::new();
        let mut wait: Option<i64> = None;
        for c in self.clients.values_mut() {
            for (kind, live) in [
                (Kind::Screen, c.share.as_mut()),
                (Kind::Camera, c.camera.as_mut()),
            ] {
                let Some(s) = live else { continue };
                for l in 0..s.client_layers.min(MAX_LAYERS) {
                    if !s.pending[l] {
                        continue;
                    }
                    let left = KEYFRAME_INTERVAL - (now - s.last_keyframe[l].unwrap_or(0));
                    if left > 0 {
                        wait = Some(wait.map_or(left, |w| w.min(left)));
                        continue;
                    }
                    s.pending[l] = false;
                    due.push((c.session, kind, l));
                }
            }
        }
        for (session, kind, l) in due {
            self.request_keyframe(session, kind, l);
        }
        if let Some(w) = wait {
            self.arm_wake(w);
        }
    }

    /// Whether `session` may send video of `kind`: it has the capability and
    /// the server relays that kind.
    pub fn video_enabled(&self, session: u32, kind: Kind) -> bool {
        self.clients.get(&session).is_some_and(|c| match kind {
            Kind::Screen => c.screen_share_v2 && self.cfg.screen_share,
            Kind::Camera => c.camera_v1 && self.cfg.camera,
        })
    }

    /// The live screen share or camera with this id.
    fn live_mut(&mut self, share: u32) -> Option<&mut Live> {
        if let Some(s) = self.shares.get(&share) {
            let c = self.clients.get_mut(s)?;
            c.share.as_mut().filter(|l| l.id == share)
        } else {
            let s = self.cameras.get(&share)?;
            let c = self.clients.get_mut(s)?;
            c.camera.as_mut().filter(|l| l.id == share)
        }
    }

    /// The wake armed by `request_keyframe` ran.
    pub fn keyframe_tick(&mut self) {
        self.kf_armed = false;
        self.after_drain();
    }

    /// The relay asks for a keyframe of a client layer of a share (a viewer
    /// fell behind or lost a stream).
    pub fn video_keyframe(&mut self, share: u32, layer: usize) {
        // Counted for the status window before coalescing (Go:
        // `countKeyframe`).
        if let Some(live) = self.live_mut(share) {
            live.keyframe_asks += 1;
        }
        if let Some(&s) = self.shares.get(&share) {
            self.request_keyframe(s, Kind::Screen, layer);
        } else if let Some(&s) = self.cameras.get(&share) {
            self.request_keyframe(s, Kind::Camera, layer);
        }
        self.after_drain();
    }

    /// The relay saw too many invalid GOPs of a share: it ends, and its user
    /// is told with an unsolicited `Result`.
    pub fn video_struck_out(&mut self, share: u32) {
        let (session, what) = if let Some(&s) = self.shares.get(&share) {
            self.end_share(s, None, 0);
            (s, "screen share")
        } else if let Some(&s) = self.cameras.get(&share) {
            self.end_camera(s, None, 0);
            (s, "camera")
        } else {
            return;
        };
        self.log(&format!(
            "{what} ended: invalid video session={session} share={share}"
        ));
        self.send_msg(
            session,
            0,
            Out::Result(pb::Result {
                code: pb::Code::InvalidArgument as i32,
                session,
                message: format!("{what} ended: too many invalid video frames"),
                ..Default::default()
            }),
        );
        self.after_drain();
    }

    // --- publishing --------------------------------------------------------

    /// Hands the relay the live shares and cameras.
    pub(in crate::state) fn publish_video(&mut self) {
        let cfg = &self.cfg;
        let mut shares = Vec::with_capacity(self.shares.len() + self.cameras.len());
        let mut add = |sender: u32, s: &Live| {
            let viewers = s
                .viewers
                .iter()
                .filter_map(|(v, cap)| self.clients.get(v).map(|c| (c, *cap)))
                .map(|(c, cap)| video::ViewerIn {
                    session: c.session,
                    audio: c.conn.voice(),
                    out: c.conn.video(),
                    cap,
                })
                .collect();
            shares.push(video::ShareIn {
                id: s.id,
                sender,
                kind: s.kind,
                framerate: s.framerate,
                has_audio: s.has_audio,
                layers: s
                    .layers
                    .iter()
                    .enumerate()
                    .map(|(i, l)| video::LayerIn {
                        width: l.width,
                        height: l.height,
                        temporal: if l.transcoded { 1 } else { s.temporal },
                        bitrate: l.bitrate,
                        transcoded: l.transcoded && i == s.client_layers,
                    })
                    .collect(),
                viewers,
            });
        };
        for (id, session) in self.shares.iter().chain(self.cameras.iter()) {
            let Some(c) = self.clients.get(session) else {
                continue;
            };
            let live = match c.share.as_ref().filter(|s| s.id == *id) {
                Some(s) => Some(s),
                None => c.camera.as_ref().filter(|s| s.id == *id),
            };
            if let Some(s) = live {
                add(*session, s);
            }
        }
        let input = video::Input {
            screen_bitrate: cfg.max_video_bandwidth,
            screen_frame_bytes: cfg.max_video_frame_bytes,
            camera_bitrate: cfg.max_camera_bandwidth,
            camera_frame_bytes: cfg.max_camera_frame_bytes,
            audio_bitrate: cfg.max_share_audio_bandwidth,
            shares,
        };
        self.opts.video.publish(input);
    }
}
