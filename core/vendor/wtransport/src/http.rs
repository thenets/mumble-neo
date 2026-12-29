//! Plain HTTP/3 requests on a server endpoint (local patch, see PATCH.md).
//!
//! Upstream `wtransport` stops every request stream that is not a WebTransport
//! `CONNECT`. With a handler set ([`Endpoint::set_http_handler`]), such a
//! request (a `GET` of a page or an API, as a browser sends after following
//! `Alt-Svc: h3`) is answered instead: the handler gets the request's header
//! fields and returns a status, header fields and a body, written back as one
//! HEADERS frame and DATA frames, then the stream is finished. Request bodies
//! are not read (the receiving side is stopped with `H3_NO_ERROR`).
//!
//! [`Endpoint::set_http_handler`]: crate::Endpoint::set_http_handler

use std::collections::HashMap;
use std::net::SocketAddr;

/// One plain HTTP/3 request.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    /// `:method`.
    pub method: String,
    /// `:path` (with the query).
    pub path: String,
    /// `:authority`.
    pub authority: String,
    /// Every other header field, lower case names.
    pub headers: HashMap<String, String>,
    /// The client's UDP address.
    pub remote: SocketAddr,
}

/// The answer to an [`HttpRequest`].
#[derive(Debug, Clone)]
pub struct HttpResponse {
    /// `:status`.
    pub status: u16,
    /// Header fields; names are sent lower case, a repeated name is joined
    /// with `, ` (HTTP/3 header fields here are a map).
    pub headers: Vec<(String, String)>,
    /// The body, sent as DATA frames (empty: none).
    pub body: Vec<u8>,
}

/// Answers plain HTTP/3 requests. Called on a task of its own per request.
pub trait HttpHandler: Send + Sync + 'static {
    /// The response to `req`.
    fn handle(&self, req: &HttpRequest) -> HttpResponse;
}

/// The largest DATA frame written.
pub(crate) const MAX_DATA_FRAME: usize = 16 * 1024;
