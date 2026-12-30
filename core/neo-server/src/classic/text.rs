//! Text crosses the gateway in two dialects (Go: `bridge/text.go`): Mumble
//! clients send and render a subset of HTML (Qt's rich text: `<b>`, `<i>`,
//! `<a>`, `<br>`, `<p>`, lists, tables, inline images as `data:` URLs), neo
//! clients the Markdown subset of web/src/components/dialogs/markdown.tsx
//! (`**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, fenced code,
//! `[links](url)`, bare URLs, `>` quotes, `-` and `1.` lists, line breaks,
//! blank-line paragraphs, `\`-escapes). [`html_to_markdown`] and
//! [`markdown_to_html`] translate what both can say and degrade the rest to
//! plain text; neither ever lets markup from one side reach the other
//! unescaped (the web client renders no HTML at all, and Mumble clients get
//! only tags this file writes, with every text escaped).
//!
//! The HTML is parsed by [`super::html`] (Go: golang.org/x/net/html) and
//! links are checked by [`safe_url`] (Go: `net/url`); see their docs for
//! where they are simpler than Go's.

use std::sync::LazyLock;

use regex::Regex;

use super::html::{self, Doc, Kind};

/// The characters the neo Markdown subset gives meaning to inline or at a
/// line start; literal ones from HTML text are escaped.
const MARKDOWN_SPECIAL: &str = "\\`*_~[]()#+-.!>";

/// Converts a Mumble message, comment or channel description. Images
/// (Mumble pastes them inline as `data:` URLs) become `[image]`.
pub fn html_to_markdown(s: &str) -> String {
    if !s.contains(['<', '&']) {
        // Plain text, as Mumble's own markdown and text modes may send.
        return escape_markdown(s);
    }
    let doc = html::parse_fragment(s);
    let mut w = MdWriter::default();
    for &n in &doc.nodes[0].children {
        w.node(&doc, n, 0);
    }
    collapse_blank_lines(&w.b).trim().to_string()
}

#[derive(Default)]
struct MdWriter {
    b: String,
    /// Blockquote depth.
    quote: usize,
}

impl MdWriter {
    fn line_start(&self) -> bool {
        self.b.is_empty() || self.b.ends_with('\n')
    }

    fn newline(&mut self) {
        self.b.push('\n');
        for _ in 0..self.quote {
            self.b.push_str("> ");
        }
    }

    /// Ends the current line and leaves a blank line before what follows.
    fn block(&mut self) {
        if self.b.is_empty() {
            return;
        }
        if !self.b.ends_with('\n') {
            self.newline();
        }
        self.newline();
    }

    fn children(&mut self, d: &Doc, n: usize, depth: usize) {
        for &c in &d.nodes[n].children {
            self.node(d, c, depth + 1);
        }
    }

    /// Writes children between delimiters, unless they render to nothing.
    fn wrap(&mut self, d: &Doc, n: usize, depth: usize, open: &str, close: &str) {
        let mut inner = MdWriter {
            b: String::new(),
            quote: self.quote,
        };
        inner.children(d, n, depth);
        if inner.b.trim().is_empty() {
            self.b.push_str(&inner.b);
            return;
        }
        self.b.push_str(open);
        self.b.push_str(&inner.b);
        self.b.push_str(close);
    }

    fn node(&mut self, d: &Doc, n: usize, depth: usize) {
        if depth > 64 {
            return;
        }
        let name = match &d.nodes[n].kind {
            Kind::Text(data) => {
                self.text(data);
                return;
            }
            Kind::Element { name, .. } => name.as_str(),
            _ => {
                self.children(d, n, depth);
                return;
            }
        };
        match name {
            "script" | "style" | "head" | "title" => {}
            "br" => self.newline(),
            "b" | "strong" => self.wrap(d, n, depth, "**", "**"),
            "i" | "em" => self.wrap(d, n, depth, "*", "*"),
            "s" | "strike" | "del" => self.wrap(d, n, depth, "~~", "~~"),
            "code" | "tt" | "kbd" | "samp" => {
                let t = text_of(d, n);
                if !t.is_empty() {
                    let fence = if t.contains('`') { "``" } else { "`" };
                    self.b.push_str(fence);
                    self.b.push_str(&t);
                    self.b.push_str(fence);
                }
            }
            "pre" => {
                self.block();
                let t = text_of(d, n);
                let t = t.trim_end_matches('\n');
                self.b.push_str("```");
                for l in t.split('\n') {
                    self.newline();
                    self.b.push_str(&l.replace("```", "` ``"));
                }
                self.newline();
                self.b.push_str("```");
                self.block();
            }
            "a" => {
                let href = safe_url(d.attr(n, "href"));
                let mut inner = MdWriter::default();
                inner.children(d, n, depth);
                let label = inner.b.trim();
                if href.is_empty() {
                    self.b.push_str(label);
                } else if label.is_empty() || label == escape_markdown(&href) {
                    self.b.push_str(&href);
                } else {
                    self.b.push('[');
                    self.b.push_str(label);
                    self.b.push_str("](");
                    self.b.push_str(
                        &href
                            .replace('(', "%28")
                            .replace(')', "%29")
                            .replace(' ', "%20"),
                    );
                    self.b.push(')');
                }
            }
            "img" => self.b.push_str("[image]"),
            "p" | "div" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "table" | "center" => {
                self.block();
                if name.len() == 2 && name.starts_with('h') {
                    self.wrap(d, n, depth, "**", "**");
                } else {
                    self.children(d, n, depth);
                }
                self.block();
            }
            "tr" => {
                if !self.line_start() {
                    self.newline();
                }
                self.children(d, n, depth);
            }
            "td" | "th" => {
                self.children(d, n, depth);
                self.b.push(' ');
            }
            "blockquote" => {
                self.block();
                self.quote += 1;
                self.b.push_str("> ");
                self.children(d, n, depth);
                self.quote -= 1;
                self.block();
            }
            "ul" | "ol" => {
                self.block();
                let mut i = 0;
                for &c in &d.nodes[n].children {
                    if d.name(c) != Some("li") {
                        continue;
                    }
                    i += 1;
                    if !self.line_start() {
                        self.newline();
                    }
                    if name == "ol" {
                        self.b.push_str(&format!("{i}. "));
                    } else {
                        self.b.push_str("- ");
                    }
                    let mut inner = MdWriter::default();
                    inner.children(d, c, depth + 1);
                    self.b
                        .push_str(&inner.b.split_whitespace().collect::<Vec<_>>().join(" "));
                }
                self.block();
            }
            _ => self.children(d, n, depth),
        }
    }

    fn text(&mut self, data: &str) {
        // HTML whitespace collapses; Qt's rich text does the same.
        let mut t = data.split_whitespace().collect::<Vec<_>>().join(" ");
        if t.is_empty() {
            if !data.is_empty() && !self.line_start() {
                self.b.push(' ');
            }
            return;
        }
        let first = data.as_bytes()[0];
        if matches!(first, b' ' | b'\n' | b'\t') && !self.line_start() {
            t.insert(0, ' ');
        }
        if matches!(data.as_bytes()[data.len() - 1], b' ' | b'\n' | b'\t') {
            t.push(' ');
        }
        self.b.push_str(&escape_markdown(&t));
    }
}

/// The text content of `n`, unescaped and unformatted.
fn text_of(d: &Doc, n: usize) -> String {
    fn walk(d: &Doc, n: usize, depth: usize, out: &mut String) {
        if depth > 64 {
            return;
        }
        match &d.nodes[n].kind {
            Kind::Text(t) => out.push_str(t),
            Kind::Element { name, .. } if name == "br" => out.push('\n'),
            _ => {}
        }
        for &c in &d.nodes[n].children {
            walk(d, c, depth + 1, out);
        }
    }
    let mut out = String::new();
    walk(d, n, 0, &mut out);
    out
}

fn escape_markdown(s: &str) -> String {
    let mut b = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_ascii() && MARKDOWN_SPECIAL.contains(c) {
            b.push('\\');
        }
        b.push(c);
    }
    b
}

static BLANK_LINES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n(?:[ >]*\n){2,}").expect("regex"));

fn collapse_blank_lines(s: &str) -> String {
    BLANK_LINES.replace_all(s, "\n\n").into_owned()
}

/// `href` when it is an absolute http, https or mailto URL (the only links
/// the neo subset renders), as Go's `url.Parse(href).String()` writes it;
/// otherwise "".
///
/// Go's parser is followed for what decides: the scheme (letters, then
/// letters, digits, `+-.`, lower-cased), a non-empty host for http and
/// https (with a numeric port, no characters Go refuses in a host), the
/// `%` escapes of the path and fragment, and how `String` re-escapes a path
/// or fragment holding characters that must be escaped. Not reproduced:
/// IPv6 zones and `%` escapes in a host (refused here), and the
/// re-escaping of a user name and password.
pub fn safe_url(href: &str) -> String {
    let href = href.trim();
    if href.is_empty() || href.chars().any(|c| c <= ' ' || c == '\x7f') {
        return String::new();
    }
    parse_url(href).unwrap_or_default()
}

fn parse_url(s: &str) -> Option<String> {
    // The fragment first, then the scheme, then the query (Go's order).
    let (rest, frag) = match s.split_once('#') {
        Some((r, f)) => (r, Some(f)),
        None => (s, None),
    };
    let colon = rest.find(':')?;
    let scheme = &rest[..colon];
    let sb = scheme.as_bytes();
    if sb.is_empty()
        || !sb[0].is_ascii_alphabetic()
        || !sb
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let scheme = scheme.to_ascii_lowercase();
    let rest = &rest[colon + 1..];
    let (rest, query) = match rest.split_once('?') {
        Some((r, q)) => (r, Some(q)),
        None => (rest, None),
    };
    let mut out = format!("{scheme}:");
    match scheme.as_str() {
        "http" | "https" => {
            let after = rest.strip_prefix("//")?;
            let (authority, path) = match after.find('/') {
                Some(k) => (&after[..k], &after[k..]),
                None => (after, ""),
            };
            let (userinfo, hostport) = match authority.rfind('@') {
                Some(k) => (Some(&authority[..k]), &authority[k + 1..]),
                None => (None, authority),
            };
            let host = check_host(hostport)?;
            if host.is_empty() {
                return None;
            }
            out.push_str("//");
            if let Some(u) = userinfo {
                out.push_str(u);
                out.push('@');
            }
            out.push_str(&escape_non_ascii(hostport));
            let decoded = unescape(path)?;
            if valid_encoded(path, false) {
                out.push_str(path);
            } else {
                out.push_str(&escape(&decoded, false));
            }
        }
        "mailto" => {
            if rest.starts_with('/') {
                let decoded = unescape(rest)?;
                if valid_encoded(rest, false) {
                    out.push_str(rest);
                } else {
                    out.push_str(&escape(&decoded, false));
                }
            } else {
                // Opaque, written as given.
                out.push_str(rest);
            }
        }
        _ => return None,
    }
    if let Some(q) = query {
        out.push('?');
        out.push_str(q);
    }
    if let Some(f) = frag {
        let decoded = unescape(f)?;
        if !f.is_empty() {
            out.push('#');
            if valid_encoded(f, true) {
                out.push_str(f);
            } else {
                out.push_str(&escape(&decoded, true));
            }
        }
    }
    Some(out)
}

/// The host of `host[:port]`, if Go's parser accepts it.
fn check_host(hostport: &str) -> Option<&str> {
    if let Some(r) = hostport.strip_prefix('[') {
        let (h, tail) = r.split_once(']')?;
        if !(tail.is_empty() || tail.strip_prefix(':')?.bytes().all(|c| c.is_ascii_digit())) {
            return None;
        }
        if h.contains('%') || h.parse::<std::net::Ipv6Addr>().is_err() {
            return None;
        }
        return Some(h);
    }
    let host = match hostport.rfind(':') {
        Some(k) => {
            if !hostport[k + 1..].bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            &hostport[..k]
        }
        None => hostport,
    };
    let ok = host
        .bytes()
        .all(|c| c >= 0x80 || c.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:[]<>\"".contains(&c));
    ok.then_some(host)
}

/// Go's `unescape` in path mode: `%XX` decoded, a bad escape is an error.
fn unescape(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = |c: u8| (c as char).to_digit(16);
            let hi = h(*b.get(i + 1)?)?;
            let lo = h(*b.get(i + 2)?)?;
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    Some(out)
}

/// Go's `shouldEscape` for the path (`fragment` false) and the fragment.
fn should_escape(c: u8, fragment: bool) -> bool {
    if c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'~') {
        return false;
    }
    if matches!(
        c,
        b'$' | b'&' | b'+' | b',' | b'/' | b':' | b';' | b'=' | b'?' | b'@'
    ) {
        return if fragment { false } else { c == b'?' };
    }
    if fragment && matches!(c, b'!' | b'(' | b')' | b'*') {
        return false;
    }
    true
}

/// Go's `validEncoded`: `s` needs no re-escaping.
fn valid_encoded(s: &str, fragment: bool) -> bool {
    s.bytes().all(|c| {
        matches!(
            c,
            b'!' | b'$'
                | b'&'
                | b'\''
                | b'('
                | b')'
                | b'*'
                | b'+'
                | b','
                | b';'
                | b'='
                | b':'
                | b'@'
                | b'['
                | b']'
                | b'%'
        ) || !should_escape(c, fragment)
    })
}

fn escape(b: &[u8], fragment: bool) -> String {
    let mut out = String::with_capacity(b.len());
    for &c in b {
        if should_escape(c, fragment) {
            out.push_str(&format!("%{c:02X}"));
        } else {
            out.push(c as char);
        }
    }
    out
}

/// Go writes a host through `escape(host, encodeHost)`: only bytes beyond
/// ASCII change.
fn escape_non_ascii(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &c in s.as_bytes() {
        if c >= 0x80 {
            out.push_str(&format!("%{c:02X}"));
        } else {
            out.push(c as char);
        }
    }
    out
}

/// Go's `html.EscapeString`.
fn escape_html(s: &str, out: &mut String) {
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '\'' => out.push_str("&#39;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&#34;"),
            _ => out.push(c),
        }
    }
}

fn escaped(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    escape_html(s, &mut out);
    out
}

/// Converts neo Markdown for a Mumble client: every text is HTML-escaped,
/// and only the tags below are written.
pub fn markdown_to_html(s: &str) -> String {
    let s = s.replace("\r\n", "\n");
    let lines: Vec<&str> = s.split('\n').collect();
    let mut b = String::new();
    let mut para: Vec<&str> = Vec::new();
    let flush = |b: &mut String, para: &mut Vec<&str>| {
        if para.is_empty() {
            return;
        }
        if !b.is_empty() {
            b.push_str("<br/>");
        }
        for (i, l) in para.iter().enumerate() {
            if i > 0 {
                b.push_str("<br/>");
            }
            b.push_str(&inline_html(l));
        }
        para.clear();
    };
    let mut i = 0;
    while i < lines.len() {
        let l = lines[i];
        let t = l.trim();
        if t.starts_with("```") {
            flush(&mut b, &mut para);
            let mut code = Vec::new();
            i += 1;
            while i < lines.len() && !lines[i].trim().starts_with("```") {
                code.push(lines[i]);
                i += 1;
            }
            b.push_str("<pre>");
            escape_html(&code.join("\n"), &mut b);
            b.push_str("</pre>");
        } else if t.is_empty() {
            flush(&mut b, &mut para);
        } else if t.starts_with('>') {
            flush(&mut b, &mut para);
            let mut q = Vec::new();
            while i < lines.len() && lines[i].trim().starts_with('>') {
                let x = lines[i].trim();
                let x = x.strip_prefix('>').unwrap_or(x);
                q.push(x.strip_prefix(' ').unwrap_or(x));
                i += 1;
            }
            i = i.wrapping_sub(1);
            b.push_str("<blockquote>");
            b.push_str(&markdown_to_html(&q.join("\n")));
            b.push_str("</blockquote>");
        } else if !list_item(t).is_empty() {
            flush(&mut b, &mut para);
            let kind = list_kind(t);
            b.push_str(&format!("<{kind}>"));
            while i < lines.len() {
                let lt = lines[i].trim();
                let item = list_item(lt);
                if item.is_empty() || list_kind(lt) != kind {
                    break;
                }
                b.push_str("<li>");
                b.push_str(&inline_html(item));
                b.push_str("</li>");
                i += 1;
            }
            i = i.wrapping_sub(1);
            b.push_str(&format!("</{kind}>"));
        } else {
            para.push(l);
        }
        i = i.wrapping_add(1);
    }
    flush(&mut b, &mut para);
    b
}

static ORDERED_ITEM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]{1,9}[.)] ").expect("regex"));

/// The text of a list item line, or "".
fn list_item(t: &str) -> &str {
    if t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") {
        return t[2..].trim();
    }
    if let Some(m) = ORDERED_ITEM.find(t) {
        return t[m.end()..].trim();
    }
    ""
}

fn list_kind(t: &str) -> &'static str {
    if ORDERED_ITEM.is_match(t) { "ol" } else { "ul" }
}

/// Converts one line of inline Markdown.
fn inline_html(s: &str) -> String {
    let mut b = Vec::new();
    inline(&mut b, s, 0);
    String::from_utf8(b).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

/// Go's RE2 `\s` is ASCII: `[\t\n\f\r ]`.
static BARE_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^(?:https?://|mailto:)[^\t\n\x0C\r <>"]+"#).expect("regex"));

fn push_escaped(b: &mut Vec<u8>, s: &str) {
    b.extend_from_slice(escaped(s).as_bytes());
}

fn inline(b: &mut Vec<u8>, s: &str, depth: usize) {
    if depth > 8 {
        push_escaped(b, s);
        return;
    }
    let sb = s.as_bytes();
    let mut i = 0;
    while i < sb.len() {
        let c = sb[i];
        match c {
            b'\\' if i + 1 < sb.len() && MARKDOWN_SPECIAL.as_bytes().contains(&sb[i + 1]) => {
                push_escaped(b, &s[i + 1..i + 2]);
                i += 2;
                continue;
            }
            b'`' => {
                let mut n = 1;
                while i + n < sb.len() && sb[i + n] == b'`' {
                    n += 1;
                }
                let fence = &s[i..i + n];
                if let Some(j) = s[i + n..].find(fence) {
                    b.extend_from_slice(b"<code>");
                    push_escaped(b, s[i + n..i + n + j].trim());
                    b.extend_from_slice(b"</code>");
                    i += 2 * n + j;
                    continue;
                }
            }
            b'*' | b'_' | b'~' => {
                let n = emphasis(b, s, i, depth);
                if n > 0 {
                    i += n;
                    continue;
                }
            }
            b'[' => {
                if let Some(j) = s[i..].find("](")
                    && j > 0
                    && let Some(k) = closing_paren(&s[i + j + 2..])
                {
                    let label = &s[i + 1..i + j];
                    let href = safe_url(&s[i + j + 2..i + j + 2 + k]);
                    if !href.is_empty() {
                        b.extend_from_slice(b"<a href=\"");
                        push_escaped(b, &href);
                        b.extend_from_slice(b"\">");
                        inline(b, label, depth + 1);
                        b.extend_from_slice(b"</a>");
                    } else {
                        inline(b, label, depth + 1);
                    }
                    i += j + 3 + k;
                    continue;
                }
            }
            b'h' | b'm' => {
                if (i == 0 || !is_word_byte(sb[i - 1]))
                    && let Some(m) = BARE_URL.find(&s[i..])
                {
                    let m = m
                        .as_str()
                        .trim_end_matches(['.', ',', ';', ':', '!', '?', ')']);
                    let href = safe_url(m);
                    if !href.is_empty() {
                        b.extend_from_slice(b"<a href=\"");
                        push_escaped(b, &href);
                        b.extend_from_slice(b"\">");
                        push_escaped(b, m);
                        b.extend_from_slice(b"</a>");
                        i += m.len();
                        continue;
                    }
                }
            }
            _ => {}
        }
        // One byte, escaped when it is markup (multi-byte characters go
        // through byte by byte, as in Go).
        match c {
            b'&' => b.extend_from_slice(b"&amp;"),
            b'\'' => b.extend_from_slice(b"&#39;"),
            b'<' => b.extend_from_slice(b"&lt;"),
            b'>' => b.extend_from_slice(b"&gt;"),
            b'"' => b.extend_from_slice(b"&#34;"),
            _ => b.push(c),
        }
        i += 1;
    }
}

/// Writes the bold, italic or strike span starting at `s[i]` and returns
/// how many bytes it took (0: not a span, the delimiter is literal).
fn emphasis(b: &mut Vec<u8>, s: &str, i: usize, depth: usize) -> usize {
    for (delim, tag) in [
        ("**", "b"),
        ("__", "b"),
        ("~~", "s"),
        ("*", "i"),
        ("_", "i"),
    ] {
        if !s[i..].starts_with(delim) {
            continue;
        }
        let rest = &s[i + delim.len()..];
        let Some(j) = rest.find(delim) else { continue };
        let rb = rest.as_bytes();
        if j == 0 || rb[0] == b' ' || rb[j - 1] == b' ' {
            continue;
        }
        // _ inside a word is literal (snake_case).
        if delim.starts_with('_') && i > 0 && is_word_byte(s.as_bytes()[i - 1]) {
            continue;
        }
        b.extend_from_slice(format!("<{tag}>").as_bytes());
        inline(b, &rest[..j], depth + 1);
        b.extend_from_slice(format!("</{tag}>").as_bytes());
        return 2 * delim.len() + j;
    }
    0
}

/// The index of the `)` that closes a link destination (balanced
/// parentheses inside it count, as in CommonMark).
fn closing_paren(s: &str) -> Option<usize> {
    let mut depth = 0;
    for (i, c) in s.bytes().enumerate() {
        match c {
            b'(' => depth += 1,
            b')' => {
                if depth == 0 {
                    return Some(i);
                }
                depth -= 1;
            }
            _ => {}
        }
    }
    None
}

fn is_word_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c >= 0x80
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_to_markdown_like_go() {
        for (input, want) in [
            ("plain text", "plain text"),
            ("a * b_c", r"a \* b\_c"),
            (
                "<b>bold</b> and <i>it</i> and <s>gone</s>",
                "**bold** and *it* and ~~gone~~",
            ),
            ("<strong>x</strong><em>y</em>", "**x***y*"),
            ("fish &amp; chips &lt;3", "fish & chips <3"),
            (
                "line one<br>line two<br/>three",
                "line one\nline two\nthree",
            ),
            ("<p>para one</p><p>para two</p>", "para one\n\npara two"),
            (
                r#"<a href="https://example.org/x">site</a>"#,
                "[site](https://example.org/x)",
            ),
            (
                r#"<a href="https://example.org/">https://example.org/</a>"#,
                "https://example.org/",
            ),
            (r#"<a href="javascript:alert(1)">click</a>"#, "click"),
            (r#"<img src="data:image/png;base64,AAAA">"#, "[image]"),
            ("<code>x*y</code>", "`x*y`"),
            ("<pre>a\n  b</pre>", "```\na\n  b\n```"),
            ("<ul><li>one</li><li>two</li></ul>", "- one\n- two"),
            ("<ol><li>one</li><li>two</li></ol>", "1. one\n2. two"),
            ("<blockquote>quoted</blockquote>", "> quoted"),
            ("<script>alert(1)</script>hi", "hi"),
            (
                "<html><head><title>x</title></head><body><p>Mumble <span style='color:red'>rich</span> text</p></body></html>",
                "Mumble rich text",
            ),
            ("<h1>Title</h1>body", "**Title**\n\nbody"),
        ] {
            assert_eq!(html_to_markdown(input), want, "html_to_markdown({input:?})");
        }
    }

    /// What a stock Mumble client sends: Qt's whole rich text document. Its
    /// head (and the style sheet in it) is dropped; a styled span is plain
    /// text, as in Go (CSS bold is not read).
    #[test]
    fn qt_rich_text_documents_reduce_to_their_text() {
        let qt = "<!DOCTYPE HTML PUBLIC \"-//W3C//DTD HTML 4.0//EN\" \"http://www.w3.org/TR/REC-html40/strict.dtd\">\n<html><head><meta name=\"qrichtext\" content=\"1\" /><style type=\"text/css\">\np, li { white-space: pre-wrap; }\n</style></head><body style=\" font-family:'Sans'; font-size:9pt;\">\n<p style=\" margin-top:0px;\"><span style=\" font-weight:600;\">hello</span> world</p></body></html>";
        assert_eq!(html_to_markdown(qt), "hello world");
    }

    #[test]
    fn markdown_to_html_like_go() {
        for (input, want) in [
            ("plain", "plain"),
            (
                "**bold** *it* __b2__ _i2_ ~~del~~",
                "<b>bold</b> <i>it</i> <b>b2</b> <i>i2</i> <s>del</s>",
            ),
            ("snake_case_name", "snake_case_name"),
            ("2 * 3 * 4", "2 * 3 * 4"),
            ("`a < b`", "<code>a &lt; b</code>"),
            (
                "<script>alert(1)</script>",
                "&lt;script&gt;alert(1)&lt;/script&gt;",
            ),
            (
                "[site](https://example.org)",
                r#"<a href="https://example.org">site</a>"#,
            ),
            ("[bad](javascript:alert(1))", "bad"),
            (
                "see https://example.org/a?b=1&c=2.",
                r#"see <a href="https://example.org/a?b=1&amp;c=2">https://example.org/a?b=1&amp;c=2</a>."#,
            ),
            (r"\*not italic\*", "*not italic*"),
            ("one\ntwo", "one<br/>two"),
            ("one\n\ntwo", "one<br/>two"),
            ("- a\n- b", "<ul><li>a</li><li>b</li></ul>"),
            ("1. a\n2. b", "<ol><li>a</li><li>b</li></ol>"),
            ("> quote", "<blockquote>quote</blockquote>"),
            ("```\nx < y\n```", "<pre>x &lt; y</pre>"),
            (
                r#""quotes" & 'apostrophes'"#,
                "&#34;quotes&#34; &amp; &#39;apostrophes&#39;",
            ),
            ("ünïcödé **ok**", "ünïcödé <b>ok</b>"),
        ] {
            assert_eq!(markdown_to_html(input), want, "markdown_to_html({input:?})");
        }
    }

    /// Markup survives a round trip through both conversions.
    #[test]
    fn text_round_trip() {
        for md in [
            "**bold** and *italic*",
            "~~strike~~ `code`",
            "[a link](https://example.org/x)",
            r"literal \* star",
            "- one\n- two",
        ] {
            let h = markdown_to_html(md);
            assert_eq!(html_to_markdown(&h), md, "round trip {md:?} via {h:?}");
        }
    }

    #[test]
    fn safe_url_follows_gos_url_parse() {
        for (input, want) in [
            ("https://example.org", "https://example.org"),
            ("HTTPS://Example.org/A", "https://Example.org/A"),
            (
                "http://example.org:8080/a(b)?q=<x>#f(1)",
                "http://example.org:8080/a(b)?q=<x>#f(1)",
            ),
            ("https://example.org/a b", ""),
            ("https://example.org/a\"b", "https://example.org/a%22b"),
            ("https://example.org/%zz", ""),
            ("https://example.org/ä", "https://example.org/%C3%A4"),
            ("mailto:someone@example.org", "mailto:someone@example.org"),
            ("https:///path", ""),
            ("https:example.org", ""),
            ("https://example.org:port/", ""),
            ("https://exa{mple.org/", ""),
            ("ftp://example.org/", ""),
            ("javascript:alert(1)", ""),
            ("//example.org/", ""),
            ("https://[::1]:443/x", "https://[::1]:443/x"),
            ("https://user@example.org/", "https://user@example.org/"),
        ] {
            assert_eq!(safe_url(input), want, "safe_url({input:?})");
        }
    }

    /// FuzzText: hostile input stays linear and bounded (deep nesting is cut
    /// off), and no script tag gets through. Go's seeds, then generated
    /// mixtures of markup.
    #[test]
    fn hostile_text_is_bounded_and_never_lets_script_through() {
        let mut inputs = vec![
            "<b><i>x</i></b>".to_string(),
            "**a *b* c**".to_string(),
            "<b>".repeat(200) + "x",
            "**".repeat(300),
            "<script>".repeat(50),
            "[x](".repeat(100),
            "`".repeat(500),
            "> ".repeat(200) + "x",
            "&#x10FFFF;&#xD800;&#99999999999;&amp".into(),
            "<a href=\"javascript:x\"><script>alert(1)</script></a>".into(),
        ];
        #[rustfmt::skip]
        let atoms = [
            "<b>", "</b>", "<p>", "**", "*", "_", "`", "[", "](", ")", "<script>", "&lt;",
            "https://x.org", "\n", "> ", "- ", "1. ", "~~", "\\", "é", "<ul><li>", "<pre>",
        ];
        let mut seed: u64 = 0x2545_f491_4f6c_dd1d;
        for _ in 0..300 {
            let mut s = String::new();
            for _ in 0..40 {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                s.push_str(atoms[(seed % atoms.len() as u64) as usize]);
            }
            inputs.push(s);
        }
        for s in &inputs {
            let h = markdown_to_html(s);
            assert!(
                !h.to_lowercase().contains("<script"),
                "markdown_to_html let a script tag through: {h:?}"
            );
            let _ = html_to_markdown(s);
            let _ = html_to_markdown(&h);
        }
    }
}
