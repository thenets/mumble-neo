//! The log tap (Go: `monitor/logtap.go`): every line still reaches the
//! log, and WARN and ERROR lines are also kept, the last
//! [`MAX_LOG_LINES`], with counters (warnings, errors, and the part that
//! looks like store errors).

use std::sync::{Arc, Mutex};

use super::{Clock, Ring};
use crate::slog::{Level, Log};

/// How many WARN and ERROR lines the tap keeps.
pub const MAX_LOG_LINES: usize = 100;

/// One captured WARN or ERROR line.
#[derive(Clone, Debug, Default)]
pub struct LogLine {
    /// Nanoseconds since the Unix epoch.
    pub time: i64,
    /// ERROR (else WARN).
    pub error: bool,
    pub message: String,
    /// `key=value` separated by spaces.
    pub attrs: String,
}

pub(super) struct LogBook {
    lines: Ring<LogLine>,
    warns: u64,
    errs: u64,
    store_errs: u64,
    db_busy: u64,
}

impl LogBook {
    pub(super) fn new() -> LogBook {
        LogBook {
            lines: Ring::new(MAX_LOG_LINES),
            warns: 0,
            errs: 0,
            store_errs: 0,
            db_busy: 0,
        }
    }

    fn add(&mut self, l: LogLine) {
        let low = format!("{} {}", l.message, l.attrs).to_lowercase();
        if l.error {
            self.errs += 1;
        } else {
            self.warns += 1;
        }
        if low.contains("database is locked")
            || low.contains("sqlite_busy")
            || low.contains("database table is locked")
        {
            self.db_busy += 1;
        } else if low.contains("sqlite")
            || low.contains("state: store")
            || low.contains("store:")
            || low.contains("database")
        {
            self.store_errs += 1;
        }
        self.lines.push(l);
    }

    /// The kept lines, oldest first.
    pub(super) fn lines(&self) -> Vec<LogLine> {
        self.lines.all()
    }

    /// Warnings, errors, store errors and busy-database errors logged.
    pub(super) fn counts(&self) -> (u64, u64, u64, u64) {
        (self.warns, self.errs, self.store_errs, self.db_busy)
    }
}

/// Go's `appendAttr` for one attribute: ` key=value`, the value quoted
/// (`%q`) when it holds a space, a tab, a quote or `=`.
fn append_attr(out: &mut String, key: &str, v: &str) {
    out.push(' ');
    out.push_str(key);
    out.push('=');
    if v.contains([' ', '\t', '"', '=']) {
        out.push_str(&crate::relay::go_quote(v));
    } else {
        out.push_str(v);
    }
}

/// A [`Log`] that keeps WARN and ERROR lines in `book`, then passes every
/// line to `next` (which still filters by its own level).
pub(super) fn tap(book: Arc<Mutex<LogBook>>, now: Clock, next: Log) -> Log {
    Arc::new(move |line: &str| {
        let (level, rest) = crate::slog::split_level(line);
        if level >= Level::Warn {
            let (message, attrs) = crate::slog::parse_line(rest);
            let mut a = String::new();
            for (k, v) in &attrs {
                append_attr(&mut a, k, v);
            }
            let l = LogLine {
                time: now(),
                error: level >= Level::Error,
                message,
                attrs: a.trim().to_string(),
            };
            book.lock().unwrap().add(l);
        }
        next(line);
    })
}
