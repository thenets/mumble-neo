#![cfg(feature = "native")]

use std::time::Duration;
use tokio::{
    io::{AsyncWriteExt, copy_bidirectional},
    net::{TcpListener, TcpStream},
};

use neo_transport::{
    CONTROL_STREAM, DialMode, DialOptions, Error, Transport, dial, read_message, write_message,
};

/// Run against a development mumble-neo server with its self-signed HTTPS certificate.
#[tokio::test]
#[ignore = "requires NEO_TEST_SERVER pointing at a development server with an untrusted HTTPS certificate"]
async fn opens_both_real_server_paths() {
    let address = std::env::var("NEO_TEST_SERVER").expect("NEO_TEST_SERVER=host:port");
    let options = DialOptions::default();
    let pin = match dial(&address, &options).await {
        Err(Error::UntrustedCertificate {
            sha256,
            pin_mismatch: false,
            ..
        }) => sha256,
        Err(other) => panic!("expected discovery to report an untrusted certificate: {other}"),
        Ok(_) => panic!("expected an untrusted server"),
    };
    let mismatched = DialOptions {
        pinned_cert_sha256: vec![[0; 32]],
        ..options.clone()
    };
    assert!(matches!(
        dial(&address, &mismatched).await,
        Err(Error::UntrustedCertificate {
            pin_mismatch: true,
            ..
        })
    ));
    for mode in [DialMode::Relay, DialMode::WebTransport, DialMode::Auto] {
        let options = DialOptions {
            mode,
            pinned_cert_sha256: vec![pin],
            ..options.clone()
        };
        let dialed = dial(&address, &options)
            .await
            .unwrap_or_else(|error| panic!("{mode:?}: {error}"));
        assert_eq!(dialed.info.protocol, 1);
        let expected = if mode == DialMode::Relay {
            Transport::Relay
        } else {
            Transport::WebTransport
        };
        assert_eq!(dialed.session.transport(), expected);
        let (mut send, mut receive) = dialed.session.open_bi(CONTROL_STREAM).await.unwrap();
        // ClientMessage req=1, hello { proto_major=2 }.
        write_message(&mut send, &[0x08, 0x01, 0x52, 0x02, 0x08, 0x02])
            .await
            .unwrap();
        send.flush().await.unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), read_message(&mut receive))
            .await
            .unwrap()
            .unwrap();
        // Handshake replies are unsolicited. The envelope starts with server_hello (field 10).
        assert_eq!(response.first(), Some(&0x52), "{mode:?}: {response:?}");
        assert!(response.len() > 48);
        dialed.session.close(0, "test complete");

        let denied = dial(&address, &options).await.unwrap();
        let (mut writer, _reader) = denied.session.open_bi(1).await.unwrap();
        writer.flush().await.unwrap();
        let closed = tokio::time::timeout(Duration::from_secs(5), denied.session.closed())
            .await
            .expect("Go server did not close a session that skipped the control stream");
        assert!(
            matches!(
                &closed,
                Error::Closed { code: 1, reason }
                    if reason == "first stream must be the control stream"
            ),
            "{mode:?}: {closed}"
        );
    }

    let tcp_only = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let proxy_address = tcp_only.local_addr().unwrap();
    let proxy = tokio::spawn(async move {
        while let Ok((mut inbound, _)) = tcp_only.accept().await {
            let address = address.clone();
            tokio::spawn(async move {
                if let Ok(mut upstream) = TcpStream::connect(address).await {
                    let _ = copy_bidirectional(&mut inbound, &mut upstream).await;
                }
            });
        }
    });
    let fallback = dial(
        &proxy_address.to_string(),
        &DialOptions {
            relay_delay: Duration::from_millis(50),
            pinned_cert_sha256: vec![pin],
            ..options
        },
    )
    .await;
    proxy.abort();
    let fallback = fallback.unwrap();
    assert_eq!(fallback.session.transport(), Transport::Relay);
    assert!(fallback.fallback_reason.is_some());
    fallback.session.close(0, "test complete");
}
