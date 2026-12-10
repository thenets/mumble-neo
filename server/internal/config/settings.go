package config

// Runtime settings: the part of the configuration a server admin may change
// while the server runs (ServerConfigSet, docs/protocol.md). The store's
// config table holds what an admin set, keyed by flag name with the value in
// flag syntax; a stored value wins over the flag, and a setting with no
// stored value keeps following its flag (docs/configuration.md).

import (
	"flag"
	"fmt"
	"strings"
)

// Hard limits of the runtime settings, for flags and ServerConfigSet alike.
const (
	MaxServerNameBytes  = 128
	MaxUsersLimit       = 100_000
	MinBandwidth        = 8000
	MaxBandwidthLimit   = 1_000_000
	MaxTextLength       = 200_000
	MaxAvatarBytesLimit = 16 << 20
	MaxAttachBytesLimit = 256 << 20
	MaxMessageLimit     = 1000
	MaxMessageBurst     = 10_000
	MaxChannelNesting   = 1000
	// MaxRegisteredUsersLimit bounds -max-registered-users (0 = no limit).
	MaxRegisteredUsersLimit = 1_000_000
	welcomeTextFlag         = "welcome-text"
)

// Setting is one runtime setting.
type Setting struct {
	// Flag is the flag name, also the key in the store's config table.
	Flag string
	// Field is the ServerConfigSet field name (and what reset lists).
	Field string
	// check says why c's value is out of range ("" when it is fine); nil
	// for settings without a range of their own.
	check func(c *Config) string
}

// Settings lists every runtime setting, in ServerConfigSet field order.
var Settings = []Setting{
	{Flag: "server-name", Field: "server_name", check: func(c *Config) string {
		switch {
		case strings.TrimSpace(c.ServerName) == "":
			return "must not be empty"
		case len(c.ServerName) > MaxServerNameBytes:
			return fmt.Sprintf("must be at most %d bytes", MaxServerNameBytes)
		}
		return ""
	}},
	{Flag: "max-users", Field: "max_users", check: func(c *Config) string {
		return inRange(c.MaxUsers, 1, MaxUsersLimit)
	}},
	{Flag: "registered-only", Field: "registered_only"},
	{Flag: "max-bandwidth", Field: "max_bandwidth", check: func(c *Config) string {
		return inRange(c.MaxBandwidth, MinBandwidth, MaxBandwidthLimit)
	}},
	{Flag: "allow-recording", Field: "allow_recording"},
	{Flag: "screen-share", Field: "screen_share_enabled", check: checkScreenShare},
	{Flag: "text-message-length", Field: "text_message_length", check: func(c *Config) string {
		return inRange(c.TextMessageLength, 1, MaxTextLength)
	}},
	{Flag: "max-attachment-bytes", Field: "max_attachment_bytes", check: func(c *Config) string {
		return inRange(c.MaxAttachmentBytes, 0, MaxAttachBytesLimit)
	}},
	{Flag: "max-avatar-bytes", Field: "max_avatar_bytes", check: func(c *Config) string {
		return inRange(c.MaxAvatarBytes, 0, MaxAvatarBytesLimit)
	}},
	{Flag: "message-limit", Field: "message_limit", check: func(c *Config) string {
		return inRange(c.MessageLimit, 0, MaxMessageLimit)
	}},
	{Flag: "message-burst", Field: "message_burst", check: func(c *Config) string {
		return inRange(c.MessageBurst, 1, MaxMessageBurst)
	}},
	{Flag: "channel-nesting-limit", Field: "channel_nesting_limit", check: func(c *Config) string {
		return inRange(c.ChannelNestingLimit, 1, MaxChannelNesting)
	}},
	// The welcome text's length is checked where it is set (against
	// -max-comment-length), not here: a -welcome-text-file is not read by
	// Validate, and a long one from the flags must keep working.
	{Flag: welcomeTextFlag, Field: "welcome_text"},
	{Flag: "camera", Field: "camera_enabled", check: checkCamera},
	{Flag: "max-registered-users", Field: "max_registered_users", check: func(c *Config) string {
		return inRange(c.MaxRegisteredUsers, 0, MaxRegisteredUsersLimit)
	}},
}

// SettingByField finds a runtime setting by its ServerConfigSet field name.
func SettingByField(field string) (Setting, bool) {
	for _, s := range Settings {
		if s.Field == field {
			return s, true
		}
	}
	return Setting{}, false
}

// SettingByFlag finds a runtime setting by its flag name.
func SettingByFlag(name string) (Setting, bool) {
	for _, s := range Settings {
		if s.Flag == name {
			return s, true
		}
	}
	return Setting{}, false
}

func inRange(v, lo, hi uint32) string {
	if v < lo || v > hi {
		return fmt.Sprintf("must be between %d and %d", lo, hi)
	}
	return ""
}

// MaxCamerasPerChannelLimit bounds -max-cameras-per-channel (and is the
// most entries a CameraWatch may carry).
const MaxCamerasPerChannelLimit = 64

// checkCamera: with cameras on, the (flag-only) camera limits must hold.
func checkCamera(c *Config) string {
	if !c.Camera {
		return ""
	}
	switch {
	case c.MaxCameraWidth < 16 || c.MaxCameraWidth > 3840 || c.MaxCameraWidth%2 != 0 ||
		c.MaxCameraHeight < 16 || c.MaxCameraHeight > c.MaxCameraWidth || c.MaxCameraHeight%2 != 0:
		return fmt.Sprintf("needs an even -max-camera-width of 16..3840 and an even -max-camera-height of 16..-max-camera-width (%dx%d)", c.MaxCameraWidth, c.MaxCameraHeight)
	case c.MaxCameraFPS == 0 || c.MaxCameraFPS > 60:
		return fmt.Sprintf("needs -max-camera-fps of 1..60 (%d)", c.MaxCameraFPS)
	case c.MaxCameraBandwidth < 100_000:
		return fmt.Sprintf("needs -max-camera-bandwidth of at least 100000 bit/s (%d)", c.MaxCameraBandwidth)
	case c.MaxCameraFrameBytes < 16<<10 || c.MaxCameraFrameBytes > 16<<20:
		return fmt.Sprintf("needs -max-camera-frame-bytes of 16 KiB..16 MiB (%d)", c.MaxCameraFrameBytes)
	case c.MaxCamerasPerChannel == 0 || c.MaxCamerasPerChannel > MaxCamerasPerChannelLimit:
		return fmt.Sprintf("needs -max-cameras-per-channel of 1..%d (%d)", MaxCamerasPerChannelLimit, c.MaxCamerasPerChannel)
	}
	return ""
}

// checkScreenShare: with sharing on, the (flag-only) video limits must hold.
func checkScreenShare(c *Config) string {
	if !c.ScreenShare {
		return ""
	}
	switch {
	case c.MaxVideoWidth < 16 || c.MaxVideoWidth > 7680 || c.MaxVideoWidth%2 != 0 ||
		c.MaxVideoHeight < 16 || c.MaxVideoHeight > 4320 || c.MaxVideoHeight%2 != 0:
		return "needs -max-video-width (16..7680) and -max-video-height (16..4320) even and in range"
	case c.MaxVideoFPS == 0 || c.MaxVideoFPS > 60:
		return "needs -max-video-fps between 1 and 60"
	case c.MaxVideoBandwidth < 100_000:
		return fmt.Sprintf("needs -max-video-bandwidth of at least 100000 bit/s (%d)", c.MaxVideoBandwidth)
	case c.MaxVideoFrameBytes < 16<<10 || c.MaxVideoFrameBytes > 16<<20:
		return "needs -max-video-frame-bytes between 16 KiB and 16 MiB"
	case c.MaxScreenSharesPerChannel == 0:
		return "needs -max-screen-shares-per-channel of at least 1"
	case c.MaxShareAudioBandwidth < 16000:
		return fmt.Sprintf("needs -max-share-audio-bandwidth of at least 16000 bit/s (%d)", c.MaxShareAudioBandwidth)
	}
	return ""
}

// CheckSettings validates c's runtime settings and returns the first
// problem, naming the setting by its ServerConfigSet field.
func (c *Config) CheckSettings() error {
	for _, s := range Settings {
		if s.check == nil {
			continue
		}
		if why := s.check(c); why != "" {
			return fmt.Errorf("%s %s", s.Field, why)
		}
	}
	if c.BlobUploadsInFlightBytes != 0 && c.BlobUploadsInFlightBytes < uint64(c.MaxBlobBytes()) {
		return fmt.Errorf("max_attachment_bytes and max_avatar_bytes must not exceed -blob-uploads-in-flight-bytes (%d)", c.BlobUploadsInFlightBytes)
	}
	return nil
}

// Clone returns a copy of c. The list fields are shared: nothing changes
// them after start.
func (c *Config) Clone() *Config {
	cp := *c
	return &cp
}

// SetSetting parses value in the flag syntax of the runtime setting name
// into c. Setting the welcome text drops -welcome-text-file, which would
// otherwise win.
func (c *Config) SetSetting(name, value string) error {
	if _, ok := SettingByFlag(name); !ok {
		return fmt.Errorf("-%s is not a runtime setting", name)
	}
	fs := flag.NewFlagSet("settings", flag.ContinueOnError)
	c.RegisterFlags(fs)
	if err := fs.Set(name, value); err != nil {
		return fmt.Errorf("-%s %q: %w", name, value, err)
	}
	if name == welcomeTextFlag {
		c.WelcomeTextFile = ""
	}
	return nil
}

// SettingValue is c's value of the runtime setting name in flag syntax.
func (c *Config) SettingValue(name string) string {
	fs := flag.NewFlagSet("settings", flag.ContinueOnError)
	c.RegisterFlags(fs)
	if f := fs.Lookup(name); f != nil {
		return f.Value.String()
	}
	return ""
}

// ResetSetting puts the runtime setting name back to its value in base
// (the flag configuration).
func (c *Config) ResetSetting(name string, base *Config) error {
	if _, ok := SettingByFlag(name); !ok {
		return fmt.Errorf("-%s is not a runtime setting", name)
	}
	if name == welcomeTextFlag {
		c.WelcomeText, c.WelcomeTextFile = base.WelcomeText, base.WelcomeTextFile
		return nil
	}
	return c.SetSetting(name, base.SettingValue(name))
}

// WithStored returns a copy of c with the stored runtime settings applied,
// one at a time: a key that is not a runtime setting, does not parse, or
// would make the configuration invalid (the flags changed since it was
// stored) is skipped and reported in skipped; the rest still apply.
func (c *Config) WithStored(stored map[string]string) (out *Config, skipped []error) {
	out = c.Clone()
	for _, s := range Settings {
		v, ok := stored[s.Flag]
		if !ok {
			continue
		}
		next := out.Clone()
		if err := next.SetSetting(s.Flag, v); err != nil {
			skipped = append(skipped, err)
			continue
		}
		if err := next.CheckSettings(); err != nil {
			skipped = append(skipped, fmt.Errorf("stored -%s %q: %w", s.Flag, v, err))
			continue
		}
		if err := next.Validate(); err != nil {
			skipped = append(skipped, fmt.Errorf("stored -%s %q: %w", s.Flag, v, err))
			continue
		}
		out = next
	}
	for k := range stored {
		if _, ok := SettingByFlag(k); !ok {
			skipped = append(skipped, fmt.Errorf("stored -%s is not a runtime setting", k))
		}
	}
	return out, skipped
}
