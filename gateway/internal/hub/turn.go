package hub

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"fmt"
	"time"
)

// wireICEServer is one entry of the browser's RTCPeerConnection iceServers.
type wireICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// turnCredentials mints a time-limited TURN credential in the "TURN REST API"
// scheme coturn implements with --use-auth-secret: the username is
// "<expiry unix>:<user>" and the password is base64(HMAC-SHA1(secret,
// username)). The shared secret never leaves the gateway, and a leaked
// credential stops working at expiry.
func turnCredentials(secret, user string, ttl time.Duration, now time.Time) (username, credential string) {
	username = fmt.Sprintf("%d:%s", now.Add(ttl).Unix(), user)
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write([]byte(username))
	return username, base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

// browserICEServers is what one browser session is told to gather through.
//
// TURN is what makes voice work for a browser that refuses direct UDP: Brave's
// "disable non-proxied UDP" WebRTC setting, uBlock's leak protection and some
// corporate networks leave it with no host or reflexive candidate at all, and
// only a relay reached over TCP gets through. The gateway itself needs none,
// since it advertises a public address.
func (h *Hub) browserICEServers(sessionID string, now time.Time) []wireICEServer {
	if len(h.cfg.TURNURLs) == 0 || h.cfg.TURNSecret == "" {
		return nil
	}
	ttl := h.cfg.TURNTTL
	if ttl <= 0 {
		// Longer than any call: coturn re-checks the credential on every
		// allocation refresh, so an expiry mid-call drops the relay.
		ttl = 24 * time.Hour
	}
	user, cred := turnCredentials(h.cfg.TURNSecret, sessionID, ttl, now)
	return []wireICEServer{{URLs: h.cfg.TURNURLs, Username: user, Credential: cred}}
}
