package config

import (
	"flag"
	"strings"
	"testing"
)

func TestSettingsAreFlags(t *testing.T) {
	c := Default()
	fs := flag.NewFlagSet("t", flag.ContinueOnError)
	c.RegisterFlags(fs)
	fields := map[string]bool{}
	for _, s := range Settings {
		if fs.Lookup(s.Flag) == nil {
			t.Errorf("setting -%s is not a flag", s.Flag)
		}
		if fields[s.Field] {
			t.Errorf("field %s listed twice", s.Field)
		}
		fields[s.Field] = true
		if got, ok := SettingByField(s.Field); !ok || got.Flag != s.Flag {
			t.Errorf("SettingByField(%s) = %v, %v", s.Field, got.Flag, ok)
		}
	}
	if _, ok := SettingByFlag("listen"); ok {
		t.Fatal("-listen is a runtime setting")
	}
}

func TestSetSettingRoundTrip(t *testing.T) {
	c := Default()
	cases := map[string]string{
		"server-name": "Den", "max-users": "7", "registered-only": "true", "max-bandwidth": "64000",
		"allow-recording": "true", "screen-share": "false", "text-message-length": "100",
		"max-attachment-bytes": "1024", "max-avatar-bytes": "2048", "message-limit": "3",
		"message-burst": "9", "channel-nesting-limit": "4", "welcome-text": "hi **there**",
	}
	for name, v := range cases {
		if err := c.SetSetting(name, v); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := c.SettingValue(name); got != v {
			t.Errorf("%s = %q, want %q", name, got, v)
		}
	}
	if c.ServerName != "Den" || c.MaxUsers != 7 || !c.RegisteredOnly || c.ScreenShare || c.ChannelNestingLimit != 4 {
		t.Fatalf("not applied: %+v", c)
	}
	if err := c.SetSetting("max-users", "lots"); err == nil {
		t.Fatal("bad number accepted")
	}
	if err := c.SetSetting("listen", ":1"); err == nil {
		t.Fatal("non-runtime flag accepted")
	}
}

func TestWelcomeSettingBeatsFile(t *testing.T) {
	base := Default()
	base.WelcomeText, base.WelcomeTextFile = "flag", "/nonexistent/welcome.md"
	c := base.Clone()
	if err := c.SetSetting("welcome-text", "stored"); err != nil {
		t.Fatal(err)
	}
	if w, err := c.Welcome(); err != nil || w != "stored" {
		t.Fatalf("Welcome() = %q, %v", w, err)
	}
	if err := c.ResetSetting("welcome-text", &base); err != nil {
		t.Fatal(err)
	}
	if c.WelcomeText != "flag" || c.WelcomeTextFile != base.WelcomeTextFile {
		t.Fatalf("reset: %q %q", c.WelcomeText, c.WelcomeTextFile)
	}
}

func TestResetSetting(t *testing.T) {
	base := Default()
	base.MaxUsers = 12
	c := base.Clone()
	_ = c.SetSetting("max-users", "50")
	if err := c.ResetSetting("max-users", &base); err != nil || c.MaxUsers != 12 {
		t.Fatalf("reset: %d %v", c.MaxUsers, err)
	}
}

func TestCheckSettings(t *testing.T) {
	cases := []struct {
		field  string
		mutate func(*Config)
	}{
		{"server_name", func(c *Config) { c.ServerName = "  " }},
		{"server_name", func(c *Config) { c.ServerName = strings.Repeat("x", MaxServerNameBytes+1) }},
		{"max_users", func(c *Config) { c.MaxUsers = 0 }},
		{"max_users", func(c *Config) { c.MaxUsers = MaxUsersLimit + 1 }},
		{"max_bandwidth", func(c *Config) { c.MaxBandwidth = 100 }},
		{"text_message_length", func(c *Config) { c.TextMessageLength = 0 }},
		{"max_attachment_bytes", func(c *Config) { c.MaxAttachmentBytes = MaxAttachBytesLimit + 1 }},
		{"max_avatar_bytes", func(c *Config) { c.MaxAvatarBytes = MaxAvatarBytesLimit + 1 }},
		{"message_limit", func(c *Config) { c.MessageLimit = MaxMessageLimit + 1 }},
		{"message_burst", func(c *Config) { c.MessageBurst = 0 }},
		{"channel_nesting_limit", func(c *Config) { c.ChannelNestingLimit = 0 }},
		{"max_registered_users", func(c *Config) { c.MaxRegisteredUsers = MaxRegisteredUsersLimit + 1 }},
		{"screen_share_enabled", func(c *Config) { c.MaxVideoFPS = 0 }},
		{"camera_enabled", func(c *Config) { c.MaxCameraFPS = 0 }},
		{"camera_enabled", func(c *Config) { c.MaxCameraHeight = c.MaxCameraWidth + 2 }},
		{"camera_enabled", func(c *Config) { c.MaxCamerasPerChannel = MaxCamerasPerChannelLimit + 1 }},
		{"camera_enabled", func(c *Config) { c.MaxCameraBandwidth = 1000 }},
		{"max_attachment_bytes and max_avatar_bytes", func(c *Config) {
			c.MaxAttachmentBytes = uint32(c.BlobUploadsInFlightBytes) + 1
		}},
	}
	for _, tc := range cases {
		c := Default()
		tc.mutate(&c)
		err := c.CheckSettings()
		if err == nil || !strings.HasPrefix(err.Error(), tc.field+" ") {
			t.Errorf("%s: got %v", tc.field, err)
		}
		if c.Validate() == nil {
			t.Errorf("%s: Validate accepted it", tc.field)
		}
	}
	c := Default()
	c.ScreenShare, c.MaxVideoFPS = false, 0 // the video limits do not matter while sharing is off
	c.Camera, c.MaxCameraFPS = false, 0     // nor the camera limits while cameras are off
	if err := c.CheckSettings(); err != nil {
		t.Fatal(err)
	}
}

func TestWithStored(t *testing.T) {
	base := Default()
	stored := map[string]string{
		"max-users":     "9",
		"server-name":   "Stored",
		"message-burst": "0",     // out of range: skipped
		"max-bandwidth": "fast",  // does not parse: skipped
		"listen":        ":9999", // not a runtime setting: skipped
	}
	c, skipped := base.WithStored(stored)
	if c.MaxUsers != 9 || c.ServerName != "Stored" || c.MessageBurst != base.MessageBurst ||
		c.MaxBandwidth != base.MaxBandwidth || c.Listen != base.Listen {
		t.Fatalf("overlay: %+v", c)
	}
	if len(skipped) != 3 {
		t.Fatalf("skipped = %v", skipped)
	}
	if base.MaxUsers != 100 {
		t.Fatal("base changed")
	}
}
