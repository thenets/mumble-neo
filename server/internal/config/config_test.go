package config

import (
	"flag"
	"strings"
	"testing"
	"time"
)

func TestDefaultsValidate(t *testing.T) {
	c := Default()
	if err := c.Validate(); err != nil {
		t.Fatalf("defaults do not validate: %v", err)
	}
	if c.TLSMode() != TLSDev {
		t.Fatalf("default TLS mode %q", c.TLSMode())
	}
	if c.AccountRetention != 365*24*time.Hour || c.MaxRegisteredUsers != 1000 {
		t.Fatalf("account defaults: retention %v, max %d", c.AccountRetention, c.MaxRegisteredUsers)
	}
	c.AccountRetention, c.MaxRegisteredUsers = 0, 0 // both disabled
	if err := c.Validate(); err != nil {
		t.Fatalf("disabled account limits do not validate: %v", err)
	}
}

func TestFlags(t *testing.T) {
	c := Default()
	fs := flag.NewFlagSet("t", flag.ContinueOnError)
	c.RegisterFlags(fs)
	err := fs.Parse([]string{"-listen", "0.0.0.0:9443", "-max-users", "7", "-allowed-origins", "https://a.example, https://b.example",
		"-admin-fingerprints", strings.Repeat("ab", 32), "-registered-only"})
	if err != nil {
		t.Fatal(err)
	}
	if c.Listen != "0.0.0.0:9443" || c.MaxUsers != 7 || len(c.AllowedOrigins) != 2 || !c.RegisteredOnly || len(c.AdminFingerprints) != 1 {
		t.Fatalf("flags not applied: %+v", c)
	}
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	if err := fs.Parse([]string{"-max-users", "-1"}); err == nil {
		t.Fatal("negative uint accepted")
	}
}

func TestEveryFlagDocumented(t *testing.T) {
	c := Default()
	fs := flag.NewFlagSet("t", flag.ContinueOnError)
	c.RegisterFlags(fs)
	want := []string{"listen", "data-dir", "tls-cert", "tls-key", "acme-domains", "acme-email", "allowed-origins", "allow-any-origin",
		"server-name", "welcome-text", "welcome-text-file", "server-password", "registered-only", "admin-token", "admin-fingerprints",
		"max-users", "max-bandwidth", "text-message-length", "max-avatar-bytes", "max-attachment-bytes", "max-comment-length",
		"message-limit", "message-burst", "plugin-message-limit", "plugin-message-burst", "channel-nesting-limit",
		"channel-count-limit", "max-listeners-per-channel", "max-listeners-per-user", "username-regex", "channel-name-regex",
		"default-channel", "remember-channel", "allow-recording", "suggest-positional", "suggest-push-to-talk", "log-level", "log-format",
		"guest-avatar-retention", "guest-avatar-max", "account-retention", "max-registered-users"}
	for _, name := range want {
		f := fs.Lookup(name)
		if f == nil {
			t.Errorf("flag -%s missing", name)
		} else if f.Usage == "" {
			t.Errorf("flag -%s has no usage", name)
		}
	}
}

func TestValidateRejects(t *testing.T) {
	cases := map[string]func(*Config){
		"listen":      func(c *Config) { c.Listen = "nope" },
		"tls pair":    func(c *Config) { c.TLSCert = "a.pem" },
		"acme+files":  func(c *Config) { c.ACMEDomains = []string{"x"}; c.TLSCert, c.TLSKey = "a", "b" },
		"fingerprint": func(c *Config) { c.AdminFingerprints = []string{"ABC"} },
		"regex":       func(c *Config) { c.UsernameRegex = "(" },
		"origin":      func(c *Config) { c.AllowedOrigins = []string{"example.com"} },
		"public url":  func(c *Config) { c.PublicURL = "http://x" },
		"log level":   func(c *Config) { c.LogLevel = "loud" },
		"bandwidth":   func(c *Config) { c.MaxBandwidth = 100 },
		"http listen": func(c *Config) { c.HTTPListen = "0.0.0.0:8080" },
		"classic tls": func(c *Config) { c.ClassicTLSCert = "a.pem" },
		"transcode":   func(c *Config) { c.VideoTranscode = "maybe" },
		"transcodes":  func(c *Config) { c.VideoTranscodeMax = 0 },
		"retention":   func(c *Config) { c.AccountRetention = time.Minute },
	}
	for name, mutate := range cases {
		c := Default()
		mutate(&c)
		if err := c.Validate(); err == nil {
			t.Errorf("%s: invalid config accepted", name)
		}
	}
}

func TestDefaultRegexes(t *testing.T) {
	c := Default()
	u, _ := CompileFull(c.UsernameRegex)
	ch, _ := CompileFull(c.ChannelNameRegex)
	if !u.MatchString("Alice [AFK]") || u.MatchString("bad/name") || u.MatchString("") {
		t.Fatal("username regex")
	}
	if !ch.MatchString("Room #1") || ch.MatchString("a/b") {
		t.Fatal("channel name regex")
	}
}
