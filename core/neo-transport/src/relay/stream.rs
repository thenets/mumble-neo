use std::{
    future::poll_fn,
    io,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use async_trait::async_trait;
use bytes::{Buf, BytesMut};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use crate::{ReceiveStreamIo, SendStreamIo, StreamError};

use super::{Frame, SEND_BUFFER, Shared, remember_waker};

pub(super) struct Reader {
    shared: Arc<Shared>,
    id: u64,
    eof: bool,
}

pub(super) struct Writer {
    shared: Arc<Shared>,
    id: u64,
    shutdown_requested: bool,
}

impl Reader {
    pub(super) fn new(shared: Arc<Shared>, id: u64) -> Self {
        Self {
            shared,
            id,
            eof: false,
        }
    }
}

impl AsyncRead for Reader {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        output: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let Reader { shared, id, eof } = self.get_mut();
        if *eof || output.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        let mut state = shared.state.lock().unwrap();
        let ended = state.ended.clone();
        let Some(read) = state
            .streams
            .get_mut(id)
            .and_then(|stream| stream.read.as_mut())
        else {
            return Poll::Ready(Err(ended.map_or_else(broken_pipe, |failure| failure.io())));
        };
        if let Some(code) = read.reset {
            return Poll::Ready(Err(StreamError::Reset(code).into()));
        }
        let amount = read.buffer.len().min(output.remaining());
        if amount > 0 {
            output.put_slice(&read.buffer[..amount]);
            read.buffer.advance(amount);
            if read.buffer.is_empty() {
                read.buffer = BytesMut::new();
            }
            read.consumed += amount as u64;
            state.consumed += amount as u64;
            shared.writer.notify_one();
            return Poll::Ready(Ok(()));
        }
        if read.fin {
            *eof = true;
            read.dropped = true;
            state.reap(*id);
            return Poll::Ready(Ok(()));
        }
        if let Some(failure) = ended {
            return Poll::Ready(Err(failure.io()));
        }
        remember_waker(&mut read.waker, cx.waker());
        Poll::Pending
    }
}

impl Reader {
    fn stop_reading(&mut self, code: u32) {
        let mut state = self.shared.state.lock().unwrap();
        let ended = state.ended.is_some();
        let Some(read) = state
            .streams
            .get_mut(&self.id)
            .and_then(|stream| stream.read.as_mut())
        else {
            return;
        };
        let stop = !ended && !read.fin && read.reset.is_none() && !read.dropped;
        read.dropped = true;
        let amount = read.buffer.len();
        read.buffer = BytesMut::new();
        state.consumed += amount as u64;
        let overflow = stop
            && state
                .queue_control(Frame::Stop { id: self.id, code })
                .is_err();
        state.reap(self.id);
        drop(state);
        if overflow {
            self.shared
                .protocol_error("too many queued relay control frames".into());
        }
        self.shared.writer.notify_one();
    }
}

impl ReceiveStreamIo for Reader {
    fn stop(mut self: Box<Self>, code: u32) {
        self.stop_reading(code);
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        self.stop_reading(0);
    }
}

impl Writer {
    pub(super) fn new(shared: Arc<Shared>, id: u64) -> Self {
        Self {
            shared,
            id,
            shutdown_requested: false,
        }
    }

    fn close(&mut self, reset: Option<u32>) {
        let mut state = self.shared.state.lock().unwrap();
        let ended = state.ended.is_some();
        let Some(write) = state
            .streams
            .get_mut(&self.id)
            .and_then(|stream| stream.write.as_mut())
        else {
            return;
        };
        if write.dropped {
            return;
        }
        if reset.is_none() && write.finish && write.reset.is_none() && !ended {
            write.detached = true;
            return;
        }
        let send_reset = !ended && !write.finished && write.reset.is_none();
        write.dropped = true;
        write.buffer = BytesMut::new();
        let overflow = send_reset
            && state
                .queue_control(Frame::Reset {
                    id: self.id,
                    code: reset.unwrap_or(0),
                })
                .is_err();
        state.reap(self.id);
        drop(state);
        if overflow {
            self.shared
                .protocol_error("too many queued relay control frames".into());
        }
        self.shared.writer.notify_one();
    }
}

#[async_trait]
impl SendStreamIo for Writer {
    fn reset(&mut self, code: u32) {
        self.close(Some(code));
    }

    async fn stopped(&mut self) -> io::Result<()> {
        poll_fn(|cx| {
            let mut state = self.shared.state.lock().unwrap();
            let ended = state.ended.clone();
            let Some(write) = state
                .streams
                .get_mut(&self.id)
                .and_then(|stream| stream.write.as_mut())
            else {
                return Poll::Ready(ended.map_or(Ok(()), |failure| Err(failure.io())));
            };
            if let Some(code) = write.reset {
                return Poll::Ready(Err(StreamError::Stopped(code).into()));
            }
            if let Some(failure) = ended {
                return Poll::Ready(Err(failure.io()));
            }
            if write.finished || write.dropped {
                return Poll::Ready(Ok(()));
            }
            remember_waker(&mut write.waker, cx.waker());
            Poll::Pending
        })
        .await
    }
}

impl AsyncWrite for Writer {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        input: &[u8],
    ) -> Poll<io::Result<usize>> {
        if input.is_empty() {
            return Poll::Ready(Ok(0));
        }
        let mut state = self.shared.state.lock().unwrap();
        let ended = state.ended.clone();
        let Some(write) = state
            .streams
            .get_mut(&self.id)
            .and_then(|stream| stream.write.as_mut())
        else {
            return Poll::Ready(Err(ended.map_or_else(broken_pipe, |failure| failure.io())));
        };
        if let Some(code) = write.reset {
            return Poll::Ready(Err(StreamError::Stopped(code).into()));
        }
        if let Some(failure) = ended {
            return Poll::Ready(Err(failure.io()));
        }
        if write.finish || write.dropped {
            return Poll::Ready(Err(broken_pipe()));
        }
        let amount = (SEND_BUFFER - write.buffer.len()).min(input.len());
        if amount == 0 {
            remember_waker(&mut write.waker, cx.waker());
            return Poll::Pending;
        }
        write.buffer.extend_from_slice(&input[..amount]);
        self.shared.writer.notify_one();
        Poll::Ready(Ok(amount))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let mut state = self.shared.state.lock().unwrap();
        let ended = state.ended.clone();
        let Some(write) = state
            .streams
            .get_mut(&self.id)
            .and_then(|stream| stream.write.as_mut())
        else {
            return Poll::Ready(if let Some(failure) = ended {
                Err(failure.io())
            } else if self.shutdown_requested {
                Ok(())
            } else {
                Err(broken_pipe())
            });
        };
        if let Some(code) = write.reset {
            return Poll::Ready(Err(StreamError::Stopped(code).into()));
        }
        if let Some(failure) = ended {
            return Poll::Ready(Err(failure.io()));
        }
        if write.dropped {
            return Poll::Ready(Err(broken_pipe()));
        }
        if write.buffer.is_empty() && !write.in_flight {
            return Poll::Ready(Ok(()));
        }
        remember_waker(&mut write.waker, cx.waker());
        Poll::Pending
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let Writer {
            shared,
            id,
            shutdown_requested,
        } = self.get_mut();
        let mut state = shared.state.lock().unwrap();
        let ended = state.ended.clone();
        let Some(write) = state
            .streams
            .get_mut(id)
            .and_then(|stream| stream.write.as_mut())
        else {
            return Poll::Ready(if let Some(failure) = ended {
                Err(failure.io())
            } else if *shutdown_requested {
                Ok(())
            } else {
                Err(broken_pipe())
            });
        };
        if let Some(code) = write.reset {
            return Poll::Ready(Err(StreamError::Stopped(code).into()));
        }
        if let Some(failure) = ended {
            return Poll::Ready(Err(failure.io()));
        }
        if write.dropped {
            return Poll::Ready(Err(broken_pipe()));
        }
        if write.finished {
            return Poll::Ready(Ok(()));
        }
        write.finish = true;
        *shutdown_requested = true;
        remember_waker(&mut write.waker, cx.waker());
        shared.writer.notify_one();
        Poll::Pending
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        self.close(None);
    }
}

fn broken_pipe() -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, "relay stream is closed")
}
