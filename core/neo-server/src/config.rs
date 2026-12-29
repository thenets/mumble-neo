//! The configuration the session layer reads (Go: `server/internal/config`):
//! the defaults of `config.Default()`, the flags that set them, and the
//! runtime settings an admin stored in the config table, which win over the
//! flags (`WithStored`).
//!
//! Only what joins, the snapshot and the permission engine use is here. The
//! flags are named as in Go and read in Go's syntax (`-registered-only`,
//! `-max-users 20`, `-camera=false`).

use std::collections::BTreeMap;

use regex::bytes::{Regex, RegexBuilder};

pub const MAX_SERVER_NAME_BYTES: usize = 128;
pub const MAX_USERS_LIMIT: u32 = 100_000;
pub const MIN_BANDWIDTH: u32 = 8000;
pub const MAX_BANDWIDTH_LIMIT: u32 = 1_000_000;
pub const MAX_TEXT_LENGTH: u32 = 200_000;
pub const MAX_AVATAR_BYTES_LIMIT: u32 = 16 << 20;
pub const MAX_ATTACH_BYTES_LIMIT: u32 = 256 << 20;
pub const MAX_MESSAGE_LIMIT: u32 = 1000;
pub const MAX_MESSAGE_BURST: u32 = 10_000;
pub const MAX_CHANNEL_NESTING: u32 = 1000;
pub const MAX_REGISTERED_USERS_LIMIT: u32 = 1_000_000;
pub const MAX_CAMERAS_PER_CHANNEL_LIMIT: u32 = 64;
const WELCOME_TEXT_FLAG: &str = "welcome-text";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub server_name: String,
    pub welcome_text: String,
    pub welcome_text_file: String,
    pub server_password: String,
    pub registered_only: bool,
    pub admin_token: String,
    /// Lower-case hex fingerprints with superuser rights.
    pub admin_fingerprints: Vec<String>,
    pub max_users: u32,
    pub max_bandwidth: u32,
    pub text_message_length: u32,
    pub max_avatar_bytes: u32,
    pub max_attachment_bytes: u32,
    pub blob_uploads_in_flight_bytes: u64,
    /// Blob upload bytes per minute per session (0 = unlimited).
    pub blob_upload_bytes_per_minute: u32,
    /// Total stored blob bytes (0 = unlimited).
    pub blob_store_max_bytes: u64,
    /// Unreferenced blobs not stored or fetched for this long are deleted.
    pub blob_gc_age: std::time::Duration,
    /// A guest's remembered avatar is forgotten after this long without the
    /// guest connecting.
    pub guest_avatar_retention: std::time::Duration,
    /// A registered account not used for this long is deleted, unless it is
    /// online, named in an ACL or holds an `-admin-fingerprints` key
    /// (zero = never).
    pub account_retention: std::time::Duration,
    pub max_comment_length: u32,
    pub inline_text_threshold: u32,
    pub max_registered_users: u32,
    pub message_limit: u32,
    pub message_burst: u32,
    pub plugin_message_limit: u32,
    pub plugin_message_burst: u32,
    pub channel_nesting_limit: u32,
    pub max_listeners_per_user: u32,
    pub max_listeners_per_channel: u32,
    pub channel_count_limit: u32,
    /// Most guest avatars remembered (0 = no limit).
    pub guest_avatar_max: u32,
    pub username_regex: String,
    pub channel_name_regex: String,
    pub default_channel: u32,
    pub remember_channel: bool,
    pub allow_recording: bool,
    pub suggest_positional: bool,
    pub suggest_push_to_talk: bool,
    pub screen_share: bool,
    pub max_video_bandwidth: u32,
    pub max_video_frame_bytes: u32,
    pub max_video_width: u32,
    pub max_video_height: u32,
    pub max_video_fps: u32,
    pub max_screen_shares_per_channel: u32,
    pub max_share_audio_bandwidth: u32,
    pub camera: bool,
    pub max_camera_bandwidth: u32,
    pub max_camera_frame_bytes: u32,
    pub max_camera_width: u32,
    pub max_camera_height: u32,
    pub max_camera_fps: u32,
    pub max_cameras_per_channel: u32,
    /// `-uplink-bandwidth`: the server's outgoing link capacity in bits/s
    /// (0 = unknown), reported in the status window's network section.
    pub uplink_bandwidth: u64,
    /// `-video-transcode-max`: screen share transcoders running at once.
    pub video_transcode_max: u32,
    /// `-camera-transcode`: cameras larger than 320x180 get a transcoded
    /// layer too (when transcoding is on).
    pub camera_transcode: bool,
    /// `-camera-transcode-max`: camera transcoders running at once.
    pub camera_transcode_max: u32,
}

impl Default for Config {
    /// `config.Default()`.
    fn default() -> Self {
        Config {
            server_name: "mumble-neo".into(),
            welcome_text: String::new(),
            welcome_text_file: String::new(),
            server_password: String::new(),
            registered_only: false,
            admin_token: String::new(),
            admin_fingerprints: Vec::new(),
            max_users: 100,
            max_bandwidth: 82000,
            text_message_length: 5000,
            max_avatar_bytes: 128 << 10,
            max_attachment_bytes: 4 << 20,
            blob_uploads_in_flight_bytes: 64 << 20,
            blob_upload_bytes_per_minute: 8 << 20,
            blob_store_max_bytes: 1 << 30,
            blob_gc_age: std::time::Duration::from_secs(6 * 3600),
            guest_avatar_retention: std::time::Duration::from_secs(30 * 24 * 3600),
            account_retention: std::time::Duration::from_secs(365 * 24 * 3600),
            max_comment_length: 5000,
            inline_text_threshold: 128,
            max_registered_users: 1000,
            message_limit: 1,
            message_burst: 5,
            plugin_message_limit: 4,
            plugin_message_burst: 15,
            channel_nesting_limit: 10,
            max_listeners_per_user: 0,
            max_listeners_per_channel: 0,
            channel_count_limit: 1000,
            guest_avatar_max: 1000,
            username_regex: r"[ \-=\w\[\]\{\}\(\)\@\|\.]+".into(),
            channel_name_regex: r"[ \-=\w\#\[\]\{\}\(\)\@\|]+".into(),
            default_channel: 0,
            remember_channel: true,
            allow_recording: false,
            suggest_positional: false,
            suggest_push_to_talk: false,
            screen_share: true,
            max_video_bandwidth: 4_000_000,
            max_video_frame_bytes: 1 << 20,
            max_video_width: 1920,
            max_video_height: 1080,
            max_video_fps: 30,
            max_screen_shares_per_channel: 2,
            max_share_audio_bandwidth: 138_000,
            camera: true,
            max_camera_bandwidth: 2_000_000,
            max_camera_frame_bytes: 256 << 10,
            max_camera_width: 1280,
            max_camera_height: 720,
            max_camera_fps: 30,
            max_cameras_per_channel: 16,
            uplink_bandwidth: 0,
            video_transcode_max: 4,
            camera_transcode: true,
            camera_transcode_max: 4,
        }
    }
}

/// The runtime settings (Go: `config.Settings`): the flag name, which is also
/// the key in the store's config table.
pub const SETTINGS: &[&str] = &[
    "server-name",
    "max-users",
    "registered-only",
    "max-bandwidth",
    "allow-recording",
    "screen-share",
    "text-message-length",
    "max-attachment-bytes",
    "max-avatar-bytes",
    "message-limit",
    "message-burst",
    "channel-nesting-limit",
    WELCOME_TEXT_FLAG,
    "camera",
    "max-registered-users",
];

/// Each runtime setting's flag name and its `ServerConfigSet` field name (Go:
/// `Setting.Flag`, `Setting.Field`), in the order of [`SETTINGS`].
pub const SETTING_FIELDS: &[(&str, &str)] = &[
    ("server-name", "server_name"),
    ("max-users", "max_users"),
    ("registered-only", "registered_only"),
    ("max-bandwidth", "max_bandwidth"),
    ("allow-recording", "allow_recording"),
    ("screen-share", "screen_share_enabled"),
    ("text-message-length", "text_message_length"),
    ("max-attachment-bytes", "max_attachment_bytes"),
    ("max-avatar-bytes", "max_avatar_bytes"),
    ("message-limit", "message_limit"),
    ("message-burst", "message_burst"),
    ("channel-nesting-limit", "channel_nesting_limit"),
    (WELCOME_TEXT_FLAG, "welcome_text"),
    ("camera", "camera_enabled"),
    ("max-registered-users", "max_registered_users"),
];

/// The flag name of the runtime setting whose `ServerConfigSet` field is
/// `field` (Go: `SettingByField`).
pub fn setting_by_field(field: &str) -> Option<&'static str> {
    SETTING_FIELDS
        .iter()
        .find(|(_, f)| *f == field)
        .map(|(flag, _)| *flag)
}

/// The `ServerConfigSet` field name of the runtime setting `flag` (Go:
/// `SettingByFlag`).
pub fn setting_field(flag: &str) -> Option<&'static str> {
    SETTING_FIELDS
        .iter()
        .find(|(f, _)| *f == flag)
        .map(|(_, field)| *field)
}

/// The flags of [`Config::set_flag`] that `cli` passes on as they are, and
/// whether each is a boolean (which takes no separate value on the command
/// line). `-server-name`, `-max-users` and `-server-password` are not here:
/// `cli::Args` has its own fields for them (the HTTP side reads them too).
pub const FLAGS: &[(&str, bool)] = &[
    ("welcome-text", false),
    ("welcome-text-file", false),
    ("registered-only", true),
    ("admin-token", false),
    ("admin-fingerprints", false),
    ("max-bandwidth", false),
    ("text-message-length", false),
    ("max-avatar-bytes", false),
    ("max-attachment-bytes", false),
    ("max-comment-length", false),
    ("blob-uploads-in-flight-bytes", false),
    ("blob-upload-bytes-per-minute", false),
    ("blob-store-max-bytes", false),
    ("blob-gc-age", false),
    ("guest-avatar-retention", false),
    ("account-retention", false),
    ("inline-text-threshold", false),
    ("max-registered-users", false),
    ("message-limit", false),
    ("message-burst", false),
    ("plugin-message-limit", false),
    ("plugin-message-burst", false),
    ("channel-nesting-limit", false),
    ("max-listeners-per-user", false),
    ("max-listeners-per-channel", false),
    ("channel-count-limit", false),
    ("guest-avatar-max", false),
    ("username-regex", false),
    ("channel-name-regex", false),
    ("default-channel", false),
    ("remember-channel", true),
    ("allow-recording", true),
    ("suggest-positional", true),
    ("suggest-push-to-talk", true),
    ("screen-share", true),
    ("max-video-bandwidth", false),
    ("max-video-frame-bytes", false),
    ("max-video-width", false),
    ("max-video-height", false),
    ("max-video-fps", false),
    ("max-screen-shares-per-channel", false),
    ("max-share-audio-bandwidth", false),
    ("camera", true),
    ("max-camera-bandwidth", false),
    ("max-camera-frame-bytes", false),
    ("max-camera-width", false),
    ("max-camera-height", false),
    ("max-camera-fps", false),
    ("max-cameras-per-channel", false),
    ("uplink-bandwidth", false),
    ("video-transcode-max", false),
    ("camera-transcode", true),
    ("camera-transcode-max", false),
];

/// Whether `name` is a flag of [`FLAGS`]; `Some(is_bool)` if so.
pub fn flag_kind(name: &str) -> Option<bool> {
    FLAGS.iter().find(|(n, _)| *n == name).map(|(_, b)| *b)
}

/// Go's `strconv.ParseBool`.
fn parse_bool(v: &str) -> Result<bool, String> {
    match v {
        "1" | "t" | "T" | "TRUE" | "true" | "True" => Ok(true),
        "0" | "f" | "F" | "FALSE" | "false" | "False" => Ok(false),
        _ => Err("parse error".into()),
    }
}

/// Go's `config.uint32Value.Set`: `fmt.Sscan` into a uint64, kept only when
/// the trimmed text is exactly the number's decimal form and it fits 32
/// bits; so no sign, base prefix, leading zero or `_`.
pub fn parse_u32(v: &str) -> Result<u32, String> {
    let bad = || "want an unsigned 32-bit integer".to_string();
    let t = v.trim();
    if t.is_empty() || !t.bytes().all(|b| b.is_ascii_digit()) || (t.len() > 1 && t.starts_with('0'))
    {
        return Err(bad());
    }
    t.parse::<u32>().map_err(|_| bad())
}

/// Go's `flag.Uint64Var`: `strconv.ParseUint(s, 0, 64)`, with the flag
/// package's "parse error" / "value out of range".
pub fn parse_u64(v: &str) -> Result<u64, String> {
    crate::admin::parse_uint(v).map_err(String::from)
}

/// Go's `time.ParseDuration` ("1h30m", "1.5h", "300ms", "0"). The flags
/// that take one must not be negative: Go parses a negative value and
/// refuses it in `Validate`, this refuses it here.
pub fn parse_duration(v: &str) -> Result<std::time::Duration, String> {
    let bad = || Err(format!("invalid duration {v:?}"));
    let (neg, mut s) = match v.as_bytes().first() {
        Some(b'-') => (true, &v[1..]),
        Some(b'+') => (false, &v[1..]),
        _ => (false, v),
    };
    if s == "0" {
        return Ok(std::time::Duration::ZERO);
    }
    if s.is_empty() {
        return bad();
    }
    let mut total: u128 = 0;
    while !s.is_empty() {
        let int_len = s.bytes().take_while(u8::is_ascii_digit).count();
        let (int, rest) = s.split_at(int_len);
        let (frac, rest) = match rest.strip_prefix('.') {
            Some(r) => r.split_at(r.bytes().take_while(u8::is_ascii_digit).count()),
            None => ("", rest),
        };
        if int.is_empty() && frac.is_empty() {
            return bad();
        }
        let unit_len = rest
            .char_indices()
            .find(|(_, c)| *c == '.' || c.is_ascii_digit())
            .map_or(rest.len(), |(i, _)| i);
        let (unit, rest) = rest.split_at(unit_len);
        let scale: u128 = match unit {
            "ns" => 1,
            "us" | "\u{b5}s" | "\u{3bc}s" => 1_000,
            "ms" => 1_000_000,
            "s" => 1_000_000_000,
            "m" => 60_000_000_000,
            "h" => 3_600_000_000_000,
            _ => return bad(),
        };
        let int: u128 = if int.is_empty() {
            0
        } else {
            match int.parse() {
                Ok(n) => n,
                Err(_) => return bad(),
            }
        };
        total = total.saturating_add(int.saturating_mul(scale));
        // Up to 18 fraction digits count, as Go's scaled arithmetic keeps.
        let frac = &frac[..frac.len().min(18)];
        if !frac.is_empty() {
            let f: u128 = frac.parse().unwrap_or(0);
            total = total.saturating_add(f * scale / 10u128.pow(frac.len() as u32));
        }
        if total > i64::MAX as u128 {
            return bad();
        }
        s = rest;
    }
    if neg && total != 0 {
        return Err("must not be negative".into());
    }
    Ok(std::time::Duration::from_nanos(total as u64))
}

fn in_range(v: u32, lo: u32, hi: u32) -> Option<String> {
    (v < lo || v > hi).then(|| format!("must be between {lo} and {hi}"))
}

impl Config {
    /// Sets one flag from its text, as Go's `flag` package would. Booleans
    /// accept `strconv.ParseBool`'s spellings.
    pub fn set_flag(&mut self, name: &str, value: &str) -> Result<(), String> {
        let bad = |e: String| format!("invalid value {value:?} for flag -{name}: {e}");
        match name {
            "server-name" => self.server_name = value.into(),
            "welcome-text" => self.welcome_text = value.into(),
            "welcome-text-file" => self.welcome_text_file = value.into(),
            "admin-token" => self.admin_token = value.into(),
            "admin-fingerprints" => {
                self.admin_fingerprints = value
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            }
            "username-regex" => self.username_regex = value.into(),
            "channel-name-regex" => self.channel_name_regex = value.into(),
            "registered-only" => self.registered_only = parse_bool(value).map_err(bad)?,
            "remember-channel" => self.remember_channel = parse_bool(value).map_err(bad)?,
            "allow-recording" => self.allow_recording = parse_bool(value).map_err(bad)?,
            "suggest-positional" => self.suggest_positional = parse_bool(value).map_err(bad)?,
            "suggest-push-to-talk" => self.suggest_push_to_talk = parse_bool(value).map_err(bad)?,
            "screen-share" => self.screen_share = parse_bool(value).map_err(bad)?,
            "camera" => self.camera = parse_bool(value).map_err(bad)?,
            "camera-transcode" => self.camera_transcode = parse_bool(value).map_err(bad)?,
            "uplink-bandwidth" => self.uplink_bandwidth = parse_u64(value).map_err(bad)?,
            "blob-uploads-in-flight-bytes" => {
                self.blob_uploads_in_flight_bytes = parse_u64(value).map_err(bad)?
            }
            "blob-store-max-bytes" => self.blob_store_max_bytes = parse_u64(value).map_err(bad)?,
            "blob-gc-age" => self.blob_gc_age = parse_duration(value).map_err(bad)?,
            "guest-avatar-retention" => {
                self.guest_avatar_retention = parse_duration(value).map_err(bad)?
            }
            "account-retention" => self.account_retention = parse_duration(value).map_err(bad)?,
            _ => {
                let slot = match name {
                    "max-users" => &mut self.max_users,
                    "max-bandwidth" => &mut self.max_bandwidth,
                    "text-message-length" => &mut self.text_message_length,
                    "max-avatar-bytes" => &mut self.max_avatar_bytes,
                    "max-attachment-bytes" => &mut self.max_attachment_bytes,
                    "max-comment-length" => &mut self.max_comment_length,
                    "blob-upload-bytes-per-minute" => &mut self.blob_upload_bytes_per_minute,
                    "inline-text-threshold" => &mut self.inline_text_threshold,
                    "max-registered-users" => &mut self.max_registered_users,
                    "message-limit" => &mut self.message_limit,
                    "message-burst" => &mut self.message_burst,
                    "plugin-message-limit" => &mut self.plugin_message_limit,
                    "plugin-message-burst" => &mut self.plugin_message_burst,
                    "channel-nesting-limit" => &mut self.channel_nesting_limit,
                    "max-listeners-per-user" => &mut self.max_listeners_per_user,
                    "max-listeners-per-channel" => &mut self.max_listeners_per_channel,
                    "channel-count-limit" => &mut self.channel_count_limit,
                    "guest-avatar-max" => &mut self.guest_avatar_max,
                    "default-channel" => &mut self.default_channel,
                    "max-video-bandwidth" => &mut self.max_video_bandwidth,
                    "max-video-frame-bytes" => &mut self.max_video_frame_bytes,
                    "max-video-width" => &mut self.max_video_width,
                    "max-video-height" => &mut self.max_video_height,
                    "max-video-fps" => &mut self.max_video_fps,
                    "max-screen-shares-per-channel" => &mut self.max_screen_shares_per_channel,
                    "max-share-audio-bandwidth" => &mut self.max_share_audio_bandwidth,
                    "max-camera-bandwidth" => &mut self.max_camera_bandwidth,
                    "max-camera-frame-bytes" => &mut self.max_camera_frame_bytes,
                    "max-camera-width" => &mut self.max_camera_width,
                    "max-camera-height" => &mut self.max_camera_height,
                    "max-camera-fps" => &mut self.max_camera_fps,
                    "max-cameras-per-channel" => &mut self.max_cameras_per_channel,
                    "video-transcode-max" => &mut self.video_transcode_max,
                    "camera-transcode-max" => &mut self.camera_transcode_max,
                    _ => return Err(format!("flag provided but not defined: -{name}")),
                };
                *slot = parse_u32(value).map_err(bad)?;
            }
        }
        if name == WELCOME_TEXT_FLAG {
            self.welcome_text_file.clear();
        }
        Ok(())
    }

    /// Parses `value` in the flag syntax of the runtime setting `name` (Go:
    /// `SetSetting`). Setting the welcome text drops `-welcome-text-file`.
    pub fn set_setting(&mut self, name: &str, value: &str) -> Result<(), String> {
        if !SETTINGS.contains(&name) {
            return Err(format!("-{name} is not a runtime setting"));
        }
        self.set_flag(name, value)
    }

    /// Puts the runtime setting `name` back to its value in `base`, the flag
    /// configuration (Go: `ResetSetting`); the welcome text takes back the
    /// file too.
    pub fn reset_setting(&mut self, name: &str, base: &Config) -> Result<(), String> {
        match name {
            "server-name" => self.server_name = base.server_name.clone(),
            "max-users" => self.max_users = base.max_users,
            "registered-only" => self.registered_only = base.registered_only,
            "max-bandwidth" => self.max_bandwidth = base.max_bandwidth,
            "allow-recording" => self.allow_recording = base.allow_recording,
            "screen-share" => self.screen_share = base.screen_share,
            "text-message-length" => self.text_message_length = base.text_message_length,
            "max-attachment-bytes" => self.max_attachment_bytes = base.max_attachment_bytes,
            "max-avatar-bytes" => self.max_avatar_bytes = base.max_avatar_bytes,
            "message-limit" => self.message_limit = base.message_limit,
            "message-burst" => self.message_burst = base.message_burst,
            "channel-nesting-limit" => self.channel_nesting_limit = base.channel_nesting_limit,
            WELCOME_TEXT_FLAG => {
                self.welcome_text = base.welcome_text.clone();
                self.welcome_text_file = base.welcome_text_file.clone();
            }
            "camera" => self.camera = base.camera,
            "max-registered-users" => self.max_registered_users = base.max_registered_users,
            _ => return Err(format!("-{name} is not a runtime setting")),
        }
        Ok(())
    }

    /// The first problem with a runtime setting's value, naming it by its
    /// ServerConfigSet field (Go: `CheckSettings`).
    pub fn check_settings(&self) -> Result<(), String> {
        if let Some((flag, why)) = self.setting_problems().into_iter().next() {
            return Err(format!("{} {why}", setting_field(flag).unwrap_or(flag)));
        }
        if self.blob_uploads_in_flight_bytes != 0
            && self.blob_uploads_in_flight_bytes < u64::from(self.max_blob_bytes())
        {
            return Err(format!(
                "max_attachment_bytes and max_avatar_bytes must not exceed -blob-uploads-in-flight-bytes ({})",
                self.blob_uploads_in_flight_bytes
            ));
        }
        Ok(())
    }

    /// Every runtime setting whose value is out of its range, as (flag
    /// name, why), in Go's `Settings` order (Go: the `check` of each).
    pub fn setting_problems(&self) -> Vec<(&'static str, String)> {
        let checks: [(&'static str, Option<String>); 12] = [
            (
                "server-name",
                if self.server_name.trim().is_empty() {
                    Some("must not be empty".into())
                } else if self.server_name.len() > MAX_SERVER_NAME_BYTES {
                    Some(format!("must be at most {MAX_SERVER_NAME_BYTES} bytes"))
                } else {
                    None
                },
            ),
            ("max-users", in_range(self.max_users, 1, MAX_USERS_LIMIT)),
            (
                "max-bandwidth",
                in_range(self.max_bandwidth, MIN_BANDWIDTH, MAX_BANDWIDTH_LIMIT),
            ),
            ("screen-share", self.check_screen_share()),
            (
                "text-message-length",
                in_range(self.text_message_length, 1, MAX_TEXT_LENGTH),
            ),
            (
                "max-attachment-bytes",
                in_range(self.max_attachment_bytes, 0, MAX_ATTACH_BYTES_LIMIT),
            ),
            (
                "max-avatar-bytes",
                in_range(self.max_avatar_bytes, 0, MAX_AVATAR_BYTES_LIMIT),
            ),
            (
                "message-limit",
                in_range(self.message_limit, 0, MAX_MESSAGE_LIMIT),
            ),
            (
                "message-burst",
                in_range(self.message_burst, 1, MAX_MESSAGE_BURST),
            ),
            (
                "channel-nesting-limit",
                in_range(self.channel_nesting_limit, 1, MAX_CHANNEL_NESTING),
            ),
            ("camera", self.check_camera()),
            (
                "max-registered-users",
                in_range(self.max_registered_users, 0, MAX_REGISTERED_USERS_LIMIT),
            ),
        ];
        checks
            .into_iter()
            .filter_map(|(flag, why)| why.map(|w| (flag, w)))
            .collect()
    }

    fn check_screen_share(&self) -> Option<String> {
        if !self.screen_share {
            return None;
        }
        let c = self;
        if c.max_video_width < 16
            || c.max_video_width > 7680
            || !c.max_video_width.is_multiple_of(2)
            || c.max_video_height < 16
            || c.max_video_height > 4320
            || !c.max_video_height.is_multiple_of(2)
        {
            Some("needs -max-video-width (16..7680) and -max-video-height (16..4320) even and in range".into())
        } else if c.max_video_fps == 0 || c.max_video_fps > 60 {
            Some("needs -max-video-fps between 1 and 60".into())
        } else if c.max_video_bandwidth < 100_000 {
            Some(format!(
                "needs -max-video-bandwidth of at least 100000 bit/s ({})",
                c.max_video_bandwidth
            ))
        } else if c.max_video_frame_bytes < 16 << 10 || c.max_video_frame_bytes > 16 << 20 {
            Some("needs -max-video-frame-bytes between 16 KiB and 16 MiB".into())
        } else if c.max_screen_shares_per_channel == 0 {
            Some("needs -max-screen-shares-per-channel of at least 1".into())
        } else if c.max_share_audio_bandwidth < 16000 {
            Some(format!(
                "needs -max-share-audio-bandwidth of at least 16000 bit/s ({})",
                c.max_share_audio_bandwidth
            ))
        } else {
            None
        }
    }

    fn check_camera(&self) -> Option<String> {
        if !self.camera {
            return None;
        }
        let c = self;
        if c.max_camera_width < 16
            || c.max_camera_width > 3840
            || !c.max_camera_width.is_multiple_of(2)
            || c.max_camera_height < 16
            || c.max_camera_height > c.max_camera_width
            || !c.max_camera_height.is_multiple_of(2)
        {
            Some(format!(
                "needs an even -max-camera-width of 16..3840 and an even -max-camera-height of 16..-max-camera-width ({}x{})",
                c.max_camera_width, c.max_camera_height
            ))
        } else if c.max_camera_fps == 0 || c.max_camera_fps > 60 {
            Some(format!(
                "needs -max-camera-fps of 1..60 ({})",
                c.max_camera_fps
            ))
        } else if c.max_camera_bandwidth < 100_000 {
            Some(format!(
                "needs -max-camera-bandwidth of at least 100000 bit/s ({})",
                c.max_camera_bandwidth
            ))
        } else if c.max_camera_frame_bytes < 16 << 10 || c.max_camera_frame_bytes > 16 << 20 {
            Some(format!(
                "needs -max-camera-frame-bytes of 16 KiB..16 MiB ({})",
                c.max_camera_frame_bytes
            ))
        } else if c.max_cameras_per_channel == 0
            || c.max_cameras_per_channel > MAX_CAMERAS_PER_CHANNEL_LIMIT
        {
            Some(format!(
                "needs -max-cameras-per-channel of 1..{MAX_CAMERAS_PER_CHANNEL_LIMIT} ({})",
                c.max_cameras_per_channel
            ))
        } else {
            None
        }
    }

    /// The largest blob a client may store (Go: `MaxBlobBytes`).
    pub fn max_blob_bytes(&self) -> u32 {
        self.max_avatar_bytes
            .max(self.max_attachment_bytes)
            .max(self.max_comment_length)
    }

    /// A copy with the stored runtime settings applied one at a time: a key
    /// that is not a runtime setting, does not parse, or would make the
    /// configuration invalid (the flags changed since it was stored) is
    /// skipped and reported; the rest still apply (Go: `WithStored`).
    pub fn with_stored(&self, stored: &BTreeMap<String, String>) -> (Config, Vec<String>) {
        let mut out = self.clone();
        let mut skipped = Vec::new();
        for name in SETTINGS {
            let Some(v) = stored.get(*name) else { continue };
            let mut next = out.clone();
            if let Err(e) = next.set_flag(name, v) {
                skipped.push(e);
                continue;
            }
            if let Err(e) = next.check_settings() {
                skipped.push(format!("stored -{name} {v:?}: {e}"));
                continue;
            }
            if let Err(e) = next.validate() {
                skipped.push(format!("stored -{name} {v:?}: {e}"));
                continue;
            }
            out = next;
        }
        for k in stored.keys() {
            if !SETTINGS.contains(&k.as_str()) {
                skipped.push(format!("stored -{k} is not a runtime setting"));
            }
        }
        (out, skipped)
    }

    /// The checks of Go's `Validate` that the fields here can break.
    pub fn validate(&self) -> Result<(), String> {
        if self.max_users == 0 {
            return Err("-max-users must be at least 1".into());
        }
        if self.channel_count_limit == 0 {
            return Err("-channel-count-limit must be at least 1".into());
        }
        const HOUR: std::time::Duration = std::time::Duration::from_secs(3600);
        if self.blob_gc_age < std::time::Duration::from_secs(60) {
            return Err("-blob-gc-age must be at least 1m".into());
        }
        if self.guest_avatar_retention < HOUR {
            return Err("-guest-avatar-retention must be at least 1h".into());
        }
        if !self.account_retention.is_zero() && self.account_retention < HOUR {
            return Err("-account-retention must be 0 (never) or at least 1h".into());
        }
        compile_full(&self.username_regex).map_err(|e| format!("-username-regex: {e}"))?;
        compile_full(&self.channel_name_regex).map_err(|e| format!("-channel-name-regex: {e}"))?;
        // The command line takes only lowercase (`cli::validate`, Go's
        // `Validate`); the state folds case, as Go's actor does, so a
        // configuration built in code may use either.
        for fp in &self.admin_fingerprints {
            if !(fp.len() == 64 && fp.bytes().all(|b| b.is_ascii_hexdigit())) {
                return Err(format!(
                    "-admin-fingerprints: {fp:?} is not a 64-character hex SHA-256"
                ));
            }
        }
        Ok(())
    }

    /// The welcome text: the file's content when `-welcome-text-file` is set.
    pub fn welcome(&self) -> Result<String, String> {
        if self.welcome_text_file.is_empty() {
            return Ok(self.welcome_text.clone());
        }
        std::fs::read_to_string(&self.welcome_text_file)
            .map_err(|e| format!("-welcome-text-file: {e}"))
    }
}

/// Go's `isFingerprint`: 64 lower-case hex digits.
pub fn is_fingerprint(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Compiles `expr` anchored so it must match the whole string (Go's
/// `CompileFull`). Go reads names by runes but `\w \d \s \b` as ASCII; the
/// pattern is rewritten to the regex crate's syntax for that (see
/// [`crate::re2`]) and the engine runs with Unicode on, over the UTF-8.
pub fn compile_full(expr: &str) -> Result<Regex, String> {
    let translated = crate::re2::translate(&format!("^(?:{expr})$"))?;
    RegexBuilder::new(&translated)
        .unicode(true)
        .build()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_gos() {
        let c = Config::default();
        assert_eq!(c.server_name, "mumble-neo");
        assert_eq!(c.max_users, 100);
        assert_eq!(c.max_bandwidth, 82000);
        assert_eq!(c.max_attachment_bytes, 4 << 20);
        assert_eq!(c.max_avatar_bytes, 128 << 10);
        assert_eq!(c.inline_text_threshold, 128);
        assert_eq!((c.message_limit, c.message_burst), (1, 5));
        assert!(c.remember_channel && c.screen_share && c.camera);
        assert!(c.check_settings().is_ok());
        assert!(c.validate().is_ok());
    }

    #[test]
    fn the_default_name_patterns_are_ascii_like_re2() {
        let re = compile_full(&Config::default().username_regex).unwrap();
        for ok in [
            "alice",
            "Bob Smith",
            "a.b-c",
            "x[1]",
            "n@m",
            "a|b",
            "under_score",
        ] {
            assert!(re.is_match(ok.as_bytes()), "{ok}");
        }
        for bad in ["", "tab\tname", "José", "a/b", "a;b", "名前"] {
            assert!(!re.is_match(bad.as_bytes()), "{bad:?}");
        }
        let ch = compile_full(&Config::default().channel_name_regex).unwrap();
        assert!(ch.is_match(b"Room #1"));
        assert!(!ch.is_match(b"dot.name"), "channels have no dot");
    }

    #[test]
    fn flags_parse_as_go_does() {
        let mut c = Config::default();
        // config.uint32Value: decimal only, spaces around allowed.
        c.set_flag("max-users", " 16 ").unwrap();
        assert_eq!(c.max_users, 16);
        c.set_flag("max-users", "4294967295").unwrap();
        assert_eq!(c.max_users, u32::MAX);
        for bad in ["0x10", "010", "1_000", "+5", "5x", "-1", "", "4294967296"] {
            assert_eq!(
                c.set_flag("max-users", bad).unwrap_err(),
                format!(
                    "invalid value {bad:?} for flag -max-users: want an unsigned 32-bit integer"
                ),
            );
        }
        // flag.Uint64Var: strconv.ParseUint(s, 0, 64).
        c.set_flag("uplink-bandwidth", "0x10").unwrap();
        assert_eq!(c.uplink_bandwidth, 16);
        assert_eq!(
            c.set_flag("blob-store-max-bytes", "18446744073709551616")
                .unwrap_err(),
            "invalid value \"18446744073709551616\" for flag -blob-store-max-bytes: value out of range"
        );
        c.set_flag("camera", "F").unwrap();
        assert!(!c.camera);
        assert!(c.set_flag("camera", "yes").is_err());
        assert!(c.set_flag("nope", "1").is_err());
        c.set_flag(
            "admin-fingerprints",
            &format!("{}, {}", "a".repeat(64), "b".repeat(64)),
        )
        .unwrap();
        assert_eq!(c.admin_fingerprints.len(), 2);
    }

    #[test]
    fn the_video_camera_and_share_audio_limits_are_flags_checked_like_go() {
        let mut c = Config::default();
        let set = [
            ("max-video-bandwidth", 100_000),
            ("max-video-frame-bytes", 16 << 10),
            ("max-video-width", 1280),
            ("max-video-height", 720),
            ("max-video-fps", 15),
            ("max-screen-shares-per-channel", 1),
            ("max-share-audio-bandwidth", 16_000),
            ("max-camera-bandwidth", 150_000),
            ("max-camera-frame-bytes", 20 << 10),
            ("max-camera-width", 1920),
            ("max-camera-height", 1080),
            ("max-camera-fps", 24),
            ("max-cameras-per-channel", 3),
        ];
        for (name, v) in set {
            assert_eq!(flag_kind(name), Some(false), "{name} is a value flag");
            c.set_flag(name, &v.to_string()).unwrap();
        }
        assert_eq!(
            [
                c.max_video_bandwidth,
                c.max_video_frame_bytes,
                c.max_video_width,
                c.max_video_height,
                c.max_video_fps,
                c.max_screen_shares_per_channel,
                c.max_share_audio_bandwidth,
                c.max_camera_bandwidth,
                c.max_camera_frame_bytes,
                c.max_camera_width,
                c.max_camera_height,
                c.max_camera_fps,
                c.max_cameras_per_channel,
            ],
            set.map(|(_, v)| v)
        );
        assert!(c.check_settings().is_ok());
        // Go's messages (config.checkScreenShare, checkCamera).
        let why = |name: &str, v: &str| {
            let mut c = Config::default();
            c.set_flag(name, v).unwrap();
            c.check_settings().unwrap_err()
        };
        assert!(why("max-video-bandwidth", "99999").contains("-max-video-bandwidth"));
        assert!(why("max-share-audio-bandwidth", "15999").contains("-max-share-audio-bandwidth"));
        assert!(why("max-camera-bandwidth", "99999").contains("-max-camera-bandwidth"));
        assert!(why("max-camera-frame-bytes", "1000").contains("-max-camera-frame-bytes"));
        assert!(why("max-video-frame-bytes", "1000").contains("-max-video-frame-bytes"));
        // A feature that is off does not check its limits.
        let mut c = Config::default();
        c.set_flag("camera", "false").unwrap();
        c.set_flag("max-camera-bandwidth", "1").unwrap();
        assert!(c.check_settings().is_ok());
    }

    #[test]
    fn durations_parse_like_go_and_the_retention_flags_are_checked() {
        use std::time::Duration;
        let ok = [
            ("0", 0),
            ("+0", 0),
            ("-0", 0),
            ("1h", 3_600_000_000_000),
            ("8760h0m0s", 8760 * 3_600_000_000_000),
            ("1h30m", 5_400_000_000_000),
            ("1.5h", 5_400_000_000_000),
            (".5s", 500_000_000),
            ("300ms", 300_000_000),
            ("2us", 2_000),
            ("2\u{b5}s", 2_000),
            ("2\u{3bc}s", 2_000),
            ("7ns", 7),
        ];
        for (v, ns) in ok {
            assert_eq!(parse_duration(v), Ok(Duration::from_nanos(ns)), "{v}");
        }
        for v in [
            "",
            "1",
            "h",
            "1d",
            "1h 2m",
            "-1h",
            "1.h.",
            ".",
            "9999999999h",
            "1H",
        ] {
            assert!(parse_duration(v).is_err(), "{v:?}");
        }
        assert_eq!(parse_duration("1.h"), Ok(Duration::from_secs(3600)));

        let mut c = Config::default();
        assert_eq!(c.account_retention, Duration::from_secs(365 * 24 * 3600));
        assert_eq!(c.blob_gc_age, Duration::from_secs(6 * 3600));
        assert_eq!(
            c.guest_avatar_retention,
            Duration::from_secs(30 * 24 * 3600)
        );
        for name in ["account-retention", "blob-gc-age", "guest-avatar-retention"] {
            assert_eq!(flag_kind(name), Some(false), "{name} is a value flag");
        }
        c.set_flag("account-retention", "0").unwrap();
        assert!(c.account_retention.is_zero() && c.validate().is_ok());
        c.set_flag("account-retention", "59m").unwrap();
        assert_eq!(
            c.validate().unwrap_err(),
            "-account-retention must be 0 (never) or at least 1h"
        );
        c.set_flag("account-retention", "720h").unwrap();
        c.set_flag("blob-gc-age", "30s").unwrap();
        assert_eq!(
            c.validate().unwrap_err(),
            "-blob-gc-age must be at least 1m"
        );
        c.set_flag("blob-gc-age", "1m").unwrap();
        c.set_flag("guest-avatar-retention", "30m").unwrap();
        assert_eq!(
            c.validate().unwrap_err(),
            "-guest-avatar-retention must be at least 1h"
        );
        c.set_flag("guest-avatar-retention", "2h").unwrap();
        assert!(c.validate().is_ok());
        assert!(c.set_flag("account-retention", "a year").is_err());
    }

    #[test]
    fn welcome_text_flag_drops_the_file() {
        let mut c = Config::default();
        c.set_flag("welcome-text-file", "/nonexistent").unwrap();
        assert!(c.welcome().is_err());
        c.set_flag("welcome-text", "hi").unwrap();
        assert_eq!(c.welcome().unwrap(), "hi");
    }

    #[test]
    fn stored_settings_win_and_bad_ones_are_skipped() {
        let base = Config::default();
        let stored: BTreeMap<String, String> = [
            ("server-name", "Lounge"),
            ("max-users", "0"), // out of range: skipped
            ("registered-only", "true"),
            ("message-burst", "not a number"), // does not parse: skipped
            ("listen", ":1"),                  // not a runtime setting: skipped
            ("welcome-text", "Welcome!"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let (c, skipped) = base.with_stored(&stored);
        assert_eq!(c.server_name, "Lounge");
        assert!(c.registered_only);
        assert_eq!(c.max_users, 100);
        assert_eq!(c.message_burst, 5);
        assert_eq!(c.welcome_text, "Welcome!");
        assert_eq!(skipped.len(), 3, "{skipped:?}");
    }

    #[test]
    fn settings_are_found_by_field_and_reset_to_the_flags() {
        assert_eq!(
            SETTING_FIELDS.iter().map(|(f, _)| *f).collect::<Vec<_>>(),
            SETTINGS.to_vec()
        );
        assert_eq!(setting_by_field("max_users"), Some("max-users"));
        assert_eq!(
            setting_by_field("screen_share_enabled"),
            Some("screen-share")
        );
        assert_eq!(setting_by_field("max-users"), None);
        assert_eq!(setting_field("camera"), Some("camera_enabled"));

        let mut base = Config::default();
        base.set_flag("welcome-text-file", "/nonexistent").unwrap();
        base.max_users = 50;
        let mut c = base.clone();
        c.set_setting("max-users", "7").unwrap();
        c.set_setting("welcome-text", "stored").unwrap();
        assert_eq!((c.max_users, c.welcome_text_file.as_str()), (7, ""));
        assert!(c.set_setting("listen", ":1").is_err());
        assert!(c.set_setting("max-users", "x").is_err());
        for name in SETTINGS {
            c.reset_setting(name, &base).unwrap();
        }
        assert_eq!(c, base);
        assert!(c.reset_setting("listen", &base).is_err());
    }

    #[test]
    fn a_stored_value_that_breaks_a_flag_limit_is_skipped() {
        // The in-flight upload budget (a flag) is smaller than the new size.
        let base = Config {
            blob_uploads_in_flight_bytes: 1 << 20,
            ..Config::default()
        };
        let stored: BTreeMap<String, String> =
            [("max-attachment-bytes".to_string(), "8388608".to_string())].into();
        let (c, skipped) = base.with_stored(&stored);
        assert_eq!(c.max_attachment_bytes, 4 << 20);
        assert_eq!(skipped.len(), 1);
    }
}
