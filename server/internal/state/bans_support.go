package state

// Ban list conversion and persistence.

import (
	"net/netip"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// replaceBans persists bans as the whole ban list (atomically, through
// store.SetBans), then installs it in memory. Addresses and fingerprints are
// normalised first so banFor, which compares against the unmapped client
// address and the lowercase fingerprint, matches them.
func (a *Actor) replaceBans(bans []model.Ban) *Status {
	for i := range bans {
		bans[i].Address = normBanPrefix(bans[i].Address)
		bans[i].Fingerprint = store.NormFingerprint(bans[i].Fingerprint)
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	if err := a.store().SetBans(ctx, bans); err != nil {
		a.log.Warn("state: store bans", "err", err)
		return statusf(pb.Code_CODE_INTERNAL, "could not save the ban list")
	}
	a.setBans(bans)
	return nil
}

// hostPrefix is the single-host prefix for ip (/32 for IPv4, including an
// IPv4-mapped address, /128 for IPv6).
func hostPrefix(ip netip.Addr) netip.Prefix {
	ip = ip.Unmap().WithZone("")
	return netip.PrefixFrom(ip, ip.BitLen())
}

// normBanPrefix turns an IPv4-mapped IPv6 prefix (::ffff:a.b.c.d/96+n) into
// the IPv4 prefix a.b.c.d/n and masks host bits. Invalid stays invalid.
func normBanPrefix(p netip.Prefix) netip.Prefix {
	if !p.IsValid() {
		return p
	}
	ip, bits := p.Addr().WithZone(""), p.Bits()
	if ip.Is4In6() && bits >= 96 {
		ip, bits = ip.Unmap(), bits-96
	}
	return netip.PrefixFrom(ip, bits).Masked()
}

// banToPB renders b for BanList: IPv4 as 4 bytes with a 0..32 mask, IPv6 as
// 16 bytes with a 0..128 mask.
func banToPB(b model.Ban) *pb.Ban {
	out := &pb.Ban{
		Fingerprint: string(b.Fingerprint),
		Name:        b.Name,
		Reason:      b.Reason,
		StartUnix:   b.Start.Unix(),
		DurationS:   uint32(b.Duration / time.Second),
		BannedBy:    b.BannedBy,
	}
	if b.Address.IsValid() {
		out.Address = b.Address.Addr().AsSlice()
		out.MaskBits = uint32(b.Address.Bits())
	}
	return out
}

// banFromPB validates one BanListSet entry. The address is 4 bytes (mask
// 1..32) or 16 bytes (mask 1..128; an IPv4-mapped address with a mask of 96
// or more is stored as IPv4, murmur style); mask 0 means a single host, so a
// /0 "ban everyone" is not expressible by accident. The fingerprint is "" or
// 64 hex digits (any case). An entry needs an address or a fingerprint.
// start_unix 0 means now.
func banFromPB(p *pb.Ban, now time.Time) (model.Ban, *Status) {
	b := model.Ban{Name: p.Name, Reason: p.Reason, Duration: time.Duration(p.DurationS) * time.Second}
	switch len(p.Address) {
	case 0:
		if p.MaskBits != 0 {
			return b, statusf(pb.Code_CODE_INVALID_ARGUMENT, "mask without an address")
		}
	case 4, 16:
		ip, _ := netip.AddrFromSlice(p.Address)
		bits := int(p.MaskBits)
		if bits == 0 {
			bits = ip.BitLen()
		}
		if bits > ip.BitLen() {
			return b, statusf(pb.Code_CODE_INVALID_ARGUMENT, "mask %d is too long for the address", p.MaskBits)
		}
		b.Address = normBanPrefix(netip.PrefixFrom(ip, bits))
	default:
		return b, statusf(pb.Code_CODE_INVALID_ARGUMENT, "address must be 4 or 16 bytes")
	}
	if p.Fingerprint != "" {
		fp := store.NormFingerprint(model.Fingerprint(p.Fingerprint))
		if !isHexFingerprint(string(fp)) {
			return b, statusf(pb.Code_CODE_INVALID_ARGUMENT, "fingerprint must be 64 hex digits")
		}
		b.Fingerprint = fp
	}
	if !b.Address.IsValid() && b.Fingerprint == "" {
		return b, statusf(pb.Code_CODE_INVALID_ARGUMENT, "a ban needs an address or a fingerprint")
	}
	b.Start = now
	if p.StartUnix != 0 {
		b.Start = time.Unix(p.StartUnix, 0)
	}
	return b, nil
}

// isHexFingerprint reports whether s is a lowercase hex SHA-256.
func isHexFingerprint(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, r := range s {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return false
		}
	}
	return true
}
