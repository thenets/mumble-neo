package model

import (
	"strings"
)

// Perm is a permission bit mask. Values are Mumble's (ChanACL::Perm) so
// ACLs exported from murmur keep their meaning.
type Perm uint64

const (
	PermNone            Perm = 0x0
	PermWrite           Perm = 0x1
	PermTraverse        Perm = 0x2
	PermEnter           Perm = 0x4
	PermSpeak           Perm = 0x8
	PermMuteDeafen      Perm = 0x10
	PermMove            Perm = 0x20
	PermMakeChannel     Perm = 0x40
	PermLinkChannel     Perm = 0x80
	PermWhisper         Perm = 0x100
	PermTextMessage     Perm = 0x200
	PermMakeTempChannel Perm = 0x400
	PermListen          Perm = 0x800
	// PermScreenShare lets a user start a screen share in the channel. Not
	// a Mumble bit: 0x1000 is the first one murmur leaves unused.
	PermScreenShare Perm = 0x1000
	// PermCamera lets a user send camera video in the channel. Not a
	// Mumble bit either: the next one murmur leaves unused.
	PermCamera           Perm = 0x2000
	PermKick             Perm = 0x10000
	PermBan              Perm = 0x20000
	PermRegister         Perm = 0x40000
	PermSelfRegister     Perm = 0x80000
	PermResetUserContent Perm = 0x100000
	// PermCached marks a PermissionInfo value as a cache entry (Mumble's
	// "Cached" bit); it is never granted or denied.
	PermCached Perm = 0x8000000
)

// PermRootOnly are evaluated in the root channel regardless of the channel
// asked about (murmur's ChanACL::hasPermission behaviour).
const PermRootOnly = PermKick | PermBan | PermRegister | PermSelfRegister | PermResetUserContent

// PermAll is every grantable permission.
const PermAll = PermWrite | PermTraverse | PermEnter | PermSpeak | PermMuteDeafen | PermMove |
	PermMakeChannel | PermLinkChannel | PermWhisper | PermTextMessage | PermMakeTempChannel |
	PermListen | PermScreenShare | PermCamera | PermRootOnly

// PermDefault is what everyone starts with before any ACL applies (murmur's
// default).
const PermDefault = PermTraverse | PermEnter | PermSpeak | PermWhisper | PermTextMessage |
	PermMakeTempChannel | PermListen | PermScreenShare | PermCamera

// Has reports whether every bit of q is set in p.
func (p Perm) Has(q Perm) bool { return p&q == q }

var permNames = []struct {
	p    Perm
	name string
}{
	{PermWrite, "Write"}, {PermTraverse, "Traverse"}, {PermEnter, "Enter"}, {PermSpeak, "Speak"},
	{PermMuteDeafen, "MuteDeafen"}, {PermMove, "Move"}, {PermMakeChannel, "MakeChannel"},
	{PermLinkChannel, "LinkChannel"}, {PermWhisper, "Whisper"}, {PermTextMessage, "TextMessage"},
	{PermMakeTempChannel, "MakeTempChannel"}, {PermListen, "Listen"}, {PermScreenShare, "ScreenShare"}, {PermCamera, "Camera"}, {PermKick, "Kick"},
	{PermBan, "Ban"}, {PermRegister, "Register"}, {PermSelfRegister, "SelfRegister"},
	{PermResetUserContent, "ResetUserContent"}, {PermCached, "Cached"},
}

// String lists the set bits by name, e.g. "Traverse|Enter".
func (p Perm) String() string {
	if p == 0 {
		return "None"
	}
	var parts []string
	for _, n := range permNames {
		if p&n.p != 0 {
			parts = append(parts, n.name)
			p &^= n.p
		}
	}
	if p != 0 {
		parts = append(parts, "0x"+strings.ToLower(strings.TrimLeft(hex64(uint64(p)), "0")))
	}
	return strings.Join(parts, "|")
}

func hex64(v uint64) string {
	const digits = "0123456789ABCDEF"
	var b [16]byte
	for i := 15; i >= 0; i-- {
		b[i] = digits[v&0xf]
		v >>= 4
	}
	return string(b[:])
}
