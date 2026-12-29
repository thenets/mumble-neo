//! Blob streams (Go: `session/blob_server.go`, `blobs.go`, `blob_limits.go`
//! and `blob_gc.go`; docs/protocol.md, "Blobs").
//!
//! A fetch (0x01) reads one `BlobGet` and answers a `BlobHeader`, then the
//! content when it is there. An upload (0x02) reads one `BlobPut`, checks it
//! (purpose, hash length, size limit, media type), asks the state whether
//! the session may upload for that purpose and target before any body byte
//! is read, applies the session's byte quota and the server-wide in-flight
//! limit, reads exactly `size` bytes and the FIN under a throughput floor,
//! verifies the hash and the content type, stores it within the store and
//! pending limits, and lets the state apply it. The answer is one `Result`.
//!
//! [`Manager::prune_blobs`] and [`Manager::spawn_blob_gc`] are the garbage
//! collection: expired pending uploads every minute, registered accounts
//! unused for `-account-retention` and then unreferenced blobs unused for
//! `-blob-gc-age` every interval.

use std::collections::HashMap;
use std::sync::atomic::AtomicU64;

use sha2::{Digest, Sha256};

use super::*;
use crate::store::{self, BlobUploadLimits, Hash, StoreError};

/// Bounds the wait for `BlobGet` / `BlobPut`.
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
/// Plus size / [`MIN_RATE`] seconds, bounds a body transfer.
const BASE_TIMEOUT: Duration = Duration::from_secs(30);
const MIN_RATE: u64 = 16 << 10;
/// Bounds the wait for the uploader's FIN after the body.
const FIN_TIMEOUT: Duration = Duration::from_secs(5);

/// Upload throughput floor: after the grace period, every check interval
/// must bring at least `min_rate` bytes/s, or the upload is aborted.
const UPLOAD_GRACE: Duration = Duration::from_secs(10);
const UPLOAD_CHECK_EVERY: Duration = Duration::from_secs(5);
const UPLOAD_MIN_RATE: u64 = 8 << 10;

/// Pending (unpublished) uploads expire after this long.
const PENDING_BLOB_AGE: Duration = Duration::from_secs(5 * 60);
const PENDING_BLOB_BYTES: u64 = 64 << 20;
const PENDING_BLOB_COUNT: i64 = 4096;

/// Allowed media types per purpose.
const AVATAR_MIMES: &[&str] = &["image/png", "image/jpeg", "image/webp"];
const ATTACHMENT_MIMES: &[&str] = &["image/png", "image/jpeg", "image/webp", "image/gif"];
const TEXT_MIMES: &[&str] = &["text/markdown", "text/plain"];

/// The throughput floor in effect (tests shorten it; Go: `uploadPacing`).
#[derive(Clone, Copy, Debug)]
pub struct UploadPacing {
    pub grace: Duration,
    pub every: Duration,
    /// Bytes per second.
    pub min_rate: u64,
}

impl Default for UploadPacing {
    fn default() -> Self {
        UploadPacing {
            grace: UPLOAD_GRACE,
            every: UPLOAD_CHECK_EVERY,
            min_rate: UPLOAD_MIN_RATE,
        }
    }
}

fn transfer_timeout(size: u64) -> Duration {
    BASE_TIMEOUT + Duration::from_secs(size / MIN_RATE)
}

/// One session's blob upload byte bucket (`-blob-upload-bytes-per-minute`).
/// Its burst is at least the largest blob limit, so any single allowed
/// upload can pass on a full bucket; it follows the blob limits when they
/// change.
pub(super) struct UploadQuota(Mutex<Option<(Bucket, u32)>>);

fn quota_burst(cfg: &Config) -> u32 {
    cfg.blob_upload_bytes_per_minute.max(cfg.max_blob_bytes())
}

impl UploadQuota {
    pub(super) fn new(cfg: &Config) -> UploadQuota {
        let per = cfg.blob_upload_bytes_per_minute;
        UploadQuota(Mutex::new((per > 0).then(|| {
            let burst = quota_burst(cfg);
            (Bucket::new(f64::from(per) / 60.0, burst), burst)
        })))
    }

    /// Takes `n` bytes from the bucket if they are there, under `cfg` (the
    /// configuration in effect).
    fn allow(&self, n: u64, cfg: &Config) -> bool {
        let mut g = self.0.lock().unwrap();
        let Some((b, burst)) = g.as_mut() else {
            return true;
        };
        let now = std::time::Instant::now();
        let want = quota_burst(cfg);
        if want != *burst {
            *burst = want;
            b.set_limit(
                now,
                f64::from(cfg.blob_upload_bytes_per_minute) / 60.0,
                want,
            );
        }
        b.allow_n(now, u32::try_from(n).unwrap_or(u32::MAX))
    }
}

/// One hash's lock and how many uploads hold or wait for it.
type HashEntry = (Arc<tokio::sync::Mutex<()>>, usize);

/// The server-wide upload state (Go: `blobLimits`).
#[derive(Default)]
pub(super) struct BlobLimits {
    /// The declared size of every upload being received.
    in_flight: AtomicU64,
    hashes: Mutex<HashMap<Hash, HashEntry>>,
}

/// Gives back an in-flight reservation when dropped.
struct Reserved<'a>(&'a BlobLimits, u64);

impl Drop for Reserved<'_> {
    fn drop(&mut self) {
        self.0.in_flight.fetch_sub(self.1, Ordering::SeqCst);
    }
}

/// Holds one hash's lock; dropping it unlocks and forgets the hash when no
/// one else waits for it.
struct HashLock<'a> {
    limits: &'a BlobLimits,
    hash: Hash,
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for HashLock<'_> {
    fn drop(&mut self) {
        self.guard.take();
        let mut m = self.limits.hashes.lock().unwrap();
        if let Some(e) = m.get_mut(&self.hash) {
            e.1 -= 1;
            if e.1 == 0 {
                m.remove(&self.hash);
            }
        }
    }
}

impl BlobLimits {
    /// Adds `n` to the in-flight bytes unless that would pass `limit`
    /// (0 = unlimited).
    fn reserve(&self, n: u64, limit: u64) -> Option<Reserved<'_>> {
        let mut cur = self.in_flight.load(Ordering::SeqCst);
        loop {
            if limit > 0 && cur.saturating_add(n) > limit {
                return None;
            }
            match self
                .in_flight
                .compare_exchange(cur, cur + n, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return Some(Reserved(self, n)),
                Err(v) => cur = v,
            }
        }
    }

    pub(super) fn in_flight(&self) -> u64 {
        self.in_flight.load(Ordering::SeqCst)
    }

    /// Serialises uploads of the same content from the store to the state's
    /// answer, so one upload's cleanup of a refused fresh blob never deletes
    /// content another upload of the same hash relies on.
    async fn lock_hash(&self, hash: Hash) -> HashLock<'_> {
        let m = {
            let mut map = self.hashes.lock().unwrap();
            let e = map
                .entry(hash)
                .or_insert_with(|| (Arc::new(tokio::sync::Mutex::new(())), 0));
            e.1 += 1;
            e.0.clone()
        };
        // Counted before the wait, so a cancelled wait still uncounts.
        let mut l = HashLock {
            limits: self,
            hash,
            guard: None,
        };
        l.guard = Some(m.lock_owned().await);
        l
    }
}

/// A failed upload: the `Result` to send and whether the rest of the body
/// must be refused (STOP_SENDING).
struct UploadErr {
    res: pb::Result,
    stop: bool,
}

fn fail(code: pb::Code, stop: bool, message: impl Into<String>) -> UploadErr {
    UploadErr {
        res: pb::Result {
            code: code as i32,
            message: message.into(),
            ..Default::default()
        },
        stop,
    }
}

/// The pending and store limits of one upload (Go: `uploadLimits`): most of
/// a bounded store is reserved for referenced content, with enough room in
/// the pending pool for one maximally sized allowed upload.
fn upload_limits(cfg: &Config, now: i64, pending: bool) -> BlobUploadLimits {
    let mut l = BlobUploadLimits {
        now,
        expires: now + PENDING_BLOB_AGE.as_nanos() as i64,
        max_bytes: cfg.blob_store_max_bytes,
        ..Default::default()
    };
    if pending {
        l.pending_bytes = PENDING_BLOB_BYTES;
        if l.max_bytes > 0 {
            l.pending_bytes = l.pending_bytes.min(l.max_bytes / 4);
            let largest_profile = cfg.max_avatar_bytes.max(cfg.max_comment_length);
            l.reserve_bytes = (l.max_bytes / 8).min(u64::from(largest_profile));
        }
        let largest = cfg
            .max_attachment_bytes
            .max(cfg.inline_text_threshold.min(cfg.max_comment_length));
        l.pending_bytes = l.pending_bytes.max(u64::from(largest)).max(1);
        l.pending_count = PENDING_BLOB_COUNT;
    }
    l
}

/// Checks the `BlobPut` header: purpose, hash length, size limit and media
/// type. Returns the normalised media type and whether it is text.
fn check_put(
    put: &pb::BlobPut,
    max_avatar: u32,
    max_text: u32,
    max_attachment: u32,
) -> Result<(String, bool), UploadErr> {
    use pb::BlobPurpose as P;
    let (limit, mimes) = match P::try_from(put.purpose) {
        Ok(P::Avatar) => (max_avatar, AVATAR_MIMES),
        Ok(P::Comment | P::ChannelDescription) => (max_text, TEXT_MIMES),
        Ok(P::Attachment) => (max_attachment, ATTACHMENT_MIMES),
        _ => {
            return Err(fail(
                pb::Code::InvalidArgument,
                true,
                "unknown blob purpose",
            ));
        }
    };
    let invalid = |m: String| fail(pb::Code::InvalidArgument, true, m);
    if put.sha256.len() != 32 {
        return Err(invalid("sha256 must be 32 bytes".into()));
    }
    if put.size == 0 {
        return Err(invalid("empty blob".into()));
    }
    if put.size > u64::from(limit) {
        return Err(fail(
            pb::Code::BlobTooLarge,
            true,
            format!("blob larger than {limit} bytes"),
        ));
    }
    let Ok((mt, params)) = parse_media_type(&put.mime) else {
        return Err(invalid(format!(
            "bad mime type {}",
            crate::relay::go_quote(&put.mime)
        )));
    };
    let mt = mt.to_lowercase();
    if !mimes.contains(&mt.as_str()) {
        return Err(invalid(format!(
            "mime type {} not allowed here (want one of {})",
            crate::relay::go_quote(&mt),
            mimes.join(", ")
        )));
    }
    let text = mt.starts_with("text/");
    if let Some(cs) = params.get("charset")
        && text
        && !cs.eq_ignore_ascii_case("utf-8")
    {
        return Err(invalid("text must be UTF-8".into()));
    }
    Ok((mt, text))
}

/// Reads exactly `size` bytes and the FIN. The buffer grows as bytes arrive
/// (a declared size reserves no memory), and an upload that falls below the
/// pacing floor after its grace period is aborted.
async fn read_body(
    r: &mut BoxUniRead,
    size: u64,
    pace: UploadPacing,
) -> Result<Vec<u8>, UploadErr> {
    let start = Instant::now();
    let deadline = start + transfer_timeout(size);
    let every = pace.every.max(Duration::from_millis(1));
    let mut ticker = tokio::time::interval_at(start + every, every);
    let mut last = 0u64;
    let mut buf: Vec<u8> = Vec::with_capacity(size.min(64 << 10) as usize);
    let mut chunk = vec![0u8; 32 << 10];
    while (buf.len() as u64) < size {
        let want = (chunk.len() as u64).min(size - buf.len() as u64) as usize;
        tokio::select! {
            got = tokio::time::timeout_at(deadline, r.read(&mut chunk[..want])) => match got {
                Err(_) => {
                    return Err(fail(pb::Code::InvalidArgument, true, "reading the blob: i/o timeout"));
                }
                Ok(Ok(0)) => {
                    return Err(fail(
                        pb::Code::InvalidArgument,
                        false,
                        format!("stream ended after {} of {size} bytes", buf.len()),
                    ));
                }
                Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
                Ok(Err(e)) => {
                    return Err(fail(pb::Code::InvalidArgument, true, format!("reading the blob: {e}")));
                }
            },
            now = ticker.tick() => {
                let n = buf.len() as u64;
                if now.duration_since(start) >= pace.grace
                    && n < size
                    && ((n - last) as f64) < pace.min_rate as f64 * every.as_secs_f64()
                {
                    return Err(fail(
                        pb::Code::InvalidArgument,
                        true,
                        format!("upload slower than {} bytes/s", pace.min_rate),
                    ));
                }
                last = n;
            }
        }
    }
    let mut extra = [0u8; 1];
    match tokio::time::timeout(FIN_TIMEOUT, r.read(&mut extra)).await {
        Ok(Ok(0)) => Ok(buf),
        Ok(Ok(_)) => Err(fail(
            pb::Code::BlobTooLarge,
            true,
            format!("more than the declared {size} bytes"),
        )),
        _ => Err(fail(
            pb::Code::InvalidArgument,
            true,
            "no FIN after the blob",
        )),
    }
}

/// Verifies the content against the declared hash and media type.
fn check_content(data: &[u8], put: &pb::BlobPut, mt: &str, text: bool) -> Result<(), UploadErr> {
    let sum: Hash = Sha256::digest(data).into();
    if sum.as_slice() != put.sha256.as_slice() {
        return Err(fail(
            pb::Code::InvalidArgument,
            false,
            "content does not match sha256",
        ));
    }
    if text {
        if std::str::from_utf8(data).is_err() {
            return Err(fail(pb::Code::InvalidArgument, false, "text is not UTF-8"));
        }
    } else {
        let got = detect_content_type(data);
        if got != mt {
            return Err(fail(
                pb::Code::InvalidArgument,
                false,
                format!("content is {got}, not {mt}"),
            ));
        }
    }
    Ok(())
}

/// A length-delimited protobuf frame.
fn frame(m: &impl Message) -> Vec<u8> {
    m.encode_length_delimited_to_vec()
}

impl Manager {
    /// Serves one blob stream of an admitted session (Go: `Blobs.ServeBlob`).
    /// The caller holds one of the session's `MAX_BLOB_STREAMS` slots.
    pub(super) async fn serve_blob(
        &self,
        kind: neo_wire::StreamKind,
        w: BoxUniWrite,
        r: BoxUniRead,
        session: u32,
        quota: &UploadQuota,
    ) {
        match kind {
            neo_wire::StreamKind::BlobGet => self.serve_blob_get(w, r).await,
            neo_wire::StreamKind::BlobPut => self.serve_blob_put(w, r, session, quota).await,
            _ => {
                let (mut w, mut r) = (w, r);
                r.stop(crate::quic::STREAM_CODE_BAD_KIND);
                w.reset(crate::quic::STREAM_CODE_BAD_KIND);
            }
        }
    }

    async fn serve_blob_get(&self, mut w: BoxUniWrite, mut r: BoxUniRead) {
        let get = match tokio::time::timeout(HEADER_TIMEOUT, read_frame::<pb::BlobGet, _>(&mut r))
            .await
        {
            Ok(Ok(g)) => g,
            _ => {
                r.stop(crate::quic::STREAM_CODE_REFUSED);
                w.reset(crate::quic::STREAM_CODE_REFUSED);
                return;
            }
        };
        self.answer_blob_get(&mut w, get).await;
        // The client may FIN right after BlobGet, or only once it has the
        // answer. Go never cancels the read side here; dropping it before the
        // FIN would STOP_SENDING the client's send side (a browser's
        // writer.close() then fails, and the fetch with it), so the FIN is
        // awaited off the stream slot.
        tokio::spawn(drain_fin(r));
    }

    /// Answers a `BlobGet`: the header and the content, then the FIN.
    async fn answer_blob_get(&self, w: &mut BoxUniWrite, get: pb::BlobGet) {
        let answer = |code: pb::Code| {
            frame(&pb::BlobHeader {
                hash: get.hash.clone(),
                code: code as i32,
                ..Default::default()
            })
        };
        let Ok(hash) = Hash::try_from(get.hash.as_slice()) else {
            send_and_close(w, &answer(pb::Code::InvalidArgument), HEADER_TIMEOUT).await;
            return;
        };
        let store = self.store.clone();
        let blob = match tokio::task::spawn_blocking(move || store.get_blob(&hash)).await {
            Ok(Ok(b)) => b,
            Ok(Err(StoreError::NotFound)) => {
                send_and_close(w, &answer(pb::Code::NotFound), HEADER_TIMEOUT).await;
                return;
            }
            Ok(Err(e)) => {
                self.log(&format!("blob: read: {e}"));
                send_and_close(w, &answer(pb::Code::Internal), HEADER_TIMEOUT).await;
                return;
            }
            Err(e) => {
                self.log(&format!("blob: read: {e}"));
                send_and_close(w, &answer(pb::Code::Internal), HEADER_TIMEOUT).await;
                return;
            }
        };
        let size = blob.data.len() as u64;
        let mut out = frame(&pb::BlobHeader {
            hash: get.hash.clone(),
            size,
            mime: blob.mime,
            code: pb::Code::Ok as i32,
        });
        out.extend_from_slice(&blob.data);
        send_and_close(w, &out, transfer_timeout(size)).await;
    }

    async fn serve_blob_put(
        &self,
        mut w: BoxUniWrite,
        mut r: BoxUniRead,
        session: u32,
        quota: &UploadQuota,
    ) {
        let put = match tokio::time::timeout(HEADER_TIMEOUT, read_frame::<pb::BlobPut, _>(&mut r))
            .await
        {
            Ok(Ok(p)) => p,
            _ => {
                r.stop(crate::quic::STREAM_CODE_REFUSED);
                w.reset(crate::quic::STREAM_CODE_REFUSED);
                return;
            }
        };
        let (res, stop) = match self.receive_blob(&mut r, session, &put, quota).await {
            Ok(res) => (res, false),
            Err(e) => (e.res, e.stop),
        };
        let _ = tokio::time::timeout(HEADER_TIMEOUT, async {
            w.write_all(&frame(&res)).await?;
            w.flush().await
        })
        .await;
        if stop {
            r.stop(crate::quic::STREAM_CODE_REFUSED);
        }
        let _ = tokio::time::timeout(HEADER_TIMEOUT, w.shutdown()).await;
    }

    /// Validates the `BlobPut`, asks the state whether the upload is allowed
    /// at all, applies the session quota and the in-flight limit, and only
    /// then reads and checks the body, stores it (within the stored-bytes
    /// cap) and lets the state apply it.
    async fn receive_blob(
        &self,
        r: &mut BoxUniRead,
        session: u32,
        put: &pb::BlobPut,
        quota: &UploadQuota,
    ) -> Result<pb::Result, UploadErr> {
        let cfg = self.lock().config().clone();
        let (mt, text) = check_put(
            put,
            cfg.max_avatar_bytes,
            cfg.max_comment_length,
            cfg.max_attachment_bytes,
        )?;
        // The permission part, before any body byte is read.
        if self.closed.load(Ordering::SeqCst) {
            return Err(fail(pb::Code::Internal, true, "server shutting down"));
        }
        let res = self.lock().blob_check(session, put);
        if res.code != pb::Code::Ok as i32 {
            return Err(UploadErr { res, stop: true });
        }
        if !quota.allow(put.size, &cfg) {
            return Err(fail(
                pb::Code::RateLimited,
                true,
                "blob upload quota exceeded, try again later",
            ));
        }
        let Some(_reserved) = self
            .blobs
            .reserve(put.size, cfg.blob_uploads_in_flight_bytes)
        else {
            return Err(fail(
                pb::Code::RateLimited,
                true,
                "too many uploads in progress, try again later",
            ));
        };
        let data = read_body(r, put.size, self.pacing).await?;
        check_content(&data, put, &mt, text)?;
        let hash: Hash = Sha256::digest(&data).into();
        let _lock = self.blobs.lock_hash(hash).await;
        let fresh = self
            .store_blob(
                store::Blob {
                    hash,
                    mime: mt,
                    data,
                    created: 0,
                },
                put.purpose,
                text,
                &cfg,
            )
            .await?;
        if self.closed.load(Ordering::SeqCst) {
            if fresh && let Err(e) = self.store.delete_pending_blob(&hash) {
                self.log(&format!("blob: remove abandoned upload: {e}"));
            }
            return Err(fail(pb::Code::Internal, false, "server shutting down"));
        }
        Ok(self.lock().blob_uploaded(session, put, hash, fresh))
    }

    /// Admits new content within the store and pending limits; whether it
    /// is new.
    async fn store_blob(
        &self,
        b: store::Blob,
        purpose: i32,
        text: bool,
        cfg: &Config,
    ) -> Result<bool, UploadErr> {
        let pending = purpose == pb::BlobPurpose::Attachment as i32
            || text && b.data.len() as u64 <= u64::from(cfg.inline_text_threshold);
        let limits = upload_limits(cfg, (self.now)(), pending);
        let store = self.store.clone();
        let got = tokio::task::spawn_blocking(move || store.put_blob_upload(&b, &limits)).await;
        match got {
            Ok(Ok(fresh)) => Ok(fresh),
            Ok(Err(StoreError::BlobStoreFull)) => Err(fail(
                pb::Code::BlobTooLarge,
                false,
                "the server's blob storage is full",
            )),
            Ok(Err(StoreError::PendingBlobsFull)) => Err(fail(
                pb::Code::RateLimited,
                false,
                "too many unpublished blobs, try again later",
            )),
            Ok(Err(e)) => {
                self.log(&format!("blob: store: {e}"));
                Err(fail(pb::Code::Internal, false, "could not store the blob"))
            }
            Err(e) => {
                self.log(&format!("blob: store: {e}"));
                Err(fail(pb::Code::Internal, false, "could not store the blob"))
            }
        }
    }

    /// The declared bytes of the uploads being received (tests).
    pub fn blobs_in_flight(&self) -> u64 {
        self.blobs.in_flight()
    }

    /// Deletes blobs that nothing references (online users, channels,
    /// registered users, guests' remembered avatars) and that were not
    /// stored or fetched for `-blob-gc-age`; guests not seen for
    /// `-guest-avatar-retention` lose their remembered avatar first, and
    /// `-guest-avatar-max` is enforced again (Go: `state.PruneBlobs`).
    /// Returns how many blobs were deleted.
    pub fn prune_blobs(&self, now: i64) -> Result<usize, String> {
        let (mut refs, age, retention, guest_max) = {
            let st = self.lock();
            let c = st.config();
            (
                st.referenced_blobs(),
                c.blob_gc_age,
                c.guest_avatar_retention,
                c.guest_avatar_max,
            )
        };
        let s = &self.store;
        let mut add = |h: Hash| {
            if h != [0; 32] {
                refs.insert(h);
            }
        };
        for u in s.users().map_err(|e| format!("list users: {e}"))? {
            add(u.avatar_hash);
            add(u.comment_hash);
        }
        let before = if retention.is_zero() {
            0
        } else {
            now - retention.as_nanos() as i64
        };
        let forgot = s
            .prune_guest_avatars(before, i64::from(guest_max))
            .map_err(|e| format!("prune guest avatars: {e}"))?;
        if forgot > 0 {
            self.log(&format!("blob: forgot unused guest avatars count={forgot}"));
        }
        for h in s
            .guest_avatars()
            .map_err(|e| format!("list guest avatars: {e}"))?
        {
            add(h);
        }
        for ch in s.channels().map_err(|e| format!("list channels: {e}"))? {
            add(ch.description_hash);
        }
        let metas = s.blob_info().map_err(|e| format!("list blobs: {e}"))?;
        let cutoff = now - age.as_nanos() as i64;
        let mut n = 0;
        for m in metas {
            if refs.contains(&m.hash) || m.pending_until != 0 {
                continue;
            }
            if m.last_used.max(m.created) > cutoff {
                continue;
            }
            if s.delete_unused_blob(&m.hash, cutoff)
                .map_err(|e| format!("delete blob: {e}"))?
            {
                n += 1;
            }
        }
        Ok(n)
    }

    /// Deletes the registered accounts not used for `-account-retention` (0:
    /// none) before `now` (ns), except those online, named in an ACL or
    /// holding an `-admin-fingerprints` key, and returns how many it deleted
    /// (Go: `state.PruneAccounts`). The candidates are found without the
    /// state locked; each is checked again and deleted under the lock, at
    /// most [`State::PRUNE_ACCOUNTS_BATCH`] per turn. A deleted account's
    /// avatar and comment are then unreferenced, for [`Manager::prune_blobs`].
    pub fn prune_accounts(&self, now: i64) -> Result<usize, String> {
        let (retention, super_fps) = self.lock().account_expiry_inputs();
        if retention.is_zero() {
            return Ok(0);
        }
        let cutoff = now.saturating_sub(i64::try_from(retention.as_nanos()).unwrap_or(i64::MAX));
        let s = &self.store;
        let mut protected = std::collections::BTreeSet::new();
        for fp in &super_fps {
            match s.key_by_fingerprint(fp) {
                Ok(k) => {
                    protected.insert(k.user_id);
                }
                Err(StoreError::NotFound) => {}
                Err(e) => return Err(format!("admin key: {e}")),
            }
        }
        let users = s.users().map_err(|e| format!("list users: {e}"))?;
        let stale = State::stale_accounts(&users, cutoff, &protected);
        let mut deleted = 0;
        for batch in stale.chunks(State::PRUNE_ACCOUNTS_BATCH) {
            if self.closed.load(Ordering::SeqCst) {
                break;
            }
            let (n, err) = self.lock().expire_accounts(batch, cutoff);
            deleted += n;
            if let Some(e) = err {
                return Err(e);
            }
        }
        Ok(deleted)
    }

    /// Runs the blob garbage collection on its own thread until the manager
    /// is shut down or dropped: expired pending uploads every minute, then
    /// every `interval` [`Manager::prune_accounts`] and
    /// [`Manager::prune_blobs`] (Go: `RunBlobGC`).
    pub fn spawn_blob_gc(self: &Arc<Self>, interval: Duration) -> std::thread::JoinHandle<()> {
        let me = Arc::downgrade(self);
        std::thread::spawn(move || {
            let step = Duration::from_secs(1);
            let (mut pending_in, mut full_in) = (Duration::from_secs(60), interval);
            loop {
                std::thread::sleep(step);
                let Some(m) = me.upgrade() else { return };
                if m.closed.load(Ordering::SeqCst) {
                    return;
                }
                pending_in = pending_in.saturating_sub(step);
                full_in = full_in.saturating_sub(step);
                if pending_in.is_zero() {
                    pending_in = Duration::from_secs(60);
                    match m.store.prune_pending_blobs((m.now)()) {
                        Err(e) => m.log(&format!("blob: prune expired uploads: {e}")),
                        Ok(n) if n > 0 => m.log(&format!("blob: pruned expired uploads count={n}")),
                        Ok(_) => {}
                    }
                }
                if full_in.is_zero() {
                    full_in = interval;
                    let at = (m.now)();
                    match m.prune_accounts(at) {
                        Err(e) => m.log(&format!("account: expiry: {e}")),
                        Ok(n) if n > 0 => {
                            m.log(&format!("account: deleted unused registrations count={n}"))
                        }
                        Ok(_) => {}
                    }
                    match m.prune_blobs(at) {
                        Err(e) => m.log(&format!("blob: garbage collection: {e}")),
                        Ok(n) if n > 0 => m.log(&format!("blob: pruned unused blobs count={n}")),
                        Ok(_) => {}
                    }
                }
            }
        })
    }
}

/// The most a fetch's client may still send after its `BlobGet`.
const FETCH_TAIL_BYTES: usize = 4096;

/// Reads (and drops) what the client still sends on a fetch stream until its
/// FIN, within `HEADER_TIMEOUT` and `FETCH_TAIL_BYTES`; then the read side
/// goes (a client that never sends its FIN is stopped then).
async fn drain_fin(mut r: BoxUniRead) {
    let mut buf = [0u8; 512];
    let mut left = FETCH_TAIL_BYTES;
    let _ = tokio::time::timeout(HEADER_TIMEOUT, async {
        while left > 0 {
            match r.read(&mut buf).await {
                Ok(0) | Err(_) => return,
                Ok(n) => left = left.saturating_sub(n),
            }
        }
    })
    .await;
}

/// Writes `b` and closes the send side (FIN), within `d`.
async fn send_and_close(w: &mut BoxUniWrite, b: &[u8], d: Duration) {
    let _ = tokio::time::timeout(d, async {
        w.write_all(b).await?;
        w.shutdown().await
    })
    .await;
}

// --- Go's mime.ParseMediaType -------------------------------------------------

fn is_tspecial(c: char) -> bool {
    "()<>@,;:\\\"/[]?=".contains(c)
}

fn is_token_char(c: char) -> bool {
    c > ' ' && c < '\x7f' && !is_tspecial(c)
}

/// Go's `consumeToken`.
fn consume_token(v: &str) -> (&str, &str) {
    match v.find(|c| !is_token_char(c)) {
        None => (v, ""),
        Some(i) => (&v[..i], &v[i..]),
    }
}

/// Go's `consumeValue`: a token or a quoted string; `None` when there is
/// neither.
fn consume_value(v: &str) -> Option<(String, &str)> {
    if v.is_empty() {
        return None;
    }
    if !v.starts_with('"') {
        let (t, rest) = consume_token(v);
        return (!t.is_empty()).then(|| (t.to_string(), rest));
    }
    let b = v.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 1;
    while i < b.len() {
        let c = b[i];
        if c == b'"' {
            return Some((String::from_utf8_lossy(&out).into_owned(), &v[i + 1..]));
        }
        if c == b'\\' && i + 1 < b.len() && is_tspecial(b[i + 1] as char) {
            out.push(b[i + 1]);
            i += 2;
            continue;
        }
        if c == b'\r' || c == b'\n' {
            return None;
        }
        out.push(c);
        i += 1;
    }
    None
}

/// Go's `consumeMediaParam`: `; key=value`, the key lower-cased.
fn consume_media_param(v: &str) -> Option<(String, String, &str)> {
    let rest = v.trim_start().strip_prefix(';')?.trim_start();
    let (param, rest) = consume_token(rest);
    if param.is_empty() {
        return None;
    }
    let rest = rest.trim_start().strip_prefix('=')?.trim_start();
    let (value, rest) = consume_value(rest)?;
    Some((param.to_lowercase(), value, rest))
}

/// Go's `mime.ParseMediaType`, without RFC 2231 continuations: the media
/// type (lower case) and the parameters (keys lower case).
fn parse_media_type(v: &str) -> Result<(String, HashMap<String, String>), ()> {
    let base = v.split(';').next().unwrap_or("");
    let mediatype = base.to_lowercase().trim().to_string();
    let (typ, rest) = consume_token(&mediatype);
    if typ.is_empty() {
        return Err(());
    }
    if !rest.is_empty() {
        let sub = rest.strip_prefix('/').ok_or(())?;
        let (subtype, rest) = consume_token(sub);
        if subtype.is_empty() || !rest.is_empty() {
            return Err(());
        }
    }
    let mut params = HashMap::new();
    let mut v = &v[base.len()..];
    while !v.is_empty() {
        v = v.trim_start();
        if v.is_empty() {
            break;
        }
        let Some((key, value, rest)) = consume_media_param(v) else {
            if v.trim() == ";" {
                break; // a trailing semicolon is ignored
            }
            return Err(());
        };
        if let Some(old) = params.get(&key)
            && *old != value
        {
            return Err(()); // duplicate parameter name
        }
        params.insert(key, value);
        v = rest;
    }
    Ok((mediatype, params))
}

// --- Go's http.DetectContentType ------------------------------------------------

/// Go's `http.DetectContentType`: the WHATWG sniffing table over the first
/// 512 bytes, else text or `application/octet-stream`.
fn detect_content_type(data: &[u8]) -> &'static str {
    let d = &data[..data.len().min(512)];
    let ws = |b: u8| matches!(b, b'\t' | b'\n' | 0x0c | b'\r' | b' ');
    let first = d.iter().position(|&b| !ws(b)).unwrap_or(d.len());
    let t = &d[first..];
    let html = |p: &str| {
        let p = p.as_bytes();
        t.len() > p.len()
            && p.iter().zip(t).all(|(&pb, &db)| {
                let db = if pb.is_ascii_uppercase() {
                    db & 0xDF
                } else {
                    db
                };
                pb == db
            })
            && matches!(t[p.len()], b' ' | b'>')
    };
    const HTML: &[&str] = &[
        "<!DOCTYPE HTML",
        "<HTML",
        "<HEAD",
        "<SCRIPT",
        "<IFRAME",
        "<H1",
        "<DIV",
        "<FONT",
        "<TABLE",
        "<A",
        "<STYLE",
        "<TITLE",
        "<B",
        "<BODY",
        "<BR",
        "<P",
        "<!--",
    ];
    if HTML.iter().any(|p| html(p)) {
        return "text/html; charset=utf-8";
    }
    let masked = |data: &[u8], mask: &[u8], pat: &[u8]| {
        data.len() >= pat.len()
            && pat
                .iter()
                .zip(mask)
                .zip(data)
                .all(|((p, m), b)| b & m == *p)
    };
    if masked(t, b"\xFF\xFF\xFF\xFF\xFF", b"<?xml") {
        return "text/xml; charset=utf-8";
    }
    let exact: &[(&[u8], &str)] = &[
        (b"%PDF-", "application/pdf"),
        (b"%!PS-Adobe-", "application/postscript"),
    ];
    for (sig, ct) in exact {
        if d.starts_with(sig) {
            return ct;
        }
    }
    let boms: &[(&[u8], &[u8], &str)] = &[
        (
            b"\xFF\xFF\x00\x00",
            b"\xFE\xFF\x00\x00",
            "text/plain; charset=utf-16be",
        ),
        (
            b"\xFF\xFF\x00\x00",
            b"\xFF\xFE\x00\x00",
            "text/plain; charset=utf-16le",
        ),
        (
            b"\xFF\xFF\xFF\x00",
            b"\xEF\xBB\xBF\x00",
            "text/plain; charset=utf-8",
        ),
    ];
    for (mask, pat, ct) in boms {
        if masked(d, mask, pat) {
            return ct;
        }
    }
    let images: &[(&[u8], &str)] = &[
        (b"\x00\x00\x01\x00", "image/x-icon"),
        (b"\x00\x00\x02\x00", "image/x-icon"),
        (b"BM", "image/bmp"),
        (b"GIF87a", "image/gif"),
        (b"GIF89a", "image/gif"),
    ];
    for (sig, ct) in images {
        if d.starts_with(sig) {
            return ct;
        }
    }
    if masked(
        d,
        b"\xFF\xFF\xFF\xFF\x00\x00\x00\x00\xFF\xFF\xFF\xFF\xFF\xFF",
        b"RIFF\x00\x00\x00\x00WEBPVP",
    ) {
        return "image/webp";
    }
    if d.starts_with(b"\x89PNG\x0D\x0A\x1A\x0A") {
        return "image/png";
    }
    if d.starts_with(b"\xFF\xD8\xFF") {
        return "image/jpeg";
    }
    let av: &[(&[u8], &[u8], &str)] = &[
        (
            b"\xFF\xFF\xFF\xFF\x00\x00\x00\x00\xFF\xFF\xFF\xFF",
            b"FORM\x00\x00\x00\x00AIFF",
            "audio/aiff",
        ),
        (b"\xFF\xFF\xFF", b"ID3", "audio/mpeg"),
        (b"\xFF\xFF\xFF\xFF\xFF", b"OggS\x00", "application/ogg"),
        (
            b"\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF",
            b"MThd\x00\x00\x00\x06",
            "audio/midi",
        ),
        (
            b"\xFF\xFF\xFF\xFF\x00\x00\x00\x00\xFF\xFF\xFF\xFF",
            b"RIFF\x00\x00\x00\x00AVI ",
            "video/avi",
        ),
        (
            b"\xFF\xFF\xFF\xFF\x00\x00\x00\x00\xFF\xFF\xFF\xFF",
            b"RIFF\x00\x00\x00\x00WAVE",
            "audio/wave",
        ),
    ];
    for (mask, pat, ct) in av {
        if masked(d, mask, pat) {
            return ct;
        }
    }
    if is_mp4(d) {
        return "video/mp4";
    }
    let mut pat = [0u8; 36];
    pat[34..].copy_from_slice(b"LP");
    let mut mask = [0u8; 36];
    mask[34..].copy_from_slice(b"\xFF\xFF");
    let rest: &[(&[u8], &str)] = &[(b"\x1A\x45\xDF\xA3", "video/webm")];
    for (sig, ct) in rest {
        if d.starts_with(sig) {
            return ct;
        }
    }
    if masked(d, &mask, &pat) {
        return "application/vnd.ms-fontobject";
    }
    let tail: &[(&[u8], &str)] = &[
        (b"\x00\x01\x00\x00", "font/ttf"),
        (b"OTTO", "font/otf"),
        (b"ttcf", "font/collection"),
        (b"wOFF", "font/woff"),
        (b"wOF2", "font/woff2"),
        (b"\x1F\x8B\x08", "application/x-gzip"),
        (b"PK\x03\x04", "application/zip"),
        (b"Rar!\x1A\x07\x00", "application/x-rar-compressed"),
        (b"Rar!\x1A\x07\x01\x00", "application/x-rar-compressed"),
        (b"\x00\x61\x73\x6D", "application/wasm"),
    ];
    for (sig, ct) in tail {
        if d.starts_with(sig) {
            return ct;
        }
    }
    let binary = t
        .iter()
        .any(|&b| matches!(b, 0x00..=0x08 | 0x0b | 0x0e..=0x1a | 0x1c..=0x1f));
    if binary {
        "application/octet-stream"
    } else {
        "text/plain; charset=utf-8"
    }
}

/// The WHATWG mp4 signature (Go: `mp4Sig`).
fn is_mp4(d: &[u8]) -> bool {
    if d.len() < 12 {
        return false;
    }
    let box_size = u32::from_be_bytes([d[0], d[1], d[2], d[3]]) as usize;
    if d.len() < box_size || !box_size.is_multiple_of(4) || &d[4..8] != b"ftyp" {
        return false;
    }
    let mut st = 8;
    while st < box_size {
        if st != 12 && d.get(st..st + 3) == Some(b"mp4".as_slice()) {
            return true;
        }
        st += 4;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_types_parse_like_go() {
        let ok = |v: &str| parse_media_type(v).unwrap();
        assert_eq!(ok("image/PNG").0, "image/png");
        assert_eq!(ok(" text/markdown ; charset=UTF-8").1["charset"], "UTF-8");
        assert_eq!(ok("text/plain; Charset=\"utf-8\"").1["charset"], "utf-8");
        assert_eq!(ok("text/plain;").0, "text/plain");
        assert!(ok("text/plain").1.is_empty());
        for bad in [
            "",
            "/png",
            "image/",
            "image/png/x",
            "image png",
            "text/plain; charset",
            "text/plain; a=1; a=2",
            "text/plain; a=\"open",
        ] {
            assert!(parse_media_type(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn content_is_sniffed_like_go() {
        assert_eq!(detect_content_type(b"\x89PNG\r\n\x1a\nxxxx"), "image/png");
        assert_eq!(detect_content_type(b"\xFF\xD8\xFF\xE0"), "image/jpeg");
        assert_eq!(detect_content_type(b"GIF89a...."), "image/gif");
        assert_eq!(
            detect_content_type(b"RIFF\x01\x02\x03\x04WEBPVP8 "),
            "image/webp"
        );
        assert_eq!(
            detect_content_type(b"  <html>hi"),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            detect_content_type(b"<svg></svg>"),
            "text/plain; charset=utf-8"
        );
        assert_eq!(
            detect_content_type(b"\x00\x01\x02\x03\x04"),
            "application/octet-stream"
        );
        assert_eq!(detect_content_type(b""), "text/plain; charset=utf-8");
    }

    #[test]
    fn upload_limits_follow_go() {
        let cfg = Config::default();
        let l = upload_limits(&cfg, 1, false);
        assert_eq!(
            (l.max_bytes, l.pending_bytes, l.pending_count),
            (1 << 30, 0, 0)
        );
        assert_eq!(l.expires, 1 + 300 * 1_000_000_000);
        let l = upload_limits(&cfg, 1, true);
        assert_eq!(l.pending_bytes, 64 << 20);
        assert_eq!(l.reserve_bytes, 128 << 10);
        assert_eq!(l.pending_count, 4096);
        let small = Config {
            blob_store_max_bytes: 512 << 10,
            max_attachment_bytes: 128 << 10,
            ..Config::default()
        };
        let l = upload_limits(&small, 1, true);
        assert_eq!((l.pending_bytes, l.reserve_bytes), (128 << 10, 64 << 10));
    }

    #[test]
    fn the_quota_bucket_has_at_least_the_largest_blob_as_burst() {
        let mut cfg = Config {
            blob_upload_bytes_per_minute: 1000,
            ..Config::default()
        };
        let q = UploadQuota::new(&cfg);
        assert!(q.allow(u64::from(cfg.max_blob_bytes()), &cfg));
        assert!(!q.allow(1000, &cfg));
        cfg.blob_upload_bytes_per_minute = 0;
        assert!(UploadQuota::new(&cfg).allow(u64::MAX, &cfg));
    }
}
