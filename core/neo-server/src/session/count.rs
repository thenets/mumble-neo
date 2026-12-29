//! Byte counting wrappers for the status window (Go: `session/count.go`,
//! [`crate::monitor::Counters`]): one atomic add per read or write, nothing
//! else changes.

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use crate::monitor::{Counters, Kind};
use crate::video::{BoxUniRead, BoxUniWrite, UniRead, UniWrite};

/// Counts what `r` reads as `kind`.
pub(super) struct CountRead<R> {
    pub r: R,
    pub ctr: Arc<Counters>,
    pub kind: Kind,
}

impl<R: AsyncRead + Unpin> AsyncRead for CountRead<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let p = Pin::new(&mut self.r).poll_read(cx, buf);
        let n = buf.filled().len() - before;
        self.ctr.add_in(self.kind, n);
        p
    }
}

impl UniRead for CountRead<BoxUniRead> {
    fn stop(&mut self, code: u32) {
        self.r.stop(code);
    }
}

/// Counts what `w` writes as `kind`.
pub(super) struct CountWrite<W> {
    pub w: W,
    pub ctr: Arc<Counters>,
    pub kind: Kind,
}

impl<W: AsyncWrite + Unpin> AsyncWrite for CountWrite<W> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let p = Pin::new(&mut self.w).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = p {
            self.ctr.add_out(self.kind, n);
        }
        p
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.w).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.w).poll_shutdown(cx)
    }
}

impl UniWrite for CountWrite<BoxUniWrite> {
    fn reset(&mut self, code: u32) {
        self.w.reset(code);
    }
}

/// The traffic kind of a share of kind `k`.
pub(super) fn video_kind(k: crate::video::Kind) -> Kind {
    match k {
        crate::video::Kind::Camera => Kind::CameraVideo,
        crate::video::Kind::Screen => Kind::ShareVideo,
    }
}
