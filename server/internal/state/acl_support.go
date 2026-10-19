package state

// Wave 3 (acl agent) owns this file: validation of AclSet / TokensSet input.

import (
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Limits on what one AclSet / TokensSet / QueryUsers may carry. They only
// bound memory and store work; murmur has none.
const (
	aclMaxACLEntries   = 512
	aclMaxACLGroups    = 256
	aclMaxGroupMembers = 4096
	aclMaxGroupName    = 64
	aclMaxGroupExpr    = 256
	aclMaxTokens       = 64
	aclMaxTokenLen     = 256
	aclMaxQueryUsers   = 1024
)

// aclSpecialGroups are the built-in group names a channel may not define.
var aclSpecialGroups = map[string]bool{
	"none": true, "all": true, "auth": true, "strong": true, "in": true, "out": true, "sub": true,
}

// printable reports whether s is valid UTF-8 without control or
// whitespace characters.
func aclPrintable(s string) bool {
	if !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
	}
	return true
}

// validGroupName checks the name of a group a channel defines: printable,
// no prefix characters, no comma, not a built-in group.
func aclValidGroupName(name string) bool {
	if name == "" || len(name) > aclMaxGroupName || !aclPrintable(name) {
		return false
	}
	if strings.ContainsAny(name[:1], "!~#$") || strings.Contains(name, ",") {
		return false
	}
	return !aclSpecialGroups[strings.ToLower(name)]
}

// validGroupExpr checks an ACL entry's group expression: any run of the
// prefixes ! ~ # $, then a token / fingerprint (after # or $), a built-in
// group (sub may take up to three comma-separated integers), or a group name.
func aclValidGroupExpr(expr string) bool {
	if expr == "" || len(expr) > aclMaxGroupExpr || !utf8.ValidString(expr) ||
		strings.ContainsFunc(expr, unicode.IsControl) {
		return false
	}
	name := expr
	isToken, isHash := false, false
	for name != "" && strings.ContainsRune("!~#$", rune(name[0])) {
		switch name[0] {
		case '#':
			isToken = true
		case '$':
			isHash = true
		}
		name = name[1:]
	}
	switch {
	case name == "":
		return false
	case isToken && isHash:
		return false
	case isToken || isHash:
		return true // tokens may contain spaces
	case !aclPrintable(name):
		return false
	case name == "sub" || strings.HasPrefix(name, "sub,"):
		args := strings.Split(name, ",")[1:]
		if len(args) > 3 {
			return false
		}
		for _, a := range args {
			if a == "" {
				continue
			}
			if _, err := strconv.ParseInt(a, 10, 32); err != nil {
				return false
			}
		}
		return true
	case aclSpecialGroups[name]:
		return true
	default:
		return !strings.Contains(name, ",") && len(name) <= aclMaxGroupName
	}
}

// validToken checks one access token (#token groups).
func aclValidToken(tok string) bool {
	return tok != "" && len(tok) <= aclMaxTokenLen && utf8.ValidString(tok) &&
		!strings.ContainsFunc(tok, unicode.IsControl)
}
