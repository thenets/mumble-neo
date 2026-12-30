# Parity of the Rust server with the Go reference

What the Rust server (`core/neo-server`, binary `mumble-neo`) does compared
with the Go server, area by area, following `inventory.md`. Every "ported"
row names the run that shows it; a row with nothing to point at says so.
The differences are described in full in `server.md` and `classic.md`; the
tables link there instead of repeating them.

Kinds of evidence:

- **Rust tests**: `cd core && cargo test -p neo-server` (unit tests in
  `src/**`, integration tests in `tests/*.rs`; the `*_bin.rs` files and a few
  in `session.rs` start the built binary).
- **Go suite vs Rust**: Go's `server/test/integration` with
  `NEO_SERVER_BIN=<rust binary>` (see `server.md`, "The Go integration suite
  against a binary"): 49 tests, 45 pass, 4 skip, 0 fail. The 4 skips read Go
  internals of the video relay (`TestCameraGrid`, `TestCameraViewerCap`,
  `TestScreenShareLayers`, `TestScreenShareSharerLeaves`); in-process on Go
  the same suite is 49 of 49. CI runs both: `rust-core` against the release
  binary, `ci.yaml`'s Go job in-process under `-race`; locally `make
  go-integration` (with `NEO_SERVER_BIN` for a binary).
- **Cross-implementation data**: `scripts/rust-port/store-roundtrip.sh`
  (`neo.db`) and `scripts/rust-port/acme-cache-roundtrip.sh` (the ACME
  cache), run by `rust-core`. Their Rust halves (`tests/cross_impl.rs`,
  `a_cache_written_by_go_is_served`) skip under a plain `cargo test`.
- **Browser vs Rust**: a `web/integration/run.sh` suite (real Chromium, the
  web client the binary embeds) with `NEO_SERVER_BIN=<rust binary>`; results
  in "Browser suites against the Rust binary" below.
- **Classic cross test**: `server/internal/mumble/classictest`
  `TestServerBinaryClassic` with `NEO_SERVER_BIN=<rust binary>`
  (`classic.md`, "The cross test").

## Browser suites against the Rust binary

Run one at a time on a release build (`cargo build --release -p
neo-server`), `NEO_SERVER_BIN` set, `-mumble-classic=false` from `run.sh`.
"ok" is the number of checks; no suite has an expected failure (XFAIL) left.

| Suite | Rust | Go (same harness) | Notes |
| --- | --- | --- | --- |
| `admin-e2e` | PASS, 15 ok, 0 XFAIL | PASS, 15 ok | The "unimplemented on this server" XFAIL path is removed: every step passes on both, so it is a plain check now. |
| `admin-settings-e2e` | PASS, 45 ok | not run | |
| `server-status-e2e` | PASS, 16 ok | PASS, 16 ok | Historical baseline. See the status checks below for backend labels and live counters. |
| `transfers-e2e` | PASS, 22 ok | not run | `-max-attachment-bytes 1048576`. |
| `avatar-e2e` | PASS, 9 ok | not run | |
| `reconnect-e2e` | PASS, 34 ok | not run | |
| voice (default suite) | PASS, 43 ok | not run | Run twice. |
| `camera-e2e` | PASS, 89 ok | not run | |
| `screenshare-e2e` | PASS, 88 ok | PASS | Failed 84/4 before the shutdown fix (see "Recovery"). One later run failed 87/1 on the relay viewer's draw jitter (11.9 ms, a client timing check; the arrival was even) and passed on the next run. |
| `join-test.mjs` | PASS, 48 ok | not run | |
| `e2e.mjs` | PASS, 5 of 5 (10 ok) | PASS | Failed 3 of 5 ("Attachment unavailable") before the blob fetch fix (see "Blobs"). |

Run again on the final release binary (after the shutdown-order and fetch
fixes, `.gate/inventory-verify/evidence/`): `e2e.mjs` 3 of 3 (10 ok each,
the pasted image reaching the other browser every time), `admin-e2e` 15
ok with no XFAIL, `server-status-e2e` 17 ok, `join-test.mjs` 48 ok,
`transfers-e2e` 22 ok, `screenshare-e2e` 88 ok; the Go integration suite
against the same binary 45 pass, 4 skip, 0 fail (158 s, serial).

Not run against the Rust binary in this step: `relay-e2e`, the speaker and
Mumble desktop suites, `screenshare-net`, the native client suites, and the
lab and fake-engine suites.

## Binaries, flags and environment

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| `cmd/mumble-neo`: every flag, its default, `MUMBLE_NEO_<NAME>`, Go's `flag` parsing, usage text, exit 2 on a flag error, exit 1 on validation | ported | `tests/cli_usage.rs` `usage_matches_the_go_fixture`; `cli::tests` `every_go_flag_has_the_same_default_and_env_name`, `the_command_line_parses_as_gos_flag_package`, `a_flag_error_prints_the_usage_and_exits_2`, `the_environment_is_read_like_go`, `validation_reports_every_problem_with_exit_1` | none (`server.md`, "Flags and environment") |
| No flag parsed and then ignored | ported | each of the 80 flags of `cli::FLAGS` is either a field of `cli::Args` read by `main.rs` or set by `config::Config::set_flag` and read by the state, session, video, voice, classic or store code (checked flag by flag against the source in this step; `-welcome-text-file` through `Config::welcome_text`) | none |
| Production defaults and the image's environment (`MUMBLE_NEO_LISTEN=0.0.0.0:8443`, `MUMBLE_NEO_DATA_DIR=/data`, classic on, `-healthcheck`) | ported | `every_go_flag_has_the_same_default_and_env_name`, `the_environment_is_read_like_go`, `health_target_like_go`, and `make image-test` against the Rust image | see the [Rust release gate](release-gate.md) |
| `-healthcheck` probe | ported | `cli::tests` `health_target_like_go`; the TLS round trip of the server and the probe (`server.md`, "Tests") | none |
| Logging (slog text/JSON, levels) | ported | `the_log_level_and_format_are_gos`, `debug_shows_the_classic_gateways_debug_lines` | times in UTC, the `urls` attribute (`server.md`, "Flags and environment") |
| `cmd/netimpair` | not ported | — | a test proxy, not a server; the Go one is used against either server |
| `cmd/libneo` | not ported | — | native client library, out of scope |

## Offline administration (`mumble-neo admin …`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| `admin` grant, users, channel and settings actions on `-data-dir` | ported | `tests/admin_bin.rs` `grant_users_channel_and_settings_run_offline_on_the_data_dir`, `admin_paths_are_cleaned_like_go` | none (`server.md`, "Offline administration") |
| The paths `admin` prints (the directory as given, the file as `filepath.Join` cleans it) | ported | `admin_paths_are_cleaned_like_go`; in this step the Go and Rust release binaries run side by side (`admin channel x -data-dir .//data/.`, `admin users` with no `-data-dir`) printed the same lines with exit 1 | none |

## TLS, certificates, ACME, HTTP/1.1 and HTTP/2 (`app`, `certs`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Development certificate in `<data>/tls`, short-lived QUIC certificates with hashes in `info` | ported | `tls_bin.rs` `the_development_certificate_lives_in_data_tls_like_go`; `quic_bin.rs` `info_announces_the_quic_certificates_and_a_client_can_pin_them` | none |
| `-tls-cert`/`-tls-key`, reloaded on SIGHUP, a bad reload kept | ported | `tls_bin.rs` `certificate_files_serve_both_listeners_and_sighup_reloads_them`; `tests/tls.rs` | none |
| ACME (TLS-ALPN-01), Go's cache read | ported | `tests/acme.rs` `a_cache_written_by_go_is_served`, `a_failed_issuance_is_retried_and_logged`, `the_options_are_checked` | issued at start, not at the first handshake (`server.md`, "TLS, HTTP/2 and HTTP/3") |
| HTTP/1.1 and HTTP/2 like `net/http` (keep-alive, 431/400, header timeout, 250 streams) | ported | `tests/tls.rs` (5) | none |
| Plain HTTP on loopback only | ported | `tls_bin.rs` `plain_http_listens_on_loopback_only` | none |

## Web side (`web`, `server/web`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Embedded SPA, `/healthz`, `/api/v1/info`, build id, security headers, gzip, Alt-Svc | ported | `web::tests` (Go's `handler_test.go` cases); the web parity command 94/94 (`server.md`, "The web parity command"); every browser suite above loads the app from the Rust binary | none |

## HTTP/3, WebTransport and the edge checks (`transport`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| HTTP/3 + WebTransport on the HTTPS port, CONNECT refusals 403/429/503 with Go's bodies | ported | `tests/h3.rs` (3), `tests/quic.rs` (15); Go suite vs Rust: every QUIC test | WebTransport wire details the Go suite found and that were fixed (`server.md`, "WebTransport wire details the Go suite found") |
| Origin policy before the upgrade | ported | `origin_policy_is_enforced_before_the_upgrade`, `quic_bin.rs` `the_origin_flags_decide_who_may_open_a_session`, `relay_bin.rs` `the_origin_flags_apply_to_the_relay_too` | none |
| Stream and datagram framing, close codes (`wire`) | ported | `matches_shared_wire_fixtures`, `server_end_refuses_wrong_stream_numbers_and_a_101st_stream`, `bad_stream_kinds_are_reset_and_stream_order_is_enforced`, `a_datagram_over_1200_bytes_is_dropped_and_the_session_goes_on` | none |

## WebSocket relay (`transport/relaymux`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Relay fallback multiplexing streams and datagrams, advertised in `info` | ported | `tests/relay.rs` (21), `relay_bin.rs` `info_advertises_the_relay_and_a_client_reaches_the_server_over_it`; Go suite vs Rust: the 10 `TestRelay*` tests | none |
| 1009 on a message over 70000 bytes, write timeout | ported | `a_message_over_70000_bytes_closes_the_websocket_with_1009_like_go`, `a_peer_that_stops_reading_is_dropped_after_the_write_timeout` | none |
| Forwarded address behind trusted proxies | ported | Go suite vs Rust `TestRelayBanByForwardedAddress`, `TestRelaySpoofedForwardedForIgnored`, `TestRelayThroughProxy`, `TestRelayBehindHostRewritingProxy`; `a_bad_trusted_proxies_value_stops_the_start_with_exit_2` | none |

## Admission and rate limits (`transport`, `ratelimit`, `session`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Per-IP connect rate (429), unauthenticated cap (503), one count for both transports | ported | `per_ip_rate_limit_answers_429`, `unauthenticated_sessions_are_capped_until_they_authenticate`, `webtransport_and_the_relay_count_against_the_same_cap_and_rate`; Go suite vs Rust `TestRelayRefusals` | none |
| Per-session buckets (text, flood, ping, voice targets, user queries) | ported | `text_is_rate_limited_per_session_and_the_flood_bucket_covers_the_rest`, `ping_voice_targets_and_user_queries_have_their_own_buckets`, `rate_limited_requests_do_not_keep_a_session_alive_on_either_transport` | none |
| Plugin data bucket of its own | ported | `plugin_data_has_its_own_rate_bucket_over_webtransport_like_go` (port of Go's `TestPluginDataOverQUIC`) | none |
| Max users, a replacement not counted, the server password, admin fingerprints | ported | `the_server_is_full_at_max_users_and_a_replacement_does_not_count`, `at_capacity_a_replacement_is_admitted_and_everyone_else_is_told_why`, `the_server_password_is_required_of_guests`, `an_admin_fingerprint_is_a_superuser_and_cannot_be_banned` | none |

## Identity and the handshake (`identity`, `session`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Transcript, fingerprint, ECDSA P-256 verification, authority normalisation | ported | `tests/identity.rs` (6) `the_transcript_and_the_fingerprint_are_gos`, `webcrypto_signatures_verify_and_any_change_is_refused`, `malformed_signatures_are_refused_like_gos`, `the_authority_is_normalised_like_gos` | none |
| Hello / Authenticate steps, timeouts, protocol errors | ported | `a_bad_signature_is_rejected_and_nothing_joins`, `the_wrong_protocol_version_is_rejected_at_hello`, `a_silent_client_is_timed_out_at_each_step`, `a_first_message_that_is_not_hello_closes_with_a_protocol_error` | none |

## Join snapshot (`state`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| `ServerConfig`, channels parents first, users, `ServerSync` last; versions 0 before `ServerSync`, strictly increasing deltas after | ported | `the_snapshot_is_ordered_full_and_versioned_like_go` (port of Go's `TestSnapshotOrderAndVersions`, plus every field a late joiner sees: self mute/deaf independent as in Go, mute/deaf/suppress, recording, priority speaker, plugin identity, comment, avatar hash, fingerprint, e2ee key, screen share; the limits in `ServerConfig`); Go suite vs Rust `TestJoinSyncRoster`; browser `join-test.mjs` | none |

## Sessions and state (`session`, `state`, `acl`, `model`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Channels, moves, temporary channels, text messages | ported | `tests/session.rs`; Go suite vs Rust `TestChannelMoves`, `TestTextMessages`, `TestTemporaryChannelLifecycle`, `TestChannelsPersistAcrossRestart`; browser voice suite, `e2e.mjs` | none |
| ACL engine and ACL editing | ported | `acl::tests`; `acl_set_input_is_checked_like_go_and_a_refusal_changes_nothing`, `acl_set_resolves_its_user_ids_with_one_batched_query`; browser `admin-e2e` | none |
| Accounts, link codes, bans, kicks, moderation | ported | `kicks_need_kick_or_ban_and_spare_protected_superusers`, `a_moderator_cannot_ban_a_superuser_but_may_keep_an_older_entry`, `kick_banning_a_registered_user_bans_every_key_and_drops_its_link_codes`, `user_list_get_counts_keys_with_one_query`; `tests/names.rs` (5); browser `admin-e2e` | ban `start_unix` saturates; RE2 `\w` (`server.md`, "Sessions, authentication and state") |
| Server settings at runtime | ported | `stored_settings_win_at_start_and_one_that_no_longer_fits_is_ignored_and_kept`; Go suite vs Rust `TestServerSettings`, `TestClassicServerSettings`; browser `admin-settings-e2e` | none |
| User stats | ported | `the_status_counts_real_traffic_per_session_and_kind` | the client address is always the transport's (`server.md`) |
| Control frame and name limits | ported | `a_control_frame_over_256_kib_closes_the_session_with_3`, `an_empty_message_and_garbage_are_protocol_errors`, `control_characters_are_stripped_and_the_name_is_cut_to_64` | none |
| A request kind the server does not know: `UNIMPLEMENTED` | ported | browser `admin-e2e` (no step answers it any more) | none |

## Plugin data (`state`, `session`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| `PluginDataTransmission` to the listed sessions once, sender, unknown and non-receivers skipped, `req`/`state_version` 0, murmur's limits (id 100, data 1000, 128... receivers per Go's config) answered `INVALID_ARGUMENT` | ported | `plugin_data_goes_to_listed_sessions_within_murmurs_limits_like_go` (port of Go's `TestPluginData`), `plugin_data_reaches_the_listed_sessions_once` | none |
| Its own rate bucket, separate from ping and text | ported | `plugin_data_has_its_own_rate_bucket_over_webtransport_like_go` (port of `TestPluginDataOverQUIC`) | none |

## Blobs: avatars, comments, descriptions, attachments (`session`, `state`, `store`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Fetch and upload streams, Go's checks, codes and order, limits, GC | ported | `tests/blobs.rs` (18), `store.rs` `blob_uploads_respect_the_limits_and_publish`; Go suite vs Rust `TestRelayBlobs`; browser `avatar-e2e`, `transfers-e2e`, `e2e.mjs` | none |
| A fetch leaves the client's send side open | ported in this step | `a_fetch_leaves_the_clients_send_side_open_over_webtransport`, `_over_the_relay`; browser `e2e.mjs` 5 of 5 | was a bug: dropping the read side made quinn send STOP_SENDING and Chromium's `writer.close()` reject (`server.md`, "Blob streams") |

## Voice (`voice`, `opus`) and E2EE relaying (`e2ee`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Routing: channel, links, listen, whisper to user, shout, loopback, deafened recipient, self-muted sender, fallback stream | ported | `voice::tests`, `tests/session.rs`; Go suite vs Rust the 9 `TestVoice*` tests; browser voice suite (43 ok) | none |
| E2EE frames relayed opaque, rekey | ported | Go suite vs Rust `TestE2eeVoiceThroughServer`, `TestE2eeClientRekeyThroughServer` | none |
| Lossy, reordered and cut links | ported | Go suite vs Rust `TestLossyLink`, `TestReorderRecoverableBySeq`, `TestCutTimesOut`, `TestCutRestoreKeepsSession`; browser `reconnect-e2e` | none |

## Video: screen share and camera (`video`, `vp9`, `transcode`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Share and camera relay, layers, caps, viewers leaving, limits | ported | `video::tests`, `tests/session.rs`, `relay_bin.rs` `the_screen_share_camera_and_share_audio_limits_are_flags_like_go`; `server/test/parity` `TestMediaBinary` against both server binaries (local runs only: it needs FFmpeg and holds frame timings, so no CI job or gate suite runs it; `cd server && NEO_SERVER_BIN=<binary> go test -count=1 -run TestMediaBinary ./test/parity/`); browser `camera-e2e` and `screenshare-e2e` | `TestMediaBinary` observes decoded video over impaired links, cap changes, disconnects and stream resets, a 12-camera grid, and FFmpeg process cleanup. The older Go tests that inspect relay internals still require an in-process Go server. |
| VP9 frame validation | ported | `vp9` unit tests (Go's golden vectors) | none |
| Transcoded layer through ffmpeg | ported | `video::tests` (Go's `TestTranscodedLayer`, `TestTranscodeCap`, `TestTranscodeInvalidOutput`), `a_real_ffmpeg_is_probed_like_go`; Go suite vs Rust `TestScreenShareTranscodedLayer` | ffmpeg starts and stops on blocking threads; on Linux spawned from one thread (`server.md`) |

## Status monitor (`monitor`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Status window: sessions, traffic per kind, voice, video, transcode, rate limits, log tail, performance | ported | `monitor::tests`, `the_status_counts_real_traffic_per_session_and_kind`, `the_status_reports_the_uplink_bandwidth_flag`, `the_status_needs_write_in_root_and_counts_what_is_connected`, `the_status_lists_live_shares_and_cameras_with_their_viewers`; Chromium `server-status-e2e` passed 24 checks each on Go and Rust using the full production Vite bundle served via `-web-dir` (the table above counts 16, a run before the backend and live-counter checks were added) | heap and runtime bytes, `goroutines` = threads, GC 0, actor queue 0 (no actor), macOS load, the overview from the state, the store check thread (`server.md`) |
| A viewer's bandwidth estimate in the status (`estimate_bits`) | ported | `the_status_shows_a_viewers_bandwidth_estimate` (added in this step: 0 before any estimate, then 1.5 to 2.5 Mbit/s through `ServerStatusGet` for a viewer whose link takes 2 Mbit/s), `a_backlogged_viewer_is_estimated_at_its_links_rate`, `the_estimate_counts_only_writes_behind_a_full_window`, `a_fresh_estimate_holds_an_up_step_back` | on loopback the send window never fills, so a real session there reads 0, as on Go |
| Bridged classic sessions in the status and `UserStats` | ported | classic cross test `admin_status_shows_the_bridged_classic_sessions` (added in this step; real classic clients, a neo admin; PASS on Go and Rust: each bridged session is listed with traffic in and out above zero; the byte counts are logged, not compared between the two); `the_status_counts_sessions_by_transport`, `a_bridged_admin_may_not_change_settings_or_read_the_status`, `user_stats_carry_each_sessions_transport` | none |

## Store (`store`, `store/sqlite`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| SQLite `<data>/neo.db`, Go's schema and migrations, the storetest contract | ported | `tests/store.rs` (15) `an_upgraded_database_has_the_schema_of_a_fresh_go_one`, `every_fixture_upgrades_to_the_latest_schema`, `users_keys_and_names_follow_the_go_contract`, `channels_links_and_acls_follow_the_go_contract`, `bans_config_and_guest_avatars_follow_the_go_contract`; `tests/parity.rs` (9, Go-written databases); `restart.rs` (3) | see `storage.md` |

## Classic Mumble gateway (`mumble/*`, `opusnorm`)

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Classic clients over TLS + UDP (OCB2-AES128), legacy UDP format, TCP tunnel, server browser ping, bridged as neo sessions, Opus normalisation | ported | Classic cross test vs Rust: PASS, 14 of 14 subtests (and 14 of 14 vs Go); Go suite vs Rust the 9 `TestClassic*` tests; `tests/classic_bin.rs` (4); the module tests listed in `classic.md` | in-server pipe, HTML fragment parser, writer queue, no SNI resolver, one Opus SNR threshold (`classic.md`, "How the gateway differs from Go") |

## Security

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| Origin, rate and admission checks, identity verification, permission checks before any body byte, protocol error closes | ported | the admission, identity and blob rows above; `another_users_avatar_can_only_be_cleared_even_by_an_admin`, `an_upload_the_state_refuses_is_answered_from_its_header_and_not_stored` | `server.md`, "Security and recovery" |
| Test knobs only when enabled | ported | `relay_bin.rs` `the_test_knobs_act_only_when_enabled` | Rust only (Go's suite reaches the same limits in-process) |

## Recovery and shutdown

| Go behaviour | Rust | Evidence | Differences |
| --- | --- | --- | --- |
| SIGINT/SIGTERM: every session closed with 205, no client hears the others removed first | ported in this step | `at_sigterm_no_client_hears_the_others_removed_before_its_own_close_like_go` (the binary, three clients); `shutdown_removes_every_session_with_205`; Go suite vs Rust `TestRelayShutdownClose`; browser `screenshare-e2e` step 4 (a restart with a viewer following the sharer) | was a bug: the state removed users while their connections were open, so a viewer dropped the sharer and did not follow it after the restart. The connections now close at the signal itself; classic users are not heard leaving by browsers at shutdown (in Go they can be, since its gateway stops first) (`server.md`, "Signals") |
| A signal during the start | ported | `tls_bin.rs` `a_sigterm_while_the_server_is_starting_ends_it_cleanly_like_go` (the binary held in its ffmpeg probe, SIGTERM there, exit 0) | none |
| Relay overload: a datagram over 1200 bytes dropped with the session kept, a WebSocket message over 70000 bytes closed with 1009, a peer that stops reading dropped after the write timeout | ported | `relay.rs` `a_datagram_over_1200_bytes_is_dropped_and_the_session_goes_on`, `a_message_over_70000_bytes_closes_the_websocket_with_1009_like_go`, `a_peer_that_stops_reading_is_dropped_after_the_write_timeout` (the server's relay code over a real WebSocket) | none |
| Account expiry | ported | `accounts_unused_for_the_retention_are_deleted_and_the_kept_ones_stay`, `an_account_retention_of_zero_never_deletes` (Go `TestAccountExpiry`, `TestAccountExpiryDisabled`), `durations_parse_like_go_and_the_retention_flags_are_checked`, `relay_bin.rs` `the_retention_flags_are_read_and_checked_like_go` | none |
| A crashed or dropped session removed at once; a panic with the state locked ends the process | ported | `a_session_whose_task_panics_is_removed_at_once_and_the_others_are_told`, `a_session_whose_transport_drops_abruptly_is_removed_at_once`, `a_panic_with_the_state_locked_ends_the_process_with_exit_code_2`; for classic connections `classic::tests` `a_classic_connection_whose_task_panics_is_removed_at_once`, `a_classic_connection_dropped_abruptly_is_removed_at_once` | none |
| Batched store lookups (one query per request, not one per item) | ported | `forwarded_attachments_are_checked_with_one_batched_query`, `acl_set_resolves_its_user_ids_with_one_batched_query`, `user_list_get_counts_keys_with_one_query` | none |
| Restart keeps accounts, channels, ACLs, bans, settings; account retention | ported | `a_restart_keeps_accounts_channels_acls_bans_and_settings_but_not_link_codes`, `accounts_unused_for_the_retention_are_deleted_and_the_kept_ones_stay`, `relay_bin.rs` `the_retention_flags_are_read_and_checked_like_go`; browser `reconnect-e2e` | none |

## Packages with nothing to port

`libneo`, `libneo/camera`, `libneo/lnpb` (native client core), `neoclient`
and `neotest` (Go test tooling; the Go suite drives the Rust binary through
them), `voiceprobe`, `opusprobe`, `mumble/classictest` (test helpers),
`netimpair`, `store/memstore`, `store/storetest` (the contract is ported as
`tests/store.rs`), and the generated `pb` packages (Rust uses `neo-proto`).
Also client or tooling code, not server: `e2ee/client` (the Go client side
of E2EE; the Rust client side is `core/neo-e2ee`), `neoclient/internal/fakeserver`,
and the `server/test` tools `mumble-e2e`, `shots` and `voicebench` (they
drive whichever server is running). The Go reference embeds the web build
from `server/internal/app/webassets` (`make go-server` copies `web/dist`
there); `server/web` is no longer imported by anything.

## Where the evidence of this step is

Local run summaries, not part of the tree, under `.gate/inventory-step/evidence/`:
`browser-<suite>.txt` for each browser suite above, `classic-rust.txt`,
`integration-rust.txt` (the Go suite against the Rust binary) and
`integration-go.txt` (the same suite in-process on Go).

The verification pass on the final code (a fresh target and Go cache) is
under `.gate/inventory-verify/evidence/`: `cargo-test-neo-server.txt` (the
whole Rust suite), `unit-estimate.txt` (the estimate through the status),
`classic-cross-go.txt` and `classic-cross-rust.txt` (14 subtests each),
`integration-go-suite-vs-rust.txt` (the Go suite against the final Rust
release binary), `admin-paths-go-vs-rust.txt`, and `browser-<suite>.txt`
for the browser suites run again on that binary.
