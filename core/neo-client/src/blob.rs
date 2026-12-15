//! Content-addressed blob transfers for the client ABI.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use neo_proto::{libneo::v1 as abi, neo::v1 as pb};
use neo_transport::{Session, read_message, write_message};
use prost::Message;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Semaphore, watch};

use crate::Sink;
use abi::blob_event::Event;

const ERR_INVALID: i32 = -1;
const ERR_STATE: i32 = -6;
const STREAM_GET: u8 = 0x01;
const STREAM_PUT: u8 = 0x02;
const MAX_STREAMS: usize = 4;
const MAX_GET_SIZE: u64 = 256 << 20;
const GET_CHUNK: usize = 64 * 1024;
const PUT_CHUNK: usize = 128 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(50);

pub(crate) struct Blobs {
    registry: Arc<Mutex<Registry>>,
    permits: Arc<Semaphore>,
}

impl Default for Blobs {
    fn default() -> Self {
        Self {
            registry: Arc::default(),
            permits: Arc::new(Semaphore::new(MAX_STREAMS)),
        }
    }
}

#[derive(Default)]
struct Registry {
    next: i64,
    transfers: HashMap<i64, watch::Sender<Cancellation>>,
}

#[derive(Clone, Copy)]
enum Cancellation {
    Running,
    User,
    SessionEnded,
}

struct Registration {
    id: i64,
    registry: Option<Arc<Mutex<Registry>>>,
    cancellation: watch::Receiver<Cancellation>,
}

impl Registration {
    async fn run<T>(
        &mut self,
        permits: &Semaphore,
        transfer: impl Future<Output = T>,
    ) -> Option<T> {
        tokio::select! {
            biased;
            _ = self.cancellation.changed() => None,
            result = async {
                let _permit = permits.acquire().await.expect("blob semaphore is never closed");
                transfer.await
            } => Some(result),
        }
    }

    fn remove(&mut self) -> Cancellation {
        if let Some(registry) = self.registry.take() {
            registry.lock().unwrap().transfers.remove(&self.id);
        }
        *self.cancellation.borrow()
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.remove();
    }
}

impl Blobs {
    pub(crate) fn get(&self, session: Option<Session>, sink: Arc<dyn Sink>, hash: &[u8]) -> i64 {
        let Ok(hash) = hash.try_into() else {
            return ERR_INVALID.into();
        };
        let Some(session) = session else {
            return ERR_STATE.into();
        };
        self.start(session, sink, hash, String::new(), 0, Request::Get)
    }

    pub(crate) fn put(
        &self,
        session: Option<Session>,
        sink: Arc<dyn Sink>,
        put: &[u8],
        bytes: &[u8],
    ) -> i64 {
        let Ok(metadata) = abi::BlobPut::decode(put) else {
            return ERR_INVALID.into();
        };
        if bytes.is_empty() {
            return ERR_INVALID.into();
        }
        let Some(session) = session else {
            return ERR_STATE.into();
        };
        let hash = Sha256::digest(bytes).into();
        self.start(
            session,
            sink,
            hash,
            metadata.mime,
            bytes.len() as u64,
            Request::Put {
                purpose: metadata.purpose,
                target_id: metadata.target_id,
                bytes: bytes.to_vec(),
            },
        )
    }

    pub(crate) fn cancel(&self, id: u64) -> i32 {
        let Ok(id) = i64::try_from(id) else {
            return ERR_INVALID;
        };
        let registry = self.registry.lock().unwrap();
        let Some(cancellation) = registry.transfers.get(&id) else {
            return ERR_INVALID;
        };
        cancellation.send_replace(Cancellation::User);
        0
    }

    /// Signal all current transfers when their session ends.
    pub(crate) fn shutdown(&self) {
        let registry = self.registry.lock().unwrap();
        for cancellation in registry.transfers.values() {
            cancellation.send_if_modified(|reason| {
                if matches!(reason, Cancellation::Running) {
                    *reason = Cancellation::SessionEnded;
                    true
                } else {
                    false
                }
            });
        }
    }

    fn register(&self) -> Registration {
        let (sender, cancellation) = watch::channel(Cancellation::Running);
        let mut registry = self.registry.lock().unwrap();
        registry.next += 1;
        let id = registry.next;
        registry.transfers.insert(id, sender);
        Registration {
            id,
            registry: Some(Arc::clone(&self.registry)),
            cancellation,
        }
    }

    fn start(
        &self,
        session: Session,
        sink: Arc<dyn Sink>,
        hash: [u8; 32],
        mime: String,
        size: u64,
        request: Request,
    ) -> i64 {
        let mut registration = self.register();
        let id = registration.id;
        let permits = Arc::clone(&self.permits);
        let mut transfer = Transfer {
            id,
            sink,
            hash,
            mime,
            size,
        };
        tokio::spawn(async move {
            let result = registration
                .run(&permits, transfer.execute(session, request))
                .await;
            // Remove the ID before delivering the terminal event, so a callback
            // cannot successfully cancel a transfer that already finished.
            let outcome = match registration.remove() {
                Cancellation::User => Err(abi::BlobError {
                    cancelled: true,
                    ..local_error("cancelled")
                }),
                Cancellation::SessionEnded => Err(local_error("the connection was lost")),
                Cancellation::Running => result.expect("running transfer completed"),
            };
            match outcome {
                Ok(data) => transfer.post(Event::Done(abi::BlobDone { data })),
                Err(error) => transfer.post(Event::Error(error)),
            }
        });
        id
    }
}

enum Request {
    Get,
    Put {
        purpose: i32,
        target_id: u32,
        bytes: Vec<u8>,
    },
}

struct Transfer {
    id: i64,
    sink: Arc<dyn Sink>,
    hash: [u8; 32],
    mime: String,
    size: u64,
}

impl Transfer {
    fn post(&self, event: Event) {
        let droppable = matches!(event, Event::Progress(_));
        let payload = abi::BlobEvent {
            id: self.id,
            hash: self.hash.to_vec(),
            mime: self.mime.clone(),
            size: self.size,
            event: Some(event),
        };
        self.sink.event(
            abi::EventKind::Blob as i32,
            payload.encode_to_vec(),
            droppable,
        );
    }

    fn progress(&self) -> impl FnMut(u64) + '_ {
        let mut last = Instant::now();
        move |transferred| {
            let now = Instant::now();
            if transferred == 0 || transferred == self.size || now - last >= PROGRESS_INTERVAL {
                last = now;
                self.post(Event::Progress(abi::BlobProgress { transferred }));
            }
        }
    }

    async fn execute(
        &mut self,
        session: Session,
        request: Request,
    ) -> Result<Vec<u8>, abi::BlobError> {
        match request {
            Request::Get => self.download(session).await,
            Request::Put {
                purpose,
                target_id,
                bytes,
            } => {
                self.upload(session, purpose, target_id, &bytes).await?;
                Ok(Vec::new())
            }
        }
    }

    async fn download(&mut self, session: Session) -> Result<Vec<u8>, abi::BlobError> {
        let (mut send, mut recv) = session
            .open_bi(STREAM_GET)
            .await
            .map_err(|err| local_error(err.to_string()))?;
        let request = pb::BlobGet {
            hash: self.hash.to_vec(),
        };
        write_message(&mut send, &request.encode_to_vec())
            .await
            .map_err(|err| local_error(err.to_string()))?;
        send.shutdown()
            .await
            .map_err(|err| local_error(err.to_string()))?;

        let frame = read_message(&mut recv)
            .await
            .map_err(|err| local_error(format!("blob header: {err}")))?;
        let header = pb::BlobHeader::decode(&frame[..])
            .map_err(|err| local_error(format!("blob header: {err}")))?;
        check_code(header.code, String::new())?;
        if header.size > MAX_GET_SIZE {
            return Err(local_error(format!(
                "the blob is {} bytes, more than this client accepts",
                header.size
            )));
        }
        self.mime = header.mime;
        self.size = header.size;
        self.post(Event::Header(abi::BlobHeaderEvent {}));

        read_body(&mut recv, self.size as usize, &self.hash, self.progress()).await
    }

    async fn upload(
        &mut self,
        session: Session,
        purpose: i32,
        target_id: u32,
        bytes: &[u8],
    ) -> Result<(), abi::BlobError> {
        let (mut send, mut recv) = session
            .open_bi(STREAM_PUT)
            .await
            .map_err(|err| local_error(err.to_string()))?;
        let header = pb::BlobPut {
            purpose,
            target_id,
            size: self.size,
            mime: self.mime.clone(),
            sha256: self.hash.to_vec(),
        };

        // A server can refuse from the header and stop reading. Its Result
        // still carries the refusal code even when writing the body fails.
        let write_result = async {
            let header_result = write_message(&mut send, &header.encode_to_vec()).await;
            let mut progress = self.progress();
            progress(0);
            header_result.map_err(|err| local_error(err.to_string()))?;

            let mut sent = 0;
            for chunk in bytes.chunks(PUT_CHUNK) {
                send.write_all(chunk)
                    .await
                    .map_err(|err| local_error(err.to_string()))?;
                sent += chunk.len() as u64;
                progress(sent);
            }
            send.shutdown()
                .await
                .map_err(|err| local_error(err.to_string()))
        }
        .await;

        let response = async {
            let frame = read_message(&mut recv)
                .await
                .map_err(|err| err.to_string())?;
            pb::Result::decode(&frame[..]).map_err(|err| err.to_string())
        }
        .await;
        let response = response.map_err(|err| {
            write_result
                .err()
                .unwrap_or_else(|| local_error(format!("blob put result: {err}")))
        })?;
        check_code(response.code, response.message)?;
        if let Ok(hash) = response.hash.try_into() {
            self.hash = hash;
        }
        Ok(())
    }
}

async fn read_body(
    recv: &mut (impl AsyncRead + Unpin),
    size: usize,
    hash: &[u8; 32],
    mut progress: impl FnMut(u64),
) -> Result<Vec<u8>, abi::BlobError> {
    progress(0);
    let mut data = vec![0; size];
    let mut got = 0;
    for chunk in data.chunks_mut(GET_CHUNK) {
        recv.read_exact(chunk)
            .await
            .map_err(|err| local_error(format!("blob body: {err}")))?;
        got += chunk.len() as u64;
        progress(got);
    }
    if !matches!(recv.read(&mut [0]).await, Ok(0)) {
        return Err(local_error(format!(
            "blob stream not closed after {size} bytes"
        )));
    }
    let actual: [u8; 32] = Sha256::digest(&data).into();
    if actual != *hash {
        return Err(local_error("the blob does not match its hash"));
    }
    Ok(data)
}

fn check_code(code: i32, message: String) -> Result<(), abi::BlobError> {
    if code == pb::Code::Ok as i32 {
        Ok(())
    } else {
        Err(abi::BlobError {
            code,
            message,
            cancelled: false,
        })
    }
}

fn local_error(message: impl Into<String>) -> abi::BlobError {
    abi::BlobError {
        message: message.into(),
        ..abi::BlobError::default()
    }
}

#[cfg(test)]
mod tests {
    use std::future::pending;

    use super::*;

    #[tokio::test]
    async fn download_reads_exact_data_and_reports_chunk_boundaries() {
        let bytes = vec![0x42; GET_CHUNK * 2 + 7];
        let hash = Sha256::digest(&bytes).into();
        let mut recv = bytes.as_slice();
        let mut progress = Vec::new();
        let data = read_body(&mut recv, bytes.len(), &hash, |n| progress.push(n))
            .await
            .unwrap();
        assert_eq!(data, bytes);
        assert_eq!(
            progress,
            [
                0,
                GET_CHUNK as u64,
                2 * GET_CHUNK as u64,
                bytes.len() as u64
            ]
        );
    }

    #[tokio::test]
    async fn download_rejects_truncation_trailing_bytes_and_wrong_hash() {
        let hash = Sha256::digest(b"blob").into();
        let mut short = &b"blo"[..];
        let error = read_body(&mut short, 4, &hash, |_| {}).await.unwrap_err();
        assert!(error.message.starts_with("blob body:"));

        let mut extra = &b"blobs"[..];
        let error = read_body(&mut extra, 4, &hash, |_| {}).await.unwrap_err();
        assert_eq!(error.message, "blob stream not closed after 4 bytes");

        let mut wrong = &b"flub"[..];
        let error = read_body(&mut wrong, 4, &hash, |_| {}).await.unwrap_err();
        assert_eq!(error.message, "the blob does not match its hash");
    }

    #[tokio::test]
    async fn queued_cancellation_does_not_open_a_stream() {
        let blobs = Blobs::default();
        let permits = blobs
            .permits
            .acquire_many(MAX_STREAMS as u32)
            .await
            .unwrap();
        let mut queued = blobs.register();
        let id = queued.id as u64;
        {
            let mut run =
                std::pin::pin!(queued.run(&blobs.permits, async { panic!("queued transfer ran") }));
            assert!(
                std::future::poll_fn(|cx| std::task::Poll::Ready(run.as_mut().poll(cx)))
                    .await
                    .is_pending()
            );
            assert_eq!(blobs.cancel(id), 0);
            assert!(run.await.is_none());
        }
        assert!(matches!(queued.remove(), Cancellation::User));
        assert_eq!(blobs.cancel(id), ERR_INVALID);
        drop(permits);
    }

    #[tokio::test]
    async fn shutdown_stops_running_transfers_and_allows_later_sessions() {
        let blobs = Blobs::default();
        let mut user_cancelled = blobs.register();
        let id = user_cancelled.id as u64;
        assert_eq!(blobs.cancel(id), 0);

        let mut active = blobs.register();
        let active_id = active.id as u64;
        {
            let mut run = std::pin::pin!(active.run(&blobs.permits, pending::<()>()));
            assert!(
                std::future::poll_fn(|cx| std::task::Poll::Ready(run.as_mut().poll(cx)))
                    .await
                    .is_pending()
            );
            assert_eq!(blobs.permits.available_permits(), MAX_STREAMS - 1);
            blobs.shutdown();
            assert!(run.await.is_none());
        }
        assert_eq!(blobs.permits.available_permits(), MAX_STREAMS);
        assert!(matches!(active.remove(), Cancellation::SessionEnded));
        assert!(matches!(user_cancelled.remove(), Cancellation::User));
        assert_eq!(blobs.cancel(active_id), ERR_INVALID);
        assert_eq!(blobs.cancel(id), ERR_INVALID);
        assert_eq!(blobs.cancel(0), ERR_INVALID);
        assert_eq!(blobs.cancel(u64::MAX), ERR_INVALID);

        let mut later = blobs.register();
        assert!(later.id as u64 > active_id);
        assert_eq!(later.run(&blobs.permits, async { 42 }).await, Some(42));
    }
}
