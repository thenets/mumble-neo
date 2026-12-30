//! Answers one plain HTTP/3 request with the endpoint's handler (local
//! patch, see `crate::http`).

use super::streams::biremote::StreamBiRemoteH3;
use crate::http::HttpHandler;
use crate::http::HttpRequest;
use crate::http::MAX_DATA_FRAME;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use wtransport_proto::error::ErrorCode;
use wtransport_proto::frame::Frame;
use wtransport_proto::headers::Headers;
use wtransport_proto::ids::StatusCode;
use wtransport_proto::session::SessionResponse;

pub(crate) async fn serve(
    mut stream: StreamBiRemoteH3,
    headers: Headers,
    http: Arc<dyn HttpHandler>,
    remote: SocketAddr,
) {
    let fields: &HashMap<String, String> = headers.as_ref();
    let pseudo = |k: &str| fields.get(k).cloned().unwrap_or_default();
    let req = HttpRequest {
        method: pseudo(":method"),
        path: pseudo(":path"),
        authority: pseudo(":authority"),
        headers: fields
            .iter()
            .filter(|(k, _)| !k.starts_with(':'))
            .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
            .collect(),
        remote,
    };
    let resp = http.handle(&req);

    let code = StatusCode::try_from(resp.status)
        .unwrap_or_else(|_| StatusCode::try_from(500u16).expect("500 is a status"));
    let mut fields: Vec<(String, String)> = Vec::new();
    for (k, v) in resp.headers {
        let k = k.to_ascii_lowercase();
        match fields.iter_mut().find(|(n, _)| *n == k) {
            Some((_, old)) => {
                old.push_str(", ");
                old.push_str(&v);
            }
            None => fields.push((k, v)),
        }
    }
    let mut response = SessionResponse::with_status_code(code);
    for (k, v) in fields {
        response.add(k, v);
    }
    if stream
        .write_frame(response.headers().generate_frame())
        .await
        .is_err()
    {
        return;
    }
    for chunk in resp.body.chunks(MAX_DATA_FRAME) {
        if stream
            .write_frame(Frame::new_data(chunk.into()))
            .await
            .is_err()
        {
            return;
        }
    }
    stream.finish().await;
    // The request body, if any, is not read.
    let _ = stream.stop(ErrorCode::NoError.to_code());
}
