use crate::{abi, net};

#[derive(Debug)]
pub(crate) struct Failure {
    code: &'static str,
    detail: String,
    fatal: bool,
    close: u32,
    until: i64,
    cert: Option<Box<abi::UntrustedCert>>,
}
impl Failure {
    pub fn new(code: &'static str, detail: impl Into<String>, fatal: bool) -> Self {
        Self {
            code,
            detail: detail.into(),
            fatal,
            close: 0,
            until: 0,
            cert: None,
        }
    }
    pub fn protocol(message: &str) -> Self {
        Self::new("protocol-error", message, false)
    }
    pub fn closed(close: u32, detail: String, until: i64) -> Self {
        let code = match close {
            101 => "protocol-mismatch",
            102 => "name-invalid",
            103 => "wrong-password",
            104 => "name-taken",
            105 => "server-full",
            106 | 202 => "banned",
            107 => "identity-rejected",
            109 => "rate-limited",
            110 => "registered-only",
            111 => "invalid-link-code",
            201 => "kicked",
            204 => "session-replaced",
            4 => "unimplemented",
            1 | 3 | 100..=199 | 207 => "protocol-error",
            _ => "closed",
        };
        let fatal = matches!(close,4|100..=104|106|107|110..=199|201|202|204);
        Self {
            close,
            until,
            ..Self::new(
                code,
                if detail.is_empty() {
                    code.to_owned()
                } else {
                    detail
                },
                fatal,
            )
        }
    }
    pub fn apply(self, status: &mut abi::Status) {
        status.error = self.detail;
        status.error_code = self.code.into();
        status.fatal = self.fatal;
        status.close_code = self.close;
        status.ban_expires_unix = self.until;
        status.untrusted_cert = self.cert.map(|cert| *cert);
        status.session = 0;
    }
}
impl From<net::Error> for Failure {
    fn from(error: net::Error) -> Self {
        let detail = error.to_string();
        match error {
            net::Error::UntrustedCertificate {
                der,
                sha256,
                reason,
                pin_mismatch,
            } => Self {
                cert: Some(Box::new(abi::UntrustedCert {
                    der: der.to_vec(),
                    sha256: sha256.to_vec(),
                    reason,
                    pin_mismatch,
                    ..certificate_details(&der)
                })),
                ..Self::new("untrusted-cert", detail, true)
            },
            net::Error::Closed { code, reason } => Self::closed(code, reason, 0),
            net::Error::ProtocolVersion(_) => Self::new("protocol-mismatch", detail, true),
            net::Error::InvalidAddress(_) | net::Error::NoRelay => {
                Self::new("unreachable", detail, true)
            }
            net::Error::InvalidInfo(_) | net::Error::Protocol(_) => Self::protocol(&detail),
            _ => Self::new("unreachable", detail, false),
        }
    }
}

// Display-only fields. Trust decisions are made by the transport before this point.
fn certificate_details(_der: &[u8]) -> abi::UntrustedCert {
    #[cfg(feature = "native")]
    if let Ok((_, leaf)) = x509_parser::parse_x509_certificate(_der) {
        use std::net::{Ipv4Addr, Ipv6Addr};
        use x509_parser::extensions::GeneralName;
        let mut details = abi::UntrustedCert {
            subject: leaf
                .subject()
                .iter_common_name()
                .find_map(|cn| cn.as_str().ok())
                .unwrap_or_default()
                .to_owned(),
            not_after_unix: leaf.validity().not_after.timestamp(),
            ..Default::default()
        };
        if let Ok(Some(san)) = leaf.subject_alternative_name() {
            for name in &san.value.general_names {
                match name {
                    GeneralName::DNSName(dns) => details.dns_names.push(dns.to_string()),
                    GeneralName::IPAddress(bytes) => {
                        if let Ok(addr) = <[u8; 4]>::try_from(*bytes) {
                            details.ip_addresses.push(Ipv4Addr::from(addr).to_string());
                        } else if let Ok(addr) = <[u8; 16]>::try_from(*bytes) {
                            details.ip_addresses.push(Ipv6Addr::from(addr).to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        return details;
    }
    abi::UntrustedCert::default()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replacing_or_banning_a_session_is_terminal() {
        for code in [103, 106, 201, 202, 204] {
            assert!(Failure::closed(code, String::new(), 0).fatal)
        }
        for code in [105, 108, 109, 203, 205, 206] {
            assert!(!Failure::closed(code, String::new(), 0).fatal)
        }
    }
}
