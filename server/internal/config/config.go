// Package config is the server's configuration: one Config struct holding
// every command-line flag (each also settable as MUMBLE_NEO_<NAME>, handled
// by cmd/mumble-neo), its defaults and validation.
package config

import (
	"errors"
	"flag"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

// Config is the complete server configuration.
type Config struct {
	// Network.
	Listen string // -listen: host:port for TCP (HTTPS) and UDP (HTTP/3 + WebTransport)
	// -http-listen: plain HTTP (no TLS) on a loopback host:port, for a
	// reverse proxy on the same machine that terminates TLS itself and can
	// only speak plain HTTP to its upstream (an HTTP tunnel or export).
	HTTPListen     string
	PublicURL      string   // -public-url: base URL advertised in /api/v1/info (default: derived from the request Host)
	AllowedOrigins []string // -allowed-origins: Origins allowed to open a WebTransport session (comma separated)
	AllowAnyOrigin bool     // -allow-any-origin: skip the Origin check (development only)
	TrustedProxies []string // -trusted-proxies: reverse proxies (CIDRs/IPs) whose X-Forwarded-For names the relay client

	// Storage.
	DataDir string // -data-dir: directory for neo.db, dev certificates and the ACME cache

	// TLS. With none of these set the server uses a self-signed TCP
	// certificate in DataDir plus a rotating short-lived QUIC certificate.
	TLSCert     string   // -tls-cert: PEM certificate chain (reloaded on SIGHUP / change)
	TLSKey      string   // -tls-key: PEM private key
	ACMEDomains []string // -acme-domains: obtain certificates from Let's Encrypt for these names
	ACMEEmail   string   // -acme-email: ACME account contact
	ACMEDir     string   // -acme-directory: ACME directory URL (default Let's Encrypt production)

	// Server identity and admission.
	ServerName        string   // -server-name
	WelcomeText       string   // -welcome-text: shown after joining (Markdown subset)
	WelcomeTextFile   string   // -welcome-text-file: read the welcome text from a file (wins over -welcome-text)
	ServerPassword    string   // -server-password: required from unregistered users
	RegisteredOnly    bool     // -registered-only: refuse unregistered users
	AdminToken        string   // -admin-token: bootstrap token (default: generated once and logged on first start)
	AdminFingerprints []string // -admin-fingerprints: identities with immutable superuser rights
	MaxUsers          uint32   // -max-users

	// Limits.
	MaxBandwidth       uint32 // -max-bandwidth: bits/s of voice per user
	TextMessageLength  uint32 // -text-message-length: bytes
	MaxAvatarBytes     uint32 // -max-avatar-bytes
	MaxAttachmentBytes uint32 // -max-attachment-bytes
	// UplinkBandwidth is the server's outgoing link capacity in bits/s
	// (-uplink-bandwidth, 0 = unknown); the admin status window warns
	// when traffic nears it.
	UplinkBandwidth uint64
	// Blob uploads and storage.
	BlobUploadBytesPerMinute uint32        // -blob-upload-bytes-per-minute: per session, 0 = unlimited
	BlobUploadsInFlightBytes uint64        // -blob-uploads-in-flight-bytes: declared bytes of all running uploads, 0 = unlimited
	BlobStoreMaxBytes        uint64        // -blob-store-max-bytes: total stored blob bytes, 0 = unlimited
	BlobGCAge                time.Duration // -blob-gc-age: unreferenced blobs unused this long are deleted
	MaxCommentLength         uint32        // -max-comment-length: bytes, also for channel descriptions
	InlineTextThreshold      uint32        // -inline-text-threshold: longer comments/descriptions are sent by hash
	MessageLimit             uint32        // -message-limit: text messages per second
	MessageBurst             uint32        // -message-burst
	PluginMessageLimit       uint32        // -plugin-message-limit: plugin messages per second
	PluginMessageBurst       uint32        // -plugin-message-burst
	ChannelNestingLimit      uint32        // -channel-nesting-limit
	ChannelCountLimit        uint32        // -channel-count-limit
	MaxListenersPerChannel   uint32        // -max-listeners-per-channel: 0 = unlimited
	MaxListenersPerUser      uint32        // -max-listeners-per-user: 0 = unlimited
	UsernameRegex            string        // -username-regex
	ChannelNameRegex         string        // -channel-name-regex
	DefaultChannel           uint32        // -default-channel: where new users land
	RememberChannel          bool          // -remember-channel: registered users return to their last channel

	// Avatars remembered for guests (keys with no registered user): one
	// unused for -guest-avatar-retention is forgotten, and at most
	// -guest-avatar-max are kept (the least recently used go first; 0 =
	// no count limit), so throwaway identities cannot fill the blob store.
	GuestAvatarRetention time.Duration
	GuestAvatarMax       uint32

	// Registered accounts: one unused (not connected) for
	// -account-retention is deleted, unless it is online, named in an ACL
	// (a group member, such as an admin, or a user entry) or holds an
	// -admin-fingerprints key (0 = never). Registration is refused once
	// -max-registered-users accounts exist (0 = no limit; a runtime
	// setting).
	AccountRetention   time.Duration
	MaxRegisteredUsers uint32

	// Screen sharing.
	ScreenShare               bool   // -screen-share: relay screen shares
	MaxVideoBandwidth         uint32 // -max-video-bandwidth: bits/s of video per share
	MaxVideoFrameBytes        uint32 // -max-video-frame-bytes: largest encoded video frame
	MaxVideoWidth             uint32 // -max-video-width: pixels
	MaxVideoHeight            uint32 // -max-video-height: pixels
	MaxVideoFPS               uint32 // -max-video-fps
	MaxScreenSharesPerChannel uint32 // -max-screen-shares-per-channel
	MaxShareAudioBandwidth    uint32 // -max-share-audio-bandwidth: bits/s of share audio per share
	// The transcoded layer (docs/protocol.md section 9): -video-transcode
	// is auto, on or off (auto: on when -ffmpeg resolves); -ffmpeg the
	// binary; -video-transcode-max the transcoders running at once.
	VideoTranscode    string
	FFmpeg            string
	VideoTranscodeMax uint32

	// Camera video (docs/protocol.md section 12).
	Camera               bool   // -camera: relay camera video
	MaxCameraBandwidth   uint32 // -max-camera-bandwidth: bits/s of video per camera
	MaxCameraFrameBytes  uint32 // -max-camera-frame-bytes: largest encoded camera frame
	MaxCameraWidth       uint32 // -max-camera-width: long side, pixels
	MaxCameraHeight      uint32 // -max-camera-height: short side, pixels
	MaxCameraFPS         uint32 // -max-camera-fps
	MaxCamerasPerChannel uint32 // -max-cameras-per-channel
	CameraTranscode      bool   // -camera-transcode: cameras get a transcoded layer (when -video-transcode is on)
	CameraTranscodeMax   uint32 // -camera-transcode-max: camera transcoders running at once

	// Classic Mumble clients (the bridge; docs/mumble-classic.md).
	Classic       bool   // -mumble-classic: accept classic Mumble clients
	ClassicListen string // -mumble-classic-listen: host:port for their TLS control (TCP) and voice (UDP)
	// -mumble-classic-tls-cert / -key: a certificate for the classic port only
	// (default: the HTTPS one), e.g. the one a migrated murmur served, so
	// desktop clients that accepted it are not asked again.
	ClassicTLSCert string
	ClassicTLSKey  string

	// Client suggestions.
	AllowRecording    bool // -allow-recording
	SuggestPositional bool // -suggest-positional
	SuggestPushToTalk bool // -suggest-push-to-talk

	// Logging.
	LogLevel  string // -log-level: debug, info, warn, error
	LogFormat string // -log-format: text or json

	// Development.
	WebDir string // -web-dir: serve the SPA from this directory instead of the embedded build
}

// Default returns the configuration used when no flag is given.
func Default() Config {
	return Config{
		Listen:                    ":8443",
		DataDir:                   "data",
		ServerName:                "mumble-neo",
		MaxUsers:                  100,
		MaxBandwidth:              82000,
		TextMessageLength:         5000,
		MaxAvatarBytes:            128 << 10,
		MaxAttachmentBytes:        4 << 20,
		BlobUploadBytesPerMinute:  8 << 20,
		BlobUploadsInFlightBytes:  64 << 20,
		BlobStoreMaxBytes:         1 << 30,
		BlobGCAge:                 6 * time.Hour,
		GuestAvatarRetention:      30 * 24 * time.Hour,
		GuestAvatarMax:            1000,
		AccountRetention:          365 * 24 * time.Hour,
		MaxRegisteredUsers:        1000,
		MaxCommentLength:          5000,
		InlineTextThreshold:       128,
		MessageLimit:              1,
		MessageBurst:              5,
		PluginMessageLimit:        4,
		PluginMessageBurst:        15,
		ChannelNestingLimit:       10,
		ChannelCountLimit:         1000,
		MaxListenersPerChannel:    0,
		MaxListenersPerUser:       0,
		UsernameRegex:             `[ \-=\w\[\]\{\}\(\)\@\|\.]+`,
		ChannelNameRegex:          `[ \-=\w\#\[\]\{\}\(\)\@\|]+`,
		DefaultChannel:            0,
		RememberChannel:           true,
		ScreenShare:               true,
		Classic:                   true,
		ClassicListen:             ":64738",
		MaxVideoBandwidth:         4_000_000,
		MaxVideoFrameBytes:        1 << 20,
		MaxVideoWidth:             1920,
		MaxVideoHeight:            1080,
		MaxVideoFPS:               30,
		MaxScreenSharesPerChannel: 2,
		MaxShareAudioBandwidth:    138_000,
		VideoTranscode:            "auto",
		FFmpeg:                    "ffmpeg",
		VideoTranscodeMax:         4,
		Camera:                    true,
		MaxCameraBandwidth:        2_000_000,
		MaxCameraFrameBytes:       256 << 10,
		MaxCameraWidth:            1280,
		MaxCameraHeight:           720,
		MaxCameraFPS:              30,
		MaxCamerasPerChannel:      16,
		CameraTranscode:           true,
		CameraTranscodeMax:        4,
		LogLevel:                  "info",
		LogFormat:                 "text",
	}
}

// RegisterFlags defines every flag on fs, bound to c, with c's current values
// as defaults (call it on a Default() config). -version and -healthcheck are
// not here: they are actions, defined by cmd/mumble-neo.
func (c *Config) RegisterFlags(fs *flag.FlagSet) {
	fs.StringVar(&c.Listen, "listen", c.Listen, "host:port for HTTPS (TCP) and HTTP/3 + WebTransport (UDP)")
	fs.StringVar(&c.HTTPListen, "http-listen", c.HTTPListen, "also serve plain HTTP (no TLS) on this loopback host:port, for a TLS-terminating reverse proxy on the same machine")
	fs.StringVar(&c.PublicURL, "public-url", c.PublicURL, "base URL advertised to clients (default: derived from the request Host)")
	fs.Var((*listValue)(&c.AllowedOrigins), "allowed-origins", "comma-separated Origins allowed to connect (default: same host only)")
	fs.BoolVar(&c.AllowAnyOrigin, "allow-any-origin", c.AllowAnyOrigin, "accept any Origin (development only)")
	fs.Var((*listValue)(&c.TrustedProxies), "trusted-proxies", "comma-separated reverse proxy addresses or CIDRs whose X-Forwarded-For is believed for relay clients (default: none)")
	fs.StringVar(&c.DataDir, "data-dir", c.DataDir, "directory for neo.db, development certificates and the ACME cache")

	fs.StringVar(&c.TLSCert, "tls-cert", c.TLSCert, "PEM certificate chain (reloaded on SIGHUP or change)")
	fs.StringVar(&c.TLSKey, "tls-key", c.TLSKey, "PEM private key for -tls-cert")
	fs.Var((*listValue)(&c.ACMEDomains), "acme-domains", "comma-separated domain names to get certificates for via ACME")
	fs.StringVar(&c.ACMEEmail, "acme-email", c.ACMEEmail, "ACME account contact e-mail")
	fs.StringVar(&c.ACMEDir, "acme-directory", c.ACMEDir, "ACME directory URL (default: Let's Encrypt production)")

	fs.StringVar(&c.ServerName, "server-name", c.ServerName, "server display name")
	fs.StringVar(&c.WelcomeText, "welcome-text", c.WelcomeText, "welcome text shown after joining")
	fs.StringVar(&c.WelcomeTextFile, "welcome-text-file", c.WelcomeTextFile, "read the welcome text from this file")
	fs.StringVar(&c.ServerPassword, "server-password", c.ServerPassword, "password required from unregistered users")
	fs.BoolVar(&c.RegisteredOnly, "registered-only", c.RegisteredOnly, "only admit registered users")
	fs.StringVar(&c.AdminToken, "admin-token", c.AdminToken, "admin bootstrap token (default: generated and logged on first start)")
	fs.Var((*listValue)(&c.AdminFingerprints), "admin-fingerprints", "comma-separated identity fingerprints with superuser rights")
	uintVar(fs, &c.MaxUsers, "max-users", "maximum concurrent users")

	uintVar(fs, &c.MaxBandwidth, "max-bandwidth", "maximum voice bandwidth per user, bits per second")
	fs.Uint64Var(&c.UplinkBandwidth, "uplink-bandwidth", c.UplinkBandwidth, "the server's outgoing link capacity, bits per second; the admin status window warns near it (0 = unknown)")
	uintVar(fs, &c.TextMessageLength, "text-message-length", "maximum text message length, bytes")
	uintVar(fs, &c.MaxAvatarBytes, "max-avatar-bytes", "maximum avatar size, bytes")
	uintVar(fs, &c.MaxAttachmentBytes, "max-attachment-bytes", "maximum attachment size, bytes")
	uintVar(fs, &c.BlobUploadBytesPerMinute, "blob-upload-bytes-per-minute", "blob upload bytes per minute per session (0 = unlimited)")
	fs.Uint64Var(&c.BlobUploadsInFlightBytes, "blob-uploads-in-flight-bytes", c.BlobUploadsInFlightBytes, "declared bytes of all blob uploads in progress (0 = unlimited)")
	fs.Uint64Var(&c.BlobStoreMaxBytes, "blob-store-max-bytes", c.BlobStoreMaxBytes, "total bytes of stored blobs (0 = unlimited)")
	fs.DurationVar(&c.BlobGCAge, "blob-gc-age", c.BlobGCAge, "delete unreferenced blobs not stored or fetched for this long")
	fs.DurationVar(&c.GuestAvatarRetention, "guest-avatar-retention", c.GuestAvatarRetention, "forget a guest's remembered avatar after this long without the guest connecting")
	uintVar(fs, &c.GuestAvatarMax, "guest-avatar-max", "most guest avatars remembered; the least recently used are forgotten first (0 = no limit)")
	fs.DurationVar(&c.AccountRetention, "account-retention", c.AccountRetention, "delete a registered account after this long without it connecting; online, admin and other ACL-named accounts are kept (0 = never)")
	uintVar(fs, &c.MaxRegisteredUsers, "max-registered-users", "most registered accounts; registering more is refused (0 = no limit)")
	uintVar(fs, &c.MaxCommentLength, "max-comment-length", "maximum comment / channel description length, bytes")
	uintVar(fs, &c.InlineTextThreshold, "inline-text-threshold", "comments/descriptions longer than this are sent by hash")
	uintVar(fs, &c.MessageLimit, "message-limit", "text messages per second per user")
	uintVar(fs, &c.MessageBurst, "message-burst", "text message burst per user")
	uintVar(fs, &c.PluginMessageLimit, "plugin-message-limit", "plugin messages per second per user")
	uintVar(fs, &c.PluginMessageBurst, "plugin-message-burst", "plugin message burst per user")
	uintVar(fs, &c.ChannelNestingLimit, "channel-nesting-limit", "maximum channel depth")
	uintVar(fs, &c.ChannelCountLimit, "channel-count-limit", "maximum number of channels")
	uintVar(fs, &c.MaxListenersPerChannel, "max-listeners-per-channel", "maximum listeners per channel (0 = unlimited)")
	uintVar(fs, &c.MaxListenersPerUser, "max-listeners-per-user", "maximum channels one user may listen to (0 = unlimited)")
	fs.StringVar(&c.UsernameRegex, "username-regex", c.UsernameRegex, "regular expression a username must match entirely")
	fs.StringVar(&c.ChannelNameRegex, "channel-name-regex", c.ChannelNameRegex, "regular expression a channel name must match entirely")
	uintVar(fs, &c.DefaultChannel, "default-channel", "channel id new users join")
	fs.BoolVar(&c.RememberChannel, "remember-channel", c.RememberChannel, "registered users rejoin their last channel")

	fs.BoolVar(&c.ScreenShare, "screen-share", c.ScreenShare, "relay screen shares (VP9 video + Opus audio)")
	uintVar(fs, &c.MaxVideoBandwidth, "max-video-bandwidth", "maximum screen share video bandwidth per share, bits per second")
	uintVar(fs, &c.MaxVideoFrameBytes, "max-video-frame-bytes", "largest encoded screen share video frame, bytes")
	uintVar(fs, &c.MaxVideoWidth, "max-video-width", "largest screen share width, pixels (even)")
	uintVar(fs, &c.MaxVideoHeight, "max-video-height", "largest screen share height, pixels (even)")
	uintVar(fs, &c.MaxVideoFPS, "max-video-fps", "highest screen share frame rate")
	uintVar(fs, &c.MaxScreenSharesPerChannel, "max-screen-shares-per-channel", "maximum concurrent screen shares in one channel")
	uintVar(fs, &c.MaxShareAudioBandwidth, "max-share-audio-bandwidth", "maximum screen share audio bandwidth per share, bits per second")
	fs.StringVar(&c.VideoTranscode, "video-transcode", c.VideoTranscode, "add a server-transcoded low layer to screen shares: auto (when the ffmpeg binary resolves), on or off")
	fs.StringVar(&c.FFmpeg, "ffmpeg", c.FFmpeg, "ffmpeg binary for -video-transcode (a name looked up in PATH, or a path)")
	uintVar(fs, &c.VideoTranscodeMax, "video-transcode-max", "most screen share transcoders running at once")

	fs.BoolVar(&c.Camera, "camera", c.Camera, "relay camera video (VP9)")
	uintVar(fs, &c.MaxCameraBandwidth, "max-camera-bandwidth", "maximum video bandwidth per camera (all its layers), bits per second")
	uintVar(fs, &c.MaxCameraFrameBytes, "max-camera-frame-bytes", "largest encoded camera video frame, bytes")
	uintVar(fs, &c.MaxCameraWidth, "max-camera-width", "largest camera long side, pixels (even; either orientation)")
	uintVar(fs, &c.MaxCameraHeight, "max-camera-height", "largest camera short side, pixels (even; either orientation)")
	uintVar(fs, &c.MaxCameraFPS, "max-camera-fps", "highest camera frame rate")
	uintVar(fs, &c.MaxCamerasPerChannel, "max-cameras-per-channel", "maximum concurrent cameras in one channel")
	fs.BoolVar(&c.CameraTranscode, "camera-transcode", c.CameraTranscode, "add a server-transcoded low layer to cameras larger than 320x180 (needs -video-transcode on or auto with ffmpeg)")
	uintVar(fs, &c.CameraTranscodeMax, "camera-transcode-max", "most camera transcoders running at once")

	fs.BoolVar(&c.Classic, "mumble-classic", c.Classic, "accept classic Mumble clients (their audio is decrypted by the server: not end-to-end encrypted)")
	fs.StringVar(&c.ClassicListen, "mumble-classic-listen", c.ClassicListen, "host:port for classic Mumble clients, TCP (TLS control) and UDP (voice)")
	fs.StringVar(&c.ClassicTLSCert, "mumble-classic-tls-cert", c.ClassicTLSCert, "PEM certificate chain for the classic port only (default: the HTTPS certificate); reloaded on change")
	fs.StringVar(&c.ClassicTLSKey, "mumble-classic-tls-key", c.ClassicTLSKey, "PEM private key for -mumble-classic-tls-cert")
	fs.BoolVar(&c.AllowRecording, "allow-recording", c.AllowRecording, "allow clients to record")
	fs.BoolVar(&c.SuggestPositional, "suggest-positional", c.SuggestPositional, "suggest clients enable positional audio")
	fs.BoolVar(&c.SuggestPushToTalk, "suggest-push-to-talk", c.SuggestPushToTalk, "suggest clients use push-to-talk")

	fs.StringVar(&c.LogLevel, "log-level", c.LogLevel, "debug, info, warn or error")
	fs.StringVar(&c.LogFormat, "log-format", c.LogFormat, "text or json")
	fs.StringVar(&c.WebDir, "web-dir", c.WebDir, "serve the web client from this directory instead of the embedded build (development)")
}

// TLSMode says where certificates come from.
type TLSMode string

const (
	// TLSDev: self-signed TCP certificate + rotating QUIC certificate whose
	// hashes are published in /api/v1/info.
	TLSDev TLSMode = "dev"
	// TLSFiles: -tls-cert / -tls-key for both listeners.
	TLSFiles TLSMode = "files"
	// TLSACME: autocert for -acme-domains on both listeners.
	TLSACME TLSMode = "acme"
)

// TLSMode reports the configured certificate source.
func (c *Config) TLSMode() TLSMode {
	switch {
	case len(c.ACMEDomains) > 0:
		return TLSACME
	case c.TLSCert != "" || c.TLSKey != "":
		return TLSFiles
	}
	return TLSDev
}

// Validate checks the configuration for contradictions and malformed values.
// It does no I/O (WelcomeTextFile is read by Welcome).
func (c *Config) Validate() error {
	var errs []error
	bad := func(format string, a ...any) { errs = append(errs, fmt.Errorf(format, a...)) }

	if _, _, err := net.SplitHostPort(c.Listen); err != nil {
		bad("-listen %q: %v", c.Listen, err)
	}
	if c.PublicURL != "" {
		u, err := url.Parse(c.PublicURL)
		if err != nil || u.Scheme != "https" || u.Host == "" {
			bad("-public-url %q: must be an https:// URL", c.PublicURL)
		}
	}
	for _, o := range c.AllowedOrigins {
		u, err := url.Parse(o)
		if err != nil || u.Scheme == "" || u.Host == "" || (u.Path != "" && u.Path != "/") {
			bad("-allowed-origins: %q is not an origin (scheme://host[:port])", o)
		}
	}
	for _, p := range c.TrustedProxies {
		if !isAddrOrPrefix(p) {
			bad("-trusted-proxies: %q is not an IP address or CIDR", p)
		}
	}
	if c.DataDir == "" {
		bad("-data-dir must not be empty")
	}
	if (c.TLSCert == "") != (c.TLSKey == "") {
		bad("-tls-cert and -tls-key must be given together")
	}
	if len(c.ACMEDomains) > 0 && c.TLSCert != "" {
		bad("-acme-domains and -tls-cert are mutually exclusive")
	}
	for _, fp := range c.AdminFingerprints {
		if !isFingerprint(fp) {
			bad("-admin-fingerprints: %q is not a 64-character lowercase hex SHA-256", fp)
		}
	}
	if c.MaxCommentLength == 0 || c.MaxCommentLength > MaxTextLength {
		bad("-max-comment-length must be between 1 and %d", MaxTextLength)
	}
	// The runtime settings (settings.go), checked by the same rules as
	// ServerConfigSet.
	for _, s := range Settings {
		if s.check != nil {
			if why := s.check(c); why != "" {
				bad("-%s %s", s.Flag, why)
			}
		}
	}
	if c.BlobUploadsInFlightBytes != 0 && c.BlobUploadsInFlightBytes < uint64(c.MaxBlobBytes()) {
		bad("-blob-uploads-in-flight-bytes must be 0 or at least the largest blob limit (%d)", c.MaxBlobBytes())
	}
	if c.BlobGCAge < time.Minute {
		bad("-blob-gc-age must be at least 1m")
	}
	if c.GuestAvatarRetention < time.Hour {
		bad("-guest-avatar-retention must be at least 1h")
	}
	if c.AccountRetention != 0 && c.AccountRetention < time.Hour {
		bad("-account-retention must be 0 (never) or at least 1h")
	}
	if c.PluginMessageBurst == 0 {
		bad("-plugin-message-burst must be at least 1")
	}
	if c.ChannelCountLimit == 0 {
		bad("-channel-count-limit must be at least 1")
	}
	if c.HTTPListen != "" {
		host, _, err := net.SplitHostPort(c.HTTPListen)
		if ip := net.ParseIP(host); err != nil || ip == nil || !ip.IsLoopback() {
			bad("-http-listen %q: want a loopback address and port (e.g. 127.0.0.1:8080): plain HTTP must never leave the machine", c.HTTPListen)
		}
	}
	if c.Classic {
		if _, _, err := net.SplitHostPort(c.ClassicListen); err != nil {
			bad("-mumble-classic-listen %q: %v", c.ClassicListen, err)
		}
		if (c.ClassicTLSCert == "") != (c.ClassicTLSKey == "") {
			bad("-mumble-classic-tls-cert and -mumble-classic-tls-key go together")
		}
	}
	if _, err := CompileFull(c.UsernameRegex); err != nil {
		bad("-username-regex: %v", err)
	}
	if _, err := CompileFull(c.ChannelNameRegex); err != nil {
		bad("-channel-name-regex: %v", err)
	}
	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		bad("-log-level %q: want debug, info, warn or error", c.LogLevel)
	}
	switch c.VideoTranscode {
	case "auto", "on", "off":
	default:
		bad("-video-transcode %q: want auto, on or off", c.VideoTranscode)
	}
	if c.VideoTranscode != "off" && (c.FFmpeg == "" || c.VideoTranscodeMax == 0) {
		bad("-video-transcode %s needs -ffmpeg and a -video-transcode-max of at least 1", c.VideoTranscode)
	}
	if c.CameraTranscode && c.CameraTranscodeMax == 0 {
		bad("-camera-transcode needs a -camera-transcode-max of at least 1")
	}
	switch c.LogFormat {
	case "text", "json":
	default:
		bad("-log-format %q: want text or json", c.LogFormat)
	}
	return errors.Join(errs...)
}

// MaxBlobBytes is the largest blob any upload purpose allows.
func (c *Config) MaxBlobBytes() uint32 {
	return max(c.MaxAvatarBytes, c.MaxAttachmentBytes, c.MaxCommentLength)
}

// Welcome returns the welcome text, reading WelcomeTextFile when set.
func (c *Config) Welcome() (string, error) {
	if c.WelcomeTextFile == "" {
		return c.WelcomeText, nil
	}
	b, err := os.ReadFile(c.WelcomeTextFile)
	if err != nil {
		return "", fmt.Errorf("-welcome-text-file: %w", err)
	}
	return string(b), nil
}

// CompileFull compiles expr anchored so it must match the whole string.
func CompileFull(expr string) (*regexp.Regexp, error) {
	return regexp.Compile(`^(?:` + expr + `)$`)
}

func isAddrOrPrefix(s string) bool {
	if _, err := netip.ParsePrefix(s); err == nil {
		return true
	}
	_, err := netip.ParseAddr(s)
	return err == nil
}

func isFingerprint(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, r := range s {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return false
		}
	}
	return true
}

// listValue is a comma-separated flag.Value. Setting it replaces the list.
type listValue []string

func (l *listValue) String() string { return strings.Join(*l, ",") }

func (l *listValue) Set(s string) error {
	*l = nil
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			*l = append(*l, p)
		}
	}
	return nil
}

// uint32Value is a flag.Value for uint32 fields.
type uint32Value uint32

func (u *uint32Value) String() string { return fmt.Sprint(uint32(*u)) }

func (u *uint32Value) Set(s string) error {
	var v uint64
	if _, err := fmt.Sscan(s, &v); err != nil || v > 0xffffffff || strings.TrimSpace(s) != fmt.Sprint(v) {
		return fmt.Errorf("want an unsigned 32-bit integer")
	}
	*u = uint32Value(v)
	return nil
}

func uintVar(fs *flag.FlagSet, p *uint32, name, usage string) {
	fs.Var((*uint32Value)(p), name, usage)
}
