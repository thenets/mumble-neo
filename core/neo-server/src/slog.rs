//! The server log, as Go's `log/slog` writes it (Go: `app.newLogger`):
//! `-log-level` (debug, info, warn, error) drops the lines below it and
//! `-log-format` picks slog's text handler
//! (`time=2006-01-02T15:04:05.000Z level=INFO msg="..." key=value`) or its
//! JSON one, on stderr.
//!
//! The rest of the server logs through a [`Log`] line callback, so a line
//! carries its record in text: an optional level tag (`DEBUG `, `WARN `,
//! `ERROR `; none is INFO), the message, then `key=value` attributes (a value
//! may be a `{:?}`-quoted string). [`Logger::line`] parses that back into a
//! record. Times are UTC (Go writes the local zone, which is UTC in the
//! server image).

use std::io::Write;
use std::sync::Arc;

/// A log line callback (`Logger::line` in the binary, anything in tests).
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// The level tags a [`Log`] line may start with.
pub const DEBUG: &str = "DEBUG ";
pub const WARN: &str = "WARN ";
pub const ERROR: &str = "ERROR ";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    /// Go's `slog.Level.UnmarshalText` for the four names `-log-level`
    /// accepts (`config.Validate` refuses any other).
    pub fn parse(s: &str) -> Option<Level> {
        match s.to_ascii_lowercase().as_str() {
            "debug" => Some(Level::Debug),
            "info" => Some(Level::Info),
            "warn" => Some(Level::Warn),
            "error" => Some(Level::Error),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Level::Debug => "DEBUG",
            Level::Info => "INFO",
            Level::Warn => "WARN",
            Level::Error => "ERROR",
        }
    }
}

/// Where records go and which are kept.
pub struct Logger {
    min: Level,
    json: bool,
    out: Box<dyn Fn(&str) + Send + Sync>,
}

impl Logger {
    /// A logger writing to stderr. `level` and `format` are the validated
    /// `-log-level` and `-log-format`.
    pub fn stderr(level: &str, format: &str) -> Logger {
        Logger::new(
            level,
            format,
            Box::new(|rec| {
                let _ = std::io::stderr().lock().write_all(rec.as_bytes());
            }),
        )
    }

    /// A logger handing each formatted record (newline included) to `out`.
    pub fn new(level: &str, format: &str, out: Box<dyn Fn(&str) + Send + Sync>) -> Logger {
        Logger {
            min: Level::parse(level).unwrap_or(Level::Info),
            json: format == "json",
            out,
        }
    }

    pub fn enabled(&self, level: Level) -> bool {
        level >= self.min
    }

    /// Writes one record.
    pub fn log(&self, level: Level, msg: &str, attrs: &[(String, String)]) {
        if !self.enabled(level) {
            return;
        }
        let rec = if self.json {
            json_record(now_rfc3339_nano(), level, msg, attrs)
        } else {
            text_record(now_rfc3339_millis(), level, msg, attrs)
        };
        (self.out)(&rec);
    }

    /// Writes the record a [`Log`] line describes.
    pub fn line(&self, line: &str) {
        let (level, rest) = split_level(line);
        if !self.enabled(level) {
            return;
        }
        let (msg, attrs) = parse_line(rest);
        self.log(level, &msg, &attrs);
    }

    /// This logger as a [`Log`] callback.
    pub fn into_log(self) -> Log {
        Arc::new(move |line| self.line(line))
    }
}

/// A [`Log`] line's level (from its tag; none is INFO) and the rest.
pub fn split_level(line: &str) -> (Level, &str) {
    for (tag, level) in [
        (DEBUG, Level::Debug),
        (WARN, Level::Warn),
        (ERROR, Level::Error),
    ] {
        if let Some(rest) = line.strip_prefix(tag) {
            return (level, rest);
        }
    }
    (Level::Info, line)
}

/// Whether `s[i..]` starts an attribute: a key (`[A-Za-z_][A-Za-z0-9_.]*`)
/// followed by `=`.
fn attr_at(s: &str, i: usize) -> bool {
    let b = s.as_bytes();
    if i >= b.len() || !(b[i].is_ascii_alphabetic() || b[i] == b'_') {
        return false;
    }
    let mut j = i + 1;
    while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_' || b[j] == b'.') {
        j += 1;
    }
    j < b.len() && b[j] == b'='
}

/// The index of the next ` key=` at or after `from` (of its space).
fn next_attr(s: &str, from: usize) -> Option<usize> {
    let b = s.as_bytes();
    (from..b.len()).find(|&i| b[i] == b' ' && attr_at(s, i + 1))
}

/// Splits a line into its message and `key=value` attributes; a value that
/// starts with `"` is a quoted string and is unquoted.
pub fn parse_line(s: &str) -> (String, Vec<(String, String)>) {
    // A line written as `msg="..." key=value ...`.
    if s.starts_with("msg=") {
        let (_, mut attrs) = parse_line(&format!(" {s}"));
        if !attrs.is_empty() {
            let (_, msg) = attrs.remove(0);
            return (msg, attrs);
        }
    }
    let Some(first) = next_attr(s, 0) else {
        return (s.to_string(), Vec::new());
    };
    let msg = s[..first].to_string();
    let mut attrs = Vec::new();
    let mut i = first + 1;
    while i < s.len() {
        let eq = i + s[i..].find('=').unwrap_or(0);
        let key = s[i..eq].to_string();
        let v = &s[eq + 1..];
        if v.starts_with('"')
            && let Some((val, used)) = unquote(v)
            && (used == v.len() || v.as_bytes()[used] == b' ')
        {
            attrs.push((key, val));
            i = eq + 1 + used + 1;
            continue;
        }
        let end = next_attr(s, eq + 1).unwrap_or(s.len());
        attrs.push((key, s[eq + 1..end].to_string()));
        i = end + 1;
    }
    (msg, attrs)
}

/// A string quoted by Rust's `{:?}` (or Go's `%q`) at the start of `s`: its
/// value and the bytes it used.
fn unquote(s: &str) -> Option<(String, usize)> {
    let mut out = String::new();
    let mut it = s.char_indices().skip(1);
    while let Some((i, c)) = it.next() {
        match c {
            '"' => return Some((out, i + 1)),
            '\\' => {
                let (_, e) = it.next()?;
                match e {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    '0' => out.push('\0'),
                    'a' => out.push('\u{7}'),
                    'b' => out.push('\u{8}'),
                    'f' => out.push('\u{c}'),
                    'v' => out.push('\u{b}'),
                    'x' => {
                        let h: String = [it.next()?.1, it.next()?.1].iter().collect();
                        out.push(char::from(u8::from_str_radix(&h, 16).ok()?));
                    }
                    'u' => {
                        let mut h = String::new();
                        let (_, c) = it.next()?;
                        if c == '{' {
                            loop {
                                let (_, c) = it.next()?;
                                if c == '}' {
                                    break;
                                }
                                h.push(c);
                            }
                        } else {
                            h.push(c);
                            for _ in 0..3 {
                                h.push(it.next()?.1);
                            }
                        }
                        out.push(char::from_u32(u32::from_str_radix(&h, 16).ok()?)?);
                    }
                    other => out.push(other),
                }
            }
            c => out.push(c),
        }
    }
    None
}

/// Go slog's `needsQuoting`.
fn needs_quoting(s: &str) -> bool {
    s.is_empty()
        || s.chars().any(|c| {
            if c.is_ascii() {
                c == ' ' || c == '=' || c == '"' || (c as u32) < 0x20
            } else {
                c.is_whitespace() || c.is_control() || c == '\u{fffd}'
            }
        })
}

fn text_value(s: &str) -> String {
    if needs_quoting(s) {
        crate::relay::go_quote(s)
    } else {
        s.to_string()
    }
}

/// A record as slog's `TextHandler` writes it.
pub fn text_record(time: String, level: Level, msg: &str, attrs: &[(String, String)]) -> String {
    let mut out = format!("time={time} level={} msg={}", level.name(), text_value(msg));
    for (k, v) in attrs {
        out.push(' ');
        out.push_str(&text_value(k));
        out.push('=');
        out.push_str(&text_value(v));
    }
    out.push('\n');
    out
}

fn json_string(s: &str) -> String {
    serde_json::Value::String(s.to_string()).to_string()
}

/// A record as slog's `JSONHandler` writes it; an attribute that reads as
/// an integer or a boolean is written as one, the rest as strings.
pub fn json_record(time: String, level: Level, msg: &str, attrs: &[(String, String)]) -> String {
    let mut out = format!(
        "{{\"time\":{},\"level\":\"{}\",\"msg\":{}",
        json_string(&time),
        level.name(),
        json_string(msg)
    );
    for (k, v) in attrs {
        let raw = v == "true"
            || v == "false"
            || (v.parse::<i64>().is_ok()
                && !v.starts_with('+')
                && !(v.len() > 1 && v.starts_with('0')));
        out.push(',');
        out.push_str(&json_string(k));
        out.push(':');
        if raw {
            out.push_str(v);
        } else {
            out.push_str(&json_string(v));
        }
    }
    out.push_str("}\n");
    out
}

fn now() -> time::OffsetDateTime {
    time::OffsetDateTime::now_utc()
}

/// Go slog's text time: RFC 3339 with exactly three fraction digits.
pub fn rfc3339_millis(t: time::OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second(),
        t.millisecond()
    )
}

fn now_rfc3339_millis() -> String {
    rfc3339_millis(now())
}

/// Go's `time.RFC3339Nano`: the fraction without trailing zeros.
pub fn rfc3339_nano(t: time::OffsetDateTime) -> String {
    let mut frac = format!("{:09}", t.nanosecond());
    while frac.ends_with('0') {
        frac.pop();
    }
    let frac = if frac.is_empty() {
        String::new()
    } else {
        format!(".{frac}")
    };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{frac}Z",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second()
    )
}

fn now_rfc3339_nano() -> String {
    rfc3339_nano(now())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn capture(level: &str, format: &str) -> (Logger, Arc<Mutex<String>>) {
        let buf = Arc::new(Mutex::new(String::new()));
        let b = buf.clone();
        let l = Logger::new(
            level,
            format,
            Box::new(move |r| b.lock().unwrap().push_str(r)),
        );
        (l, buf)
    }

    /// The text form of Go's slog: `time= level= msg=` then the attributes,
    /// quoted only when slog quotes them.
    #[test]
    fn text_records_are_slogs() {
        // 2026-01-02T03:04:05.006789Z
        let t = time::OffsetDateTime::from_unix_timestamp_nanos(1_767_323_045_006_789_000).unwrap();
        assert_eq!(rfc3339_millis(t), "2026-01-02T03:04:05.006Z");
        assert_eq!(rfc3339_nano(t), "2026-01-02T03:04:05.006789Z");
        let attrs = vec![
            ("session".to_string(), "3".to_string()),
            ("name".to_string(), "alice".to_string()),
            ("why".to_string(), "two words".to_string()),
            ("empty".to_string(), String::new()),
            ("eq".to_string(), "a=b".to_string()),
            ("path".to_string(), "C:\\x".to_string()),
        ];
        assert_eq!(
            text_record("T".into(), Level::Info, "user joined", &attrs),
            "time=T level=INFO msg=\"user joined\" session=3 name=alice why=\"two words\" empty=\"\" eq=\"a=b\" path=C:\\x\n"
        );
        assert_eq!(
            text_record("T".into(), Level::Warn, "x", &[]),
            "time=T level=WARN msg=x\n"
        );
        assert_eq!(
            json_record("T".into(), Level::Debug, "m", &attrs[..2]),
            "{\"time\":\"T\",\"level\":\"DEBUG\",\"msg\":\"m\",\"session\":3,\"name\":\"alice\"}\n"
        );
    }

    /// A line's level tag, message and attributes, `{:?}` values unquoted.
    #[test]
    fn lines_parse_into_records() {
        assert_eq!(
            parse_line("user joined session=3 name=\"Alice B\" addr=1.2.3.4:5"),
            (
                "user joined".to_string(),
                vec![
                    ("session".into(), "3".into()),
                    ("name".into(), "Alice B".into()),
                    ("addr".into(), "1.2.3.4:5".into()),
                ]
            )
        );
        assert_eq!(
            parse_line("blob: store: disk full err=no space left on device count=2"),
            (
                "blob: store: disk full".to_string(),
                vec![
                    ("err".into(), "no space left on device".into()),
                    ("count".into(), "2".into()),
                ]
            )
        );
        assert_eq!(
            parse_line("shutting down"),
            ("shutting down".into(), vec![])
        );
        // The state's join line, written with its msg= (the relay end-to-end
        // test reads `msg="user joined".*name=X .*addr=`).
        assert_eq!(
            parse_line("msg=\"user joined\" session=1 name=bob addr=192.0.2.1:9"),
            (
                "user joined".to_string(),
                vec![
                    ("session".into(), "1".into()),
                    ("name".into(), "bob".into()),
                    ("addr".into(), "192.0.2.1:9".into()),
                ]
            )
        );
        assert_eq!(
            parse_line("x why=\"a \\\"q\\\" b=c\""),
            ("x".into(), vec![("why".into(), "a \"q\" b=c".into())])
        );
        assert_eq!(split_level("WARN careful"), (Level::Warn, "careful"));
        assert_eq!(split_level("DEBUG d"), (Level::Debug, "d"));
        assert_eq!(split_level("ERROR e"), (Level::Error, "e"));
        assert_eq!(split_level("plain"), (Level::Info, "plain"));
    }

    /// `-log-level` drops the records below it; the format follows
    /// `-log-format`.
    #[test]
    fn the_level_filters_and_the_format_switches() {
        let (l, buf) = capture("warn", "text");
        l.line("DEBUG d");
        l.line("i");
        l.line("WARN w k=v");
        l.line("ERROR e");
        let out = buf.lock().unwrap().clone();
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 2, "{out}");
        assert!(lines[0].starts_with("time=") && lines[0].ends_with(" level=WARN msg=w k=v"));
        assert!(lines[1].ends_with(" level=ERROR msg=e"));

        let (l, buf) = capture("debug", "json");
        l.line("DEBUG classic message not bridged type=PermissionQuery");
        let out = buf.lock().unwrap().clone();
        assert!(out.starts_with("{\"time\":\""), "{out}");
        assert!(
            out.ends_with("\"level\":\"DEBUG\",\"msg\":\"classic message not bridged\",\"type\":\"PermissionQuery\"}\n"),
            "{out}"
        );
        let (l, buf) = capture("info", "text");
        l.line("DEBUG hidden");
        assert!(buf.lock().unwrap().is_empty());
        assert!(l.enabled(Level::Info) && !l.enabled(Level::Debug));
        assert_eq!(Level::parse("WARN"), Some(Level::Warn));
        assert_eq!(Level::parse("loud"), None);
    }
}
