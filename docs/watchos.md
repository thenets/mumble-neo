# Mumble Neo on Apple Watch

The companion build embeds a watchOS 11+ voice client in the iPhone app.
The watch connects directly to the server. After setup, the phone can be
out of range. Use the watch speaker and microphone or headphones paired
with the watch. Hardware testing is still required before release.

## Set up a call

1. Open the companion on the iPhone and save a server. For a self-signed
   certificate, confirm the fingerprint on the phone first.
2. Select the server on the watch. Tap **Choose channel** to pick a room
   from the connected phone. If the tree is missing or too large to send,
   the watch opens the live channel picker after sign-in.
   Choose **Join** for a guest or previously linked key. When the phone
   shares its channel list, the suggested guest name adds `-watch` to
   avoid a name conflict. Edit it or enter a server password as needed.
3. To add the watch to a registered account, keep the iPhone app open and
   connected to that server. Choose **Link via iPhone** and approve the
   request on the phone. Joining replaces the phone's active session.
4. Allow microphone access. Tap **Change channel** to browse the tree and
   change rooms. Hold **Hold to talk** to transmit. Releasing the button
   or leaving the foreground ends transmission. The call also has mute,
   deafen and leave controls. Use **Leave** to end it.

The Current Channel widget supports the Smart Stack and inline and
rectangular complications. WidgetKit schedules refreshes. The speaking
indicator can miss short utterances. Its snapshot expires after 45 seconds
and the channel expires after five minutes. The in-app list shows live activity.

## Build and run

Use an Apple silicon Mac with Xcode, iOS and watchOS simulator runtimes,
the [iPhone prerequisites](ios.md), and the [Rust targets and pinned nightly](../core/scripts/README.md).
The watch targets select Rust automatically. The separate XcodeGen spec
`ios/watch.yml` includes `ios/project.yml`. Regular iPhone builds omit the
companion and its WatchConnectivity publisher.

| Command | Effect |
| --- | --- |
| `make watch` | Build the simulator app, Rust core and Opus for simulator and device. |
| `make watch-test` | Run the watch simulator unit tests. |
| `make watch-companion` | Build the iPhone simulator app with the watch app embedded. |
| `make watch-run` | Install and launch on `WATCH_SIM` (default `mumble-neo-watch`). |
| `make watch-e2e` | Pair test simulators and verify configuration, voice and recovery against a real server. |

Run `make server` and `(cd web && npx playwright install chromium)` before
the first paired test. Use dedicated test simulators. The paired test writes settings and trust
data in the test iPhone's domain. Each run uses a new certificate, display
name and local port (override with `WATCH_E2E_PORT`). The watch must receive
the new name, address and pin from the phone, authenticate with a temporary
server password, enter a second channel and decode a returned Opus test
tone. After the server restarts, the watch must rejoin that room and
exchange voice with a real Chromium peer. Each client checks the other
client's tone after decoding. The test also checks the server's capture
for nonce reuse and tries to decode the ciphertext as clear Opus.
This phase bypasses CallKit.

The WatchJoin UI test then submits a blank password, checks the rejection,
enters the password with the watch keyboard, selects a channel, holds and
releases the talk button, changes rooms and leaves.

Finally, PhoneJoin and WatchJoin run together on the paired simulators.
The iPhone signs in through its normal form and enters the test room.
The watch waits for the phone's channel tree, selects the room before
joining, and transmits a synthetic tone through the capture gate while
the talk button is held. The phone checks the watch's speaking indicator
and replies with its own test tone. Both clients verify that the peer
stops speaking on release. The phone checks that it stays in the room
when the watch leaves. Each run prints
the directory containing the three Xcode result bundles and screenshots.

The UI tests use real CallKit transactions and substitute offline audio
for the simulator's missing hardware activation callback. All phases use
synthetic input and leave the host microphone closed.
The gate suites are `watch-unit` and `watch-e2e`.

## Identity and transport

WatchConnectivity replaces the cached list of recent and default servers,
display names, avatar hashes and certificate pins. For the currently connected
server it can include up to 256 visible rooms within a 32 KiB limit. Passwords, private keys,
bootstrap tokens and account link codes stay out of the persistent snapshot.
The watch generates a P-256 key in its device-only Keychain. The phone
checks the active account, session, endpoint and pin before issuing a
single-use link code and again before replying. The approval times out after
20 seconds. A separate key lets the account owner revoke the watch alone.
Guests have a different fingerprint on the watch.

The outgoing CallKit call activates a voice-chat audio session before
networking starts. The [watchOS networking restrictions](https://developer.apple.com/documentation/technotes/tn3135-low-level-networking-on-watchos)
guide the transport choice. Swift supplies HTTPS discovery and the advertised
secure WebSocket relay using URLSession. The watch uses relay only. System
trust or a saved SHA-256 leaf pin on the discovery authority is required.
Redirects are rejected. The Rust core owns authentication, encryption,
multiplexing and reconnect. Swift restores the selected channel and mute
state and handles 48 kHz mono Opus audio in 20 ms frames. Push-to-talk
keeps the microphone gated independently of echo cancellation support.

## Physical acceptance

Run `make watch-project ios-vpx` and open
`ios/MumbleNeoCompanion.xcodeproj` with `NEO_CORE=rust` and `IOS_TEAM_ID`
set in the build environment. Provision the iPhone, watch and widget targets.
Enable `group.org.thenets.mumbleneo.ios.watch` for the watch app and its
widget. Install the companion on a paired development phone and watch.

Verify account approval, guest access and channel changes. Confirm encrypted
voice both ways with a web and a desktop peer. Check microphone release,
speaker echo, headphones, interruptions, wrist sleep, Wi-Fi loss, LTE and
phone-independent reconnect to a non-root room. Verify the widget clears
on leave. Record end-to-end latency, peak memory and battery change over
ten minutes on each route, including the watch model and OS version.
