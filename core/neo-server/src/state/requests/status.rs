//! The admin status window (Go: `state/handle_status.go`): `ServerStatusGet`
//! answers who and what is connected, the live screen shares and cameras
//! with their layers and viewers.
//!
//! Not ported: Go's `monitor` package (load, traffic per session, relay
//! counters, problems, the log tail, version and uptime), so the reply is
//! what Go sends without a monitor: `now_ms`, the overview (sessions by
//! transport counted here), the shares and the cameras. The relay keeps no
//! bandwidth estimate, so `estimate_bits` is 0.

use super::*;

/// A whole number of seconds from `from` to `to` (ns), clamped to `u32`.
fn secs_between(from: i64, to: i64) -> u32 {
    ((to - from).max(0) / 1_000_000_000).min(i64::from(u32::MAX)) as u32
}

impl State {
    /// `ServerStatusGet`: admins only (Write in root, never a bridged
    /// session).
    pub(super) fn server_status_get(&mut self, call: &mut Call) -> Res {
        if self.clients[&call.session].bridged {
            return Err(denied(acl::PERM_WRITE, store::ROOT_CHANNEL));
        }
        self.need(call.session, store::ROOT_CHANNEL, acl::PERM_WRITE)?;
        let now = self.now();
        let mut ov = pb::ServerStatusOverview {
            users: self.clients.len() as u32,
            max_users: self.cfg.max_users,
            channels: self.chans.0.len() as u32,
            ..Default::default()
        };
        for c in self.clients.values() {
            match c.transport {
                pb::SessionTransport::Quic => ov.sessions_quic += 1,
                pb::SessionTransport::Relay => ov.sessions_relay += 1,
                pb::SessionTransport::Classic => ov.sessions_classic += 1,
                pb::SessionTransport::Unspecified => {}
            }
        }
        let (shares, n, viewers) = self.video_status(&self.shares, now);
        (ov.shares, ov.share_viewers) = (n, viewers);
        let (cameras, n, viewers) = self.video_status(&self.cameras, now);
        (ov.cameras, ov.camera_viewers) = (n, viewers);
        let out = pb::ServerStatus {
            now_ms: now.div_euclid(1_000_000),
            overview: Some(ov),
            // -uplink-bandwidth, which the status window compares the
            // traffic with (Go: monitor fill.go); 0 when not configured.
            network: Some(pb::ServerStatusNetwork {
                uplink_bits: self.cfg.uplink_bandwidth,
                ..Default::default()
            }),
            shares,
            cameras,
            ..Default::default()
        };
        call.replied = true;
        self.send_msg(call.session, call.req, Out::ServerStatus(out));
        Ok(())
    }

    /// Describes the live shares (or cameras) of `m` (share id -> sharer)
    /// for the status window, by id; with their number and their viewers'
    /// (Go: `videoStatus`).
    fn video_status(
        &self,
        m: &BTreeMap<u32, u32>,
        now: i64,
    ) -> (Vec<pb::ServerStatusShare>, u32, u32) {
        let mut list = Vec::with_capacity(m.len());
        let mut viewer_count = 0;
        for (&id, session) in m {
            let Some(c) = self.clients.get(session) else {
                continue;
            };
            let live = match c.share.as_ref().filter(|s| s.id == id) {
                Some(s) => s,
                None => match c.camera.as_ref().filter(|s| s.id == id) {
                    Some(s) => s,
                    None => continue,
                },
            };
            let mut ps = pb::ServerStatusShare {
                share_id: id,
                sharer: c.session,
                sharer_name: c.name.clone(),
                channel_id: c.channel as u32,
                width: live.width,
                height: live.height,
                framerate: live.framerate,
                has_audio: live.has_audio,
                temporal_layers: live.temporal,
                keyframe_requests: live.keyframe_asks,
                age_secs: secs_between(live.started, now),
                layers: live
                    .layers
                    .iter()
                    .enumerate()
                    .map(|(i, l)| pb::ServerStatusShareLayer {
                        index: i as u32,
                        width: l.width,
                        height: l.height,
                        bitrate: l.bitrate,
                        transcoded: l.transcoded,
                        viewers: 0,
                    })
                    .collect(),
                viewers: Vec::new(),
            };
            for &v in live.viewers.keys() {
                let mut pv = pb::ServerStatusViewer {
                    session: v,
                    name: self
                        .clients
                        .get(&v)
                        .map(|vc| vc.name.clone())
                        .unwrap_or_default(),
                    layer: -1,
                    target: -1,
                    ..Default::default()
                };
                if let Some(vs) = self.opts.video.viewer_state(id, v) {
                    (pv.layer, pv.target, pv.max_temporal) = (vs.layer, vs.target, vs.max_temporal);
                    if let Some(l) = usize::try_from(vs.layer)
                        .ok()
                        .and_then(|i| ps.layers.get_mut(i))
                    {
                        l.viewers += 1;
                    }
                }
                ps.viewers.push(pv);
            }
            viewer_count += ps.viewers.len() as u32;
            list.push(ps);
        }
        let n = list.len() as u32;
        (list, n, viewer_count)
    }
}
