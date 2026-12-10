package mumblewire

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb/udppb"
)

// Voice and ping packets, as carried on UDP (inside OCB2, package
// cryptstate) and in the clear inside a UDPTunnel frame. Two formats exist;
// which one a connection uses depends only on the *client's* announced
// version (FormatFor): murmur encodes to and decodes from each client with
// that client's version, whatever its own.
//
// Legacy format (clients before 1.5), upstream MumbleProtocol.cpp *_legacy:
//
//	voice:  [type<<5 | target][session varint, server->client only]
//	        [frame number varint][opus header varint: size | 0x2000 if last]
//	        [opus bytes][x y z float32 little endian, optional]
//	ping:   [0x20][timestamp varint]
//	server-info query, client->server, no header byte (12 bytes):
//	        [0 0 0 0][timestamp 8 bytes, opaque]
//	server-info reply, server->client, no header byte (24 bytes):
//	        [version v1 u32 BE][timestamp 8 bytes][users u32 BE]
//	        [max users u32 BE][max bandwidth per user u32 BE]
//
// The legacy types are 0 CELT 0.7, 1 ping, 2 Speex, 3 CELT 0.11, 4 Opus; only
// Opus and ping are supported here (DecodePacket returns ErrUnsupportedCodec
// for the others, which a receiver should drop quietly).
//
// Protobuf format (1.5+): one type byte, 0 Audio or 1 Ping, followed by the
// MumbleUDP.Audio or MumbleUDP.Ping message (package udppb). A 1.5 decoder
// still accepts a 0x01 protobuf ping on a legacy connection, so a client can
// probe a server of unknown version; DecodePacket does the same.
//
// The server-info query and reply are sent unencrypted to the UDP port by a
// client's server browser, outside any connection; DecodeUnconnectedPing
// reads them. DecodePacket, for packets of a connection, does not: upstream's
// decoder tries them first by length alone, so a 24-byte legacy voice packet
// to a client is misread as a server-info reply there, which is a bug this
// package does not copy.

// Format is a UDP packet format.
type Format uint8

const (
	// FormatLegacy is the header-byte and varint format of Mumble before 1.5.
	FormatLegacy Format = iota
	// FormatProtobuf is the MumbleUDP protobuf format of Mumble 1.5+.
	FormatProtobuf
)

func (f Format) String() string {
	switch f {
	case FormatLegacy:
		return "legacy"
	case FormatProtobuf:
		return "protobuf"
	}
	return fmt.Sprintf("Format(%d)", uint8(f))
}

// FormatFor returns the format to use with a client that announced version
// v (unknown, 0, means legacy, as upstream).
func FormatFor(v Version) Format {
	if v >= ProtobufUDPVersion {
		return FormatProtobuf
	}
	return FormatLegacy
}

// Direction says who sends a packet; the layouts differ (only server to
// client packets carry the sender session, and the target/context field means
// the target one way and the context the other).
type Direction uint8

const (
	// ToServer is a packet sent by a client.
	ToServer Direction = iota
	// ToClient is a packet sent by the server.
	ToClient
)

// Kind is the kind of a decoded packet.
type Kind uint8

const (
	KindAudio Kind = iota
	KindPing
)

// Limits.
const (
	// MaxUDPPacketSize is the largest unencrypted UDP or tunnel packet Mumble
	// sends or accepts (upstream MAX_UDP_PACKET_SIZE).
	MaxUDPPacketSize = 1024
	// MaxLegacyOpusSize is the largest Opus payload the legacy format can
	// describe (13-bit length).
	MaxLegacyOpusSize = 0x1FFF
	// legacyTerminator is the "last frame" bit of the legacy Opus length.
	legacyTerminator = 0x2000
)

// Targets (client to server) and contexts (server to client) of a voice
// packet. Targets 1-30 are the ids registered with VoiceTarget.
const (
	TargetNormal   uint32 = 0
	TargetLoopback uint32 = 31

	ContextNormal  uint32 = 0
	ContextShout   uint32 = 1
	ContextWhisper uint32 = 2
	ContextListen  uint32 = 3
)

// Legacy packet types (the top three bits of the header byte).
const (
	legacyCELTAlpha = 0
	legacyPing      = 1
	legacySpeex     = 2
	legacyCELTBeta  = 3
	legacyOpus      = 4
)

// protobuf type bytes.
const (
	pbAudio = 0
	pbPing  = 1
)

// Errors returned by DecodePacket and the encoders.
var (
	// ErrMalformed is a packet that does not parse.
	ErrMalformed = errors.New("mumblewire: malformed UDP packet")
	// ErrUnsupportedCodec is a legacy CELT or Speex voice packet.
	ErrUnsupportedCodec = errors.New("mumblewire: unsupported voice codec (CELT/Speex)")
	// ErrPacketTooLarge is a packet over MaxUDPPacketSize.
	ErrPacketTooLarge = errors.New("mumblewire: UDP packet too large")
	// ErrInvalidAudio is audio that cannot be encoded: a legacy target over 31,
	// an Opus payload too big for the legacy length or empty in protobuf, or a
	// position that is not three values.
	ErrInvalidAudio = errors.New("mumblewire: audio cannot be encoded")
)

// Audio is one voice packet, in either format and direction.
type Audio struct {
	// TargetOrContext is the target when a client sends (TargetNormal, a
	// VoiceTarget id 1-30, TargetLoopback) and the context when the server
	// sends (ContextNormal, ContextShout, ...). The legacy format has five
	// bits for it.
	TargetOrContext uint32
	// Sender is the session of the speaker, set on server to client packets
	// only (the server knows who sent a client's packet).
	Sender uint32
	// FrameNumber is the sequence number of the first audio frame in the
	// packet, counted in 10 ms frames by Mumble clients.
	FrameNumber uint64
	// Opus is the Opus packet. DecodePacket may return a slice aliasing its input.
	Opus []byte
	// Terminator marks the last packet of a talk spurt.
	Terminator bool
	// Positions is nil or the speaker's x, y, z position.
	Positions []float32
	// VolumeAdjustment is a factor the server asks the client to apply
	// (protobuf, server to client only). 0 means none, the same as 1.
	VolumeAdjustment float32
}

// Ping is a UDP ping: a connectivity ping that the other side echoes (only
// Timestamp set), or a server-info query and its reply.
type Ping struct {
	// Timestamp is opaque to the server, which echoes it unchanged. Use a
	// non-zero value: a protobuf ping with nothing set is a lone type byte,
	// which upstream (and DecodePacket) reject.
	Timestamp uint64
	// RequestExtended asks the server for the fields below (client to server).
	RequestExtended bool
	// Extended says the fields below are set (server to client).
	Extended            bool
	ServerVersion       Version
	UserCount           uint32
	MaxUserCount        uint32
	MaxBandwidthPerUser uint32
}

// Packet is a decoded packet: Audio or Ping, by Kind. Format is the format
// the packet was actually in (a legacy connection can carry a protobuf ping).
type Packet struct {
	Kind   Kind
	Format Format
	Audio  Audio
	Ping   Ping
}

// AppendAudio appends the encoding of a to dst. It fails with
// ErrInvalidAudio for audio the format cannot carry and ErrPacketTooLarge
// when the packet would exceed MaxUDPPacketSize.
func AppendAudio(dst []byte, f Format, d Direction, a *Audio) ([]byte, error) {
	if len(a.Positions) != 0 && len(a.Positions) != 3 {
		return dst, fmt.Errorf("%w: %d position values", ErrInvalidAudio, len(a.Positions))
	}
	start := len(dst)
	var err error
	switch f {
	case FormatLegacy:
		dst, err = appendLegacyAudio(dst, d, a)
	case FormatProtobuf:
		dst, err = appendProtobufAudio(dst, d, a)
	default:
		return dst, fmt.Errorf("mumblewire: unknown format %d", f)
	}
	if err != nil {
		return dst[:start], err
	}
	if len(dst)-start > MaxUDPPacketSize {
		return dst[:start], ErrPacketTooLarge
	}
	return dst, nil
}

func appendLegacyAudio(dst []byte, d Direction, a *Audio) ([]byte, error) {
	if a.TargetOrContext >= 32 {
		return dst, fmt.Errorf("%w: target %d", ErrInvalidAudio, a.TargetOrContext)
	}
	if len(a.Opus) > MaxLegacyOpusSize {
		return dst, fmt.Errorf("%w: %d-byte Opus packet", ErrInvalidAudio, len(a.Opus))
	}
	dst = append(dst, legacyOpus<<5|byte(a.TargetOrContext))
	if d == ToClient {
		dst = AppendVarint(dst, uint64(a.Sender))
	}
	dst = AppendVarint(dst, a.FrameNumber)
	size := uint64(len(a.Opus))
	if a.Terminator {
		size |= legacyTerminator
	}
	dst = AppendVarint(dst, size)
	dst = append(dst, a.Opus...)
	for _, p := range a.Positions {
		dst = binary.LittleEndian.AppendUint32(dst, math.Float32bits(p))
	}
	return dst, nil
}

func appendProtobufAudio(dst []byte, d Direction, a *Audio) ([]byte, error) {
	if len(a.Opus) == 0 {
		return dst, fmt.Errorf("%w: empty Opus packet", ErrInvalidAudio)
	}
	m := &udppb.Audio{
		FrameNumber:    a.FrameNumber,
		OpusData:       a.Opus,
		PositionalData: a.Positions,
		IsTerminator:   a.Terminator,
	}
	if d == ToServer {
		m.Header = &udppb.Audio_Target{Target: a.TargetOrContext}
	} else {
		m.Header = &udppb.Audio_Context{Context: a.TargetOrContext}
		m.SenderSession = a.Sender
		if a.VolumeAdjustment != 0 && a.VolumeAdjustment != 1 {
			m.VolumeAdjustment = a.VolumeAdjustment
		}
	}
	dst = append(dst, pbAudio)
	return proto.MarshalOptions{Deterministic: true}.MarshalAppend(dst, m)
}

// AppendPing appends the encoding of p to dst. In the legacy format a
// RequestExtended ping to the server and an Extended ping to the client take
// the 12- and 24-byte server-info forms, which only travel unencrypted
// outside a connection (DecodeUnconnectedPing); any other ping is a
// connectivity ping, the kind sent inside a connection.
func AppendPing(dst []byte, f Format, d Direction, p *Ping) ([]byte, error) {
	switch f {
	case FormatLegacy:
		switch {
		case p.RequestExtended && d == ToServer:
			dst = append(dst, 0, 0, 0, 0)
			return binary.LittleEndian.AppendUint64(dst, p.Timestamp), nil
		case p.Extended && d == ToClient:
			dst = binary.BigEndian.AppendUint32(dst, p.ServerVersion.V1())
			dst = binary.LittleEndian.AppendUint64(dst, p.Timestamp)
			dst = binary.BigEndian.AppendUint32(dst, p.UserCount)
			dst = binary.BigEndian.AppendUint32(dst, p.MaxUserCount)
			return binary.BigEndian.AppendUint32(dst, p.MaxBandwidthPerUser), nil
		}
		dst = append(dst, legacyPing<<5)
		return AppendVarint(dst, p.Timestamp), nil
	case FormatProtobuf:
		m := &udppb.Ping{Timestamp: p.Timestamp}
		if p.RequestExtended {
			m.RequestExtendedInformation = true
		} else if p.Extended {
			m.ServerVersionV2 = uint64(p.ServerVersion)
			m.UserCount = p.UserCount
			m.MaxUserCount = p.MaxUserCount
			m.MaxBandwidthPerUser = p.MaxBandwidthPerUser
		}
		dst = append(dst, pbPing)
		return proto.MarshalOptions{Deterministic: true}.MarshalAppend(dst, m)
	}
	return dst, fmt.Errorf("mumblewire: unknown format %d", f)
}

// DecodePacket parses one decrypted UDP packet, or a tunnelled one, sent in
// direction d on a connection using format f. It follows upstream's
// UDPDecoder, except for the server-info pings (see DecodeUnconnectedPing):
// on a legacy connection a leading 0x01 byte is a protobuf ping.
func DecodePacket(b []byte, f Format, d Direction) (Packet, error) {
	if len(b) <= 1 {
		return Packet{}, ErrMalformed
	}
	if len(b) > MaxUDPPacketSize {
		return Packet{}, ErrPacketTooLarge
	}
	switch f {
	case FormatLegacy:
		return decodeLegacy(b, d)
	case FormatProtobuf:
		switch b[0] {
		case pbAudio:
			a, err := decodeProtobufAudio(b[1:], d)
			return Packet{Kind: KindAudio, Format: FormatProtobuf, Audio: a}, err
		case pbPing:
			p, err := decodeProtobufPing(b[1:])
			return Packet{Kind: KindPing, Format: FormatProtobuf, Ping: p}, err
		}
		return Packet{}, ErrMalformed
	}
	return Packet{}, fmt.Errorf("mumblewire: unknown format %d", f)
}

func decodeLegacy(b []byte, d Direction) (Packet, error) {
	if b[0] == pbPing {
		p, err := decodeProtobufPing(b[1:])
		return Packet{Kind: KindPing, Format: FormatProtobuf, Ping: p}, err
	}
	switch b[0] >> 5 {
	case legacyPing:
		rest := b[1:]
		if len(rest) > MaxVarintLen {
			return Packet{}, ErrMalformed
		}
		ts, _, err := ReadVarint(rest)
		if err != nil {
			return Packet{}, ErrMalformed
		}
		return Packet{Kind: KindPing, Format: FormatLegacy, Ping: Ping{Timestamp: ts}}, nil
	case legacyOpus:
		a, err := decodeLegacyAudio(b, d)
		return Packet{Kind: KindAudio, Format: FormatLegacy, Audio: a}, err
	case legacyCELTAlpha, legacySpeex, legacyCELTBeta:
		return Packet{Kind: KindAudio, Format: FormatLegacy}, ErrUnsupportedCodec
	}
	return Packet{}, ErrMalformed
}

// DecodeUnconnectedPing parses an unencrypted ping sent outside a
// connection, as a server browser does: a legacy 12-byte server-info query
// (d == ToServer) or 24-byte reply (d == ToClient), or a protobuf ping (a
// 1.5 client sends its query in this form, request_extended_information set).
// A server answers a query with AppendPing in the format it came in, Extended
// set; murmur does so only when allowping is on.
func DecodeUnconnectedPing(b []byte, d Direction) (Ping, Format, error) {
	if len(b) > 1 && b[0] == pbPing {
		p, err := decodeProtobufPing(b[1:])
		return p, FormatProtobuf, err
	}
	if p, ok := decodeLegacyInfoPing(b, d); ok {
		return p, FormatLegacy, nil
	}
	return Ping{}, FormatLegacy, ErrMalformed
}

func decodeLegacyInfoPing(b []byte, d Direction) (Ping, bool) {
	switch {
	case d == ToServer && len(b) == 12 && b[0] == 0 && b[1] == 0 && b[2] == 0 && b[3] == 0:
		return Ping{Timestamp: binary.LittleEndian.Uint64(b[4:]), RequestExtended: true}, true
	case d == ToClient && len(b) == 24:
		return Ping{
			ServerVersion:       FromV1(binary.BigEndian.Uint32(b[0:])),
			Timestamp:           binary.LittleEndian.Uint64(b[4:]),
			UserCount:           binary.BigEndian.Uint32(b[12:]),
			MaxUserCount:        binary.BigEndian.Uint32(b[16:]),
			MaxBandwidthPerUser: binary.BigEndian.Uint32(b[20:]),
			Extended:            true,
		}, true
	}
	return Ping{}, false
}

func decodeLegacyAudio(b []byte, d Direction) (Audio, error) {
	// Header, at least one byte of frame number and one of Opus header.
	if len(b) < 3 {
		return Audio{}, ErrMalformed
	}
	a := Audio{TargetOrContext: uint32(b[0] & 0x1f)}
	rest := b[1:]
	next := func() (uint64, error) {
		v, n, err := ReadVarint(rest)
		if err != nil {
			return 0, ErrMalformed
		}
		rest = rest[n:]
		return v, nil
	}
	if d == ToClient {
		s, err := next()
		if err != nil {
			return Audio{}, err
		}
		a.Sender = uint32(s)
	}
	seq, err := next()
	if err != nil {
		return Audio{}, err
	}
	a.FrameNumber = seq
	hdr, err := next()
	if err != nil {
		return Audio{}, err
	}
	size := int(hdr & MaxLegacyOpusSize)
	a.Terminator = hdr&legacyTerminator != 0
	if size > len(rest) {
		return Audio{}, ErrMalformed
	}
	a.Opus = rest[:size:size]
	rest = rest[size:]
	switch len(rest) {
	case 0:
	case 12:
		a.Positions = make([]float32, 3)
		for i := range a.Positions {
			a.Positions[i] = math.Float32frombits(binary.LittleEndian.Uint32(rest[4*i:]))
		}
	default:
		return Audio{}, ErrMalformed
	}
	return a, nil
}

func decodeProtobufAudio(b []byte, d Direction) (Audio, error) {
	var m udppb.Audio
	if err := proto.Unmarshal(b, &m); err != nil {
		return Audio{}, ErrMalformed
	}
	if len(m.OpusData) == 0 {
		return Audio{}, ErrMalformed
	}
	if n := len(m.PositionalData); n != 0 && n != 3 {
		return Audio{}, ErrMalformed
	}
	a := Audio{
		FrameNumber: m.FrameNumber,
		Opus:        m.OpusData,
		Terminator:  m.IsTerminator,
	}
	if len(m.PositionalData) == 3 {
		a.Positions = m.PositionalData
	}
	// The fields that only mean something one way are read only that way
	// (a client cannot claim a sender session or a volume adjustment).
	if d == ToServer {
		a.TargetOrContext = m.GetTarget()
	} else {
		a.TargetOrContext = m.GetContext()
		a.Sender = m.SenderSession
		a.VolumeAdjustment = m.VolumeAdjustment
	}
	return a, nil
}

func decodeProtobufPing(b []byte) (Ping, error) {
	// An empty body is a timestamp-0 ping, but upstream rejects it.
	if len(b) == 0 {
		return Ping{}, ErrMalformed
	}
	var m udppb.Ping
	if err := proto.Unmarshal(b, &m); err != nil {
		return Ping{}, ErrMalformed
	}
	p := Ping{
		Timestamp:       m.Timestamp,
		RequestExtended: m.RequestExtendedInformation,
		ServerVersion:   Version(m.ServerVersionV2),
	}
	// Upstream: a zero version means the extended fields are absent.
	if p.ServerVersion != 0 {
		p.Extended = true
		p.UserCount = m.UserCount
		p.MaxUserCount = m.MaxUserCount
		p.MaxBandwidthPerUser = m.MaxBandwidthPerUser
	}
	return p, nil
}
