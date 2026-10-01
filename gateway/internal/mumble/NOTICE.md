# Third-party code in this package

## `MumbleProto/Mumble.proto`

Vendored verbatim from [mumble-voip/mumble](https://github.com/mumble-voip/mumble)
`src/Mumble.proto`, pinned at tag **v1.5.901**. Licensed BSD-3-Clause; the full
text is in `MumbleProto/LICENSE-MUMBLE`.

`MumbleProto/Mumble.pb.go` is generated from it and is committed so that a
normal build needs no protoc toolchain. To regenerate:

```sh
protoc --proto_path=MumbleProto \
  --go_out=MumbleProto --go_opt=paths=source_relative \
  --go_opt=MMumble.proto=github.com/mumble-neo/gateway/internal/mumble/MumbleProto \
  MumbleProto/Mumble.proto
```

Requires `protoc` and `protoc-gen-go@v1.36.11`.

## `MumbleUDPProto/MumbleUDP.proto`

Vendored verbatim from [mumble-voip/mumble](https://github.com/mumble-voip/mumble)
`src/MumbleUDP.proto`, pinned at tag **v1.5.901**. Licensed BSD-3-Clause; see
`MumbleUDPProto/LICENSE-MUMBLE`. `MumbleUDPProto/MumbleUDP.pb.go` is generated
from it with the same protoc invocation as the control proto.

## `cryptstate/`

An AES-128-OCB2 implementation written for mumble-neo from the algorithm in
mumble-voip/mumble `src/crypto/CryptStateOCB2.cpp`. The existing Go
implementation of the same algorithm, mumble-voip/grumble
`pkg/cryptstate/ocb2` (BSD-3-Clause), was used to cross-check it rather than
copied: the tests here run against Rogaway's published OCB-AES-128 vectors and
against grumble's end-to-end packet vector, both of which this code reproduces.

## Protocol facts verified against upstream

Everything else in this package was written for mumble-neo. The protocol
behaviour it implements was read out of the upstream source rather than guessed;
the load-bearing findings are recorded here because each one is a silent-failure
trap:

- **Control framing** is `uint16 type | uint32 length | protobuf body`, all
  big-endian. There is no type varint inside the body and no per-packet version
  byte, despite what the `.proto` definitions suggest.
- **Control type ids are zero-based**, taken from the `MUMBLE_ALL_TCP_MESSAGES`
  X-macro in `src/MumbleProtocol.h`. They are *not* protobuf field numbers:
  `Version` is type 0 even though its first field is 1.
- **UDP framing is `[type byte][protobuf MumbleUDP.Audio]`** for clients that
  announce protocol version 1.5.0 or newer, and the legacy header-nibble format
  below that. The version is announced in the `Version` handshake, so the
  client effectively chooses the framing.
- **TCP audio tunnelling is gone.** `UDPTunnel` is documented in the upstream
  proto as "Not used. Not even for tunneling UDP through TCP", and murmur's
  handler is an `assert(false)` stub. A 1.5-era client must speak native UDP.
- **UDP is always encrypted** with AES-128-OCB2; `ServerUser.cpp` hardcodes
  `CryptStateOCB2`.
- **The server never decodes audio.** Clients encode Opus and murmur relays the
  payload, rewriting only the envelope. This is what lets the gateway forward
  Opus without touching it, and it is why a proof of concept can push synthetic
  bytes through the real voice path to prove the transport is correct without
  needing a codec.
- **The server initiates UDP crypto, the client does not.** During
  `Server::msgAuthenticate` murmur calls `genKey()` and immediately sends
  `CryptSetup{key, server_nonce, client_nonce}`. There is no client-sent
  CryptSetup to negotiate. The names read backwards relative to their use: we
  encrypt with the field the server calls *client*_nonce (the IV it decrypts
  with) and decrypt with *server*_nonce. `Client.handleCryptSetup` also handles
  the two resync forms the server can send later.
- **Only the low byte of the nonce travels in the clear** (packet byte 0), so
  the receiver reconstructs the other fifteen from its own counter. That is
  where packet loss and reordering show up, and why `cryptstate` refuses a
  nonce that implies an implausible jump rather than burning a counter value on
  a packet that is not ours.