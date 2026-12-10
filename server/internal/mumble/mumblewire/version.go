package mumblewire

import (
	"fmt"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
)

// Mumble carries versions in two encodings (upstream src/Version.h):
//
//	v1 (legacy, u32): major<<16 | minor<<8 | patch    (Version.version_v1)
//	v2 (u64):         major<<48 | minor<<32 | patch<<16 (Version.version_v2, 1.5+)
//
// v2 exists because patch levels passed 255. This package uses v2 values
// everywhere and converts at the edges. 0 means unknown.

// Version is a v2 version number. 0 is unknown.
type Version uint64

// MakeVersion builds a v2 version.
func MakeVersion(major, minor, patch uint16) Version {
	return Version(uint64(major)<<48 | uint64(minor)<<32 | uint64(patch)<<16)
}

// Major, Minor and Patch split a version.
func (v Version) Major() uint16 { return uint16(v >> 48) }
func (v Version) Minor() uint16 { return uint16(v >> 32) }
func (v Version) Patch() uint16 { return uint16(v >> 16) }

func (v Version) String() string {
	return fmt.Sprintf("%d.%d.%d", v.Major(), v.Minor(), v.Patch())
}

// FromV1 converts a legacy u32 version.
func FromV1(v1 uint32) Version {
	return MakeVersion(uint16(v1>>16), uint16(v1>>8&0xff), uint16(v1&0xff))
}

// V1 converts to the legacy u32 encoding; minor and patch saturate at 255,
// as upstream's toLegacyVersion does.
func (v Version) V1() uint32 {
	return uint32(v.Major())<<16 | uint32(min(v.Minor(), 255))<<8 | uint32(min(v.Patch(), 255))
}

// Well-known versions.
var (
	// ProtobufUDPVersion is the first version that speaks the protobuf UDP
	// format (upstream PROTOBUF_INTRODUCTION_VERSION). Peers below it use the
	// legacy format.
	ProtobufUDPVersion = MakeVersion(1, 5, 0)
)

// VersionOf reads a Version message the way murmur does
// (MumbleProto::getVersion): version_v2 if present, else version_v1
// converted, else 0.
func VersionOf(m *mumblepb.Version) Version {
	switch {
	case m == nil:
		return 0
	case m.VersionV2 != nil:
		return Version(m.GetVersionV2())
	case m.VersionV1 != nil:
		return FromV1(m.GetVersionV1())
	}
	return 0
}

// VersionMessage builds a Version message announcing v. A version from 1.5
// on carries both encodings, as 1.5 peers send; an older one carries only
// version_v1, exactly what a 1.3 or 1.4 peer sends (and what makes a 1.5
// server use the legacy UDP format with it). Empty strings are left unset.
func VersionMessage(v Version, release, os, osVersion string) *mumblepb.Version {
	m := &mumblepb.Version{VersionV1: proto.Uint32(v.V1())}
	if v >= ProtobufUDPVersion {
		m.VersionV2 = proto.Uint64(uint64(v))
	}
	if release != "" {
		m.Release = proto.String(release)
	}
	if os != "" {
		m.Os = proto.String(os)
	}
	if osVersion != "" {
		m.OsVersion = proto.String(osVersion)
	}
	return m
}
