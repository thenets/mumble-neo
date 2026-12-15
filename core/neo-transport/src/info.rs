use std::net::Ipv6Addr;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use url::Url;

use crate::Error;

#[derive(Debug, Clone)]
pub struct ServerInfo {
    pub name: String,
    pub version: String,
    pub protocol: u32,
    pub webtransport_url: Url,
    pub cert_hashes: Vec<[u8; 32]>,
    pub relay_url: Option<Url>,
    pub password_required: bool,
    pub max_users: u32,
    pub cert_not_after: Option<String>,
}

pub fn info_url(address: &str) -> Result<Url, Error> {
    let address = address.trim();
    if address.is_empty() {
        return Err(Error::InvalidAddress(address.into()));
    }
    let mut url = if address.contains("://") {
        Url::parse(address)
    } else if address.parse::<Ipv6Addr>().is_ok() {
        Url::parse(&format!("https://[{address}]"))
    } else {
        Url::parse(&format!("https://{address}"))
    }
    .map_err(|_| Error::InvalidAddress(address.into()))?;
    if !valid(&url, "https") {
        return Err(Error::InvalidAddress(address.into()));
    }
    url.set_path("/api/v1/info");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

pub fn parse_server_info(body: &[u8], info_url: &Url) -> Result<ServerInfo, Error> {
    let raw: RawInfo =
        serde_json::from_slice(body).map_err(|err| Error::InvalidInfo(err.to_string()))?;
    if raw.protocol != 1 {
        return Err(Error::ProtocolVersion(raw.protocol));
    }
    let webtransport_url = Url::parse(&raw.webtransport.url)
        .ok()
        .filter(|url| valid(url, "https"))
        .ok_or_else(|| Error::InvalidInfo("webtransport.url must be HTTPS".into()))?;
    let mut cert_hashes = Vec::with_capacity(raw.webtransport.cert_hashes.len());
    for hash in raw.webtransport.cert_hashes {
        let mut output = [0; 33];
        let decoded = STANDARD
            .decode_slice(&hash, &mut output)
            .map_err(|_| Error::InvalidInfo("invalid WebTransport certificate hash".into()))?;
        if decoded != 32 {
            return Err(Error::InvalidInfo(
                "WebTransport certificate hash must be 32 bytes".into(),
            ));
        }
        let mut fingerprint = [0; 32];
        fingerprint.copy_from_slice(&output[..32]);
        cert_hashes.push(fingerprint);
    }
    Ok(ServerInfo {
        name: raw.name,
        version: raw.version,
        protocol: raw.protocol,
        webtransport_url,
        cert_hashes,
        relay_url: raw
            .relay
            .and_then(|relay| resolve_relay(info_url, &relay.url)),
        password_required: raw.password_required,
        max_users: raw.max_users,
        cert_not_after: raw.webtransport.cert_not_after,
    })
}

fn resolve_relay(info_url: &Url, advertised: &str) -> Option<Url> {
    if advertised.is_empty() {
        return None;
    }
    let mut url = info_url.join(advertised).ok()?;
    if url.scheme() == "https" {
        url.set_scheme("wss").ok()?;
    }
    if !valid(&url, "wss") {
        return None;
    }
    url.set_fragment(None);
    Some(url)
}

fn valid(url: &Url, scheme: &str) -> bool {
    url.scheme() == scheme
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.port() != Some(0)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawInfo {
    name: String,
    version: String,
    protocol: u32,
    #[serde(rename = "webtransport")]
    webtransport: RawWebTransport,
    relay: Option<RawRelay>,
    #[serde(default)]
    password_required: bool,
    #[serde(default)]
    max_users: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawWebTransport {
    url: String,
    #[serde(default)]
    cert_hashes: Vec<String>,
    cert_not_after: Option<String>,
}

#[derive(Deserialize)]
struct RawRelay {
    #[serde(default)]
    url: String,
}
