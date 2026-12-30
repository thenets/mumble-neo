//! A small HTML fragment parser for the gateway's text translation: what
//! Go's `html.ParseFragment` (golang.org/x/net/html, body context) does with
//! the HTML Mumble clients send, without the whole of the HTML5 tree
//! construction algorithm.
//!
//! Kept from HTML5: the tokenizer states that matter (tags and attributes,
//! comments, bogus comments, `<!DOCTYPE>`, raw text in `script`, `style`,
//! `xmp`, `iframe`, `noembed`, `noframes` and `noscript`, RCDATA in
//! `title` and `textarea`, `plaintext`), character references (numeric
//! ones with the Windows-1252 remapping, and the named ones listed in
//! [`ENTITIES`]), NULs dropped from text, `html`, `head` and `body` tags
//! ignored in a fragment, void elements, implied end tags (`p` closed by a
//! block, `li`, `dd`, `dt`, headings, `option`), `</p>` and `</br>` as HTML5
//! treats them, end tags matched up the stack with HTML5's scopes, table
//! parts only inside a table, and the newline after `<pre>` dropped.
//!
//! Simplified: no adoption agency for misnested formatting elements (an end
//! tag closes up to its element), no reconstruction of active formatting
//! elements, no foster parenting in tables, and only the common named
//! character references. The text translation reads elements, text and
//! attributes `href`, so these differences change at most where whitespace
//! falls in a malformed message.

/// One node of the parsed tree.
#[derive(Debug, Clone)]
pub enum Kind {
    /// The fragment's context (the body).
    Root,
    Element {
        /// Lower case.
        name: String,
        /// Lower-case names, decoded values, first occurrence wins.
        attrs: Vec<(String, String)>,
    },
    Text(String),
    Comment,
}

#[derive(Debug, Clone)]
pub struct Node {
    pub kind: Kind,
    pub children: Vec<usize>,
}

/// A parsed fragment: `nodes[0]` is the root, whose children are the
/// fragment's top-level nodes.
#[derive(Debug, Clone)]
pub struct Doc {
    pub nodes: Vec<Node>,
}

impl Doc {
    pub fn name(&self, n: usize) -> Option<&str> {
        match &self.nodes[n].kind {
            Kind::Element { name, .. } => Some(name),
            _ => None,
        }
    }

    pub fn attr(&self, n: usize, key: &str) -> &str {
        match &self.nodes[n].kind {
            Kind::Element { attrs, .. } => attrs
                .iter()
                .find(|(k, _)| k == key)
                .map_or("", |(_, v)| v.as_str()),
            _ => "",
        }
    }
}

#[derive(Debug)]
enum Token {
    Start {
        name: String,
        attrs: Vec<(String, String)>,
    },
    End {
        name: String,
    },
    Text(String),
    Comment,
}

const VOID: &[&str] = &[
    "area", "base", "basefont", "bgsound", "br", "col", "embed", "frame", "hr", "img", "input",
    "keygen", "link", "meta", "param", "source", "track", "wbr",
];

const RAW: &[&str] = &[
    "script", "style", "xmp", "iframe", "noembed", "noframes", "noscript",
];
const RCDATA: &[&str] = &["title", "textarea"];

/// Start tags that close an open `p` first.
#[rustfmt::skip]
const CLOSES_P: &[&str] = &[
    "address", "article", "aside", "blockquote", "center", "details", "dialog", "dir", "div",
    "dl", "fieldset", "figcaption", "figure", "footer", "header", "hgroup", "main", "menu", "nav",
    "ol", "p", "search", "section", "summary", "ul", "pre", "listing", "form", "plaintext",
    "table", "hr", "xmp", "h1", "h2", "h3", "h4", "h5", "h6", "dd", "dt", "li",
];

const HEADINGS: &[&str] = &["h1", "h2", "h3", "h4", "h5", "h6"];

/// HTML5's "special" elements: an end tag does not close past one.
#[rustfmt::skip]
const SPECIAL: &[&str] = &[
    "address", "applet", "area", "article", "aside", "base", "basefont", "bgsound",
    "blockquote", "body", "br", "button", "caption", "center", "col", "colgroup", "dd",
    "details", "dir", "div", "dl", "dt", "embed", "fieldset", "figcaption", "figure", "footer",
    "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hgroup",
    "hr", "html", "iframe", "img", "input", "keygen", "li", "link", "listing", "main", "marquee",
    "menu", "meta", "nav", "noembed", "noframes", "noscript", "object", "ol", "p", "param",
    "plaintext", "pre", "script", "search", "section", "select", "source", "style", "summary",
    "table", "tbody", "td", "template", "textarea", "tfoot", "th", "thead", "title", "tr",
    "track", "ul", "wbr", "xmp",
];

const SCOPE: &[&str] = &[
    "applet", "caption", "html", "table", "td", "th", "marquee", "object", "template",
];

const TABLE_PARTS: &[&str] = &[
    "caption", "colgroup", "col", "tbody", "thead", "tfoot", "tr", "td", "th",
];

/// Elements whose end tags are implied (HTML5 "generate implied end tags").
const IMPLIED_END: &[&str] = &[
    "dd", "dt", "li", "optgroup", "option", "p", "rb", "rp", "rt", "rtc",
];

/// Parses `s` as the children of a body element.
pub fn parse_fragment(s: &str) -> Doc {
    let mut b = Builder {
        doc: Doc {
            nodes: vec![Node {
                kind: Kind::Root,
                children: Vec::new(),
            }],
        },
        stack: vec![0],
        skip_newline: false,
    };
    for t in tokenize(s) {
        b.token(t);
    }
    b.doc
}

struct Builder {
    doc: Doc,
    stack: Vec<usize>,
    skip_newline: bool,
}

impl Builder {
    fn current(&self) -> usize {
        *self.stack.last().unwrap_or(&0)
    }

    fn current_name(&self) -> Option<&str> {
        self.doc.name(self.current())
    }

    fn add(&mut self, kind: Kind) -> usize {
        let id = self.doc.nodes.len();
        self.doc.nodes.push(Node {
            kind,
            children: Vec::new(),
        });
        let parent = self.current();
        self.doc.nodes[parent].children.push(id);
        id
    }

    fn insert(&mut self, name: &str, attrs: Vec<(String, String)>) {
        let id = self.add(Kind::Element {
            name: name.to_string(),
            attrs,
        });
        if !VOID.contains(&name) {
            self.stack.push(id);
        }
    }

    fn text(&mut self, mut t: String) {
        if std::mem::take(&mut self.skip_newline)
            && let Some(rest) = t.strip_prefix('\n')
        {
            t = rest.to_string();
        }
        t.retain(|c| c != '\0');
        if t.is_empty() {
            return;
        }
        let parent = self.current();
        if let Some(&last) = self.doc.nodes[parent].children.last()
            && let Kind::Text(prev) = &mut self.doc.nodes[last].kind
        {
            prev.push_str(&t);
            return;
        }
        self.add(Kind::Text(t));
    }

    /// Whether an element named `name` is open within the scope, whose
    /// boundaries are [`SCOPE`] plus `extra`.
    fn in_scope(&self, names: &[&str], extra: &[&str]) -> bool {
        for &id in self.stack.iter().rev() {
            let Some(n) = self.doc.name(id) else {
                return false; // the root
            };
            if names.contains(&n) {
                return true;
            }
            if SCOPE.contains(&n) || extra.contains(&n) {
                return false;
            }
        }
        false
    }

    /// Pops until an element named in `names` was popped.
    fn pop_until(&mut self, names: &[&str]) {
        while self.stack.len() > 1 {
            let id = self.stack.pop().unwrap();
            if self.doc.name(id).is_some_and(|n| names.contains(&n)) {
                return;
            }
        }
    }

    fn implied_end(&mut self, except: &str) {
        while self.stack.len() > 1 {
            match self.current_name() {
                Some(n) if n != except && IMPLIED_END.contains(&n) => {
                    self.stack.pop();
                }
                _ => return,
            }
        }
    }

    fn close_p(&mut self) {
        if self.in_scope(&["p"], &["button"]) {
            self.implied_end("p");
            self.pop_until(&["p"]);
        }
    }

    fn table_open(&self) -> bool {
        self.stack
            .iter()
            .any(|&id| self.doc.name(id) == Some("table"))
    }

    fn token(&mut self, t: Token) {
        match t {
            Token::Text(s) => self.text(s),
            Token::Comment => {
                self.skip_newline = false;
                self.add(Kind::Comment);
            }
            Token::Start { name, attrs } => {
                self.skip_newline = false;
                self.start(name, attrs);
            }
            Token::End { name } => {
                self.skip_newline = false;
                self.end(&name);
            }
        }
    }

    fn start(&mut self, name: String, attrs: Vec<(String, String)>) {
        let n = name.as_str();
        match n {
            "html" | "head" | "body" | "frameset" => {}
            "li" => {
                for i in (1..self.stack.len()).rev() {
                    let Some(e) = self.doc.name(self.stack[i]) else {
                        break;
                    };
                    if e == "li" {
                        self.implied_end("li");
                        self.pop_until(&["li"]);
                        break;
                    }
                    if SPECIAL.contains(&e) && !matches!(e, "address" | "div" | "p") {
                        break;
                    }
                }
                self.close_p();
                self.insert(n, attrs);
            }
            "dd" | "dt" => {
                for i in (1..self.stack.len()).rev() {
                    let Some(e) = self.doc.name(self.stack[i]).map(str::to_string) else {
                        break;
                    };
                    let e = e.as_str();
                    if e == "dd" || e == "dt" {
                        self.implied_end(e);
                        self.pop_until(&["dd", "dt"]);
                        break;
                    }
                    if SPECIAL.contains(&e) && !matches!(e, "address" | "div" | "p") {
                        break;
                    }
                }
                self.close_p();
                self.insert(n, attrs);
            }
            _ if HEADINGS.contains(&n) => {
                self.close_p();
                if self.current_name().is_some_and(|c| HEADINGS.contains(&c)) {
                    self.stack.pop();
                }
                self.insert(n, attrs);
            }
            "pre" | "listing" => {
                self.close_p();
                self.insert(n, attrs);
                self.skip_newline = true;
            }
            "a" => {
                if self.stack.iter().any(|&id| self.doc.name(id) == Some("a")) {
                    self.pop_until(&["a"]);
                }
                self.insert(n, attrs);
            }
            "option" => {
                if self.current_name() == Some("option") {
                    self.stack.pop();
                }
                self.insert(n, attrs);
            }
            "image" => self.insert("img", attrs),
            _ if TABLE_PARTS.contains(&n) => {
                // Outside a table HTML5 ignores these.
                if !self.table_open() {
                    return;
                }
                match n {
                    "tr" => {
                        while !matches!(
                            self.current_name(),
                            Some("table" | "tbody" | "thead" | "tfoot") | None
                        ) {
                            self.stack.pop();
                        }
                    }
                    "td" | "th" => {
                        while !matches!(
                            self.current_name(),
                            Some("tr" | "table" | "tbody" | "thead" | "tfoot") | None
                        ) {
                            self.stack.pop();
                        }
                    }
                    _ => {
                        while !matches!(self.current_name(), Some("table") | None) {
                            self.stack.pop();
                        }
                    }
                }
                self.insert(n, attrs);
            }
            _ if CLOSES_P.contains(&n) => {
                self.close_p();
                self.insert(n, attrs);
            }
            _ => self.insert(n, attrs),
        }
    }

    fn end(&mut self, n: &str) {
        match n {
            "html" | "head" | "body" => {}
            "p" => {
                if !self.in_scope(&["p"], &["button"]) {
                    // HTML5: as if <p> had been seen.
                    self.insert("p", Vec::new());
                }
                self.implied_end("p");
                self.pop_until(&["p"]);
            }
            "br" => self.insert("br", Vec::new()),
            "li" => {
                if self.in_scope(&["li"], &["ol", "ul"]) {
                    self.implied_end("li");
                    self.pop_until(&["li"]);
                }
            }
            "dd" | "dt" => {
                if self.in_scope(&[n], &[]) {
                    self.implied_end(n);
                    self.pop_until(&[n]);
                }
            }
            _ if HEADINGS.contains(&n) => {
                if self.in_scope(HEADINGS, &[]) {
                    self.implied_end("");
                    self.pop_until(HEADINGS);
                }
            }
            _ if TABLE_PARTS.contains(&n) || n == "table" => {
                if self.stack.iter().any(|&id| self.doc.name(id) == Some(n)) {
                    self.pop_until(&[n]);
                }
            }
            _ if SPECIAL.contains(&n) => {
                if self.in_scope(&[n], &[]) {
                    self.implied_end("");
                    self.pop_until(&[n]);
                }
            }
            _ => {
                // "Any other end tag": close up to the element, unless a
                // special element is in the way.
                for i in (1..self.stack.len()).rev() {
                    let Some(e) = self.doc.name(self.stack[i]) else {
                        return;
                    };
                    if e == n {
                        self.stack.truncate(i);
                        return;
                    }
                    if SPECIAL.contains(&e) {
                        return;
                    }
                }
            }
        }
    }
}

fn is_ws(c: u8) -> bool {
    matches!(c, b'\t' | b'\n' | 0x0c | b'\r' | b' ')
}

/// Splits `s` into tokens, character references decoded.
fn tokenize(s: &str) -> Vec<Token> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut text = String::new();
    let mut i = 0;
    let flush = |text: &mut String, out: &mut Vec<Token>| {
        if !text.is_empty() {
            out.push(Token::Text(std::mem::take(text)));
        }
    };
    while i < b.len() {
        if b[i] != b'<' {
            let next = s[i..].find('<').map_or(b.len(), |k| i + k);
            text.push_str(&decode_entities(&s[i..next], false));
            i = next;
            continue;
        }
        // b[i] == '<'
        let rest = &b[i + 1..];
        if rest.first().is_some_and(u8::is_ascii_alphabetic) {
            let Some((name, attrs, end)) = start_tag(s, i + 1) else {
                // EOF inside the tag: dropped.
                break;
            };
            flush(&mut text, &mut out);
            i = end;
            let raw = RAW.contains(&name.as_str());
            let rcdata = RCDATA.contains(&name.as_str());
            let plaintext = name == "plaintext";
            out.push(Token::Start {
                name: name.clone(),
                attrs,
            });
            if plaintext {
                out.push(Token::Text(s[i..].to_string()));
                return out;
            }
            if raw || rcdata {
                let (content, after) = raw_text(s, i, &name);
                if !content.is_empty() {
                    out.push(Token::Text(if rcdata {
                        decode_entities(content, false)
                    } else {
                        content.to_string()
                    }));
                }
                if after < b.len() || s[i..].len() > content.len() {
                    out.push(Token::End { name });
                }
                i = after;
            }
            continue;
        }
        if rest.first() == Some(&b'/') {
            match rest.get(1) {
                Some(c) if c.is_ascii_alphabetic() => {
                    let Some((name, _, end)) = start_tag(s, i + 2) else {
                        break;
                    };
                    flush(&mut text, &mut out);
                    out.push(Token::End { name });
                    i = end;
                }
                Some(b'>') => i += 3, // "</>": nothing
                None => {
                    text.push_str("</");
                    i += 2;
                }
                Some(_) => {
                    flush(&mut text, &mut out);
                    out.push(Token::Comment);
                    i = s[i..].find('>').map_or(b.len(), |k| i + k + 1);
                }
            }
            continue;
        }
        if rest.starts_with(b"!--") {
            flush(&mut text, &mut out);
            out.push(Token::Comment);
            let body = i + 4;
            i = if s[body..].starts_with('>') {
                body + 1
            } else if s[body..].starts_with("->") {
                body + 2
            } else {
                s[body..].find("-->").map_or(b.len(), |k| body + k + 3)
            };
            continue;
        }
        if matches!(rest.first(), Some(b'!' | b'?')) {
            flush(&mut text, &mut out);
            out.push(Token::Comment);
            i = s[i..].find('>').map_or(b.len(), |k| i + k + 1);
            continue;
        }
        text.push('<');
        i += 1;
    }
    flush(&mut text, &mut out);
    out
}

type StartTag = (String, Vec<(String, String)>, usize);

/// Reads a tag from its name (at `at`) to its `>`: the lower-case name, the
/// attributes and the index after the tag; `None` when the input ends first.
fn start_tag(s: &str, at: usize) -> Option<StartTag> {
    let b = s.as_bytes();
    let mut i = at;
    while i < b.len() && !is_ws(b[i]) && b[i] != b'/' && b[i] != b'>' {
        i += 1;
    }
    let name = s[at..i].to_ascii_lowercase().replace('\0', "\u{fffd}");
    let mut attrs: Vec<(String, String)> = Vec::new();
    loop {
        while i < b.len() && (is_ws(b[i]) || b[i] == b'/') {
            i += 1;
        }
        if i >= b.len() {
            return None;
        }
        if b[i] == b'>' {
            return Some((name, attrs, i + 1));
        }
        let ns = i;
        i += 1; // the first character may be '='
        while i < b.len() && !is_ws(b[i]) && b[i] != b'/' && b[i] != b'>' && b[i] != b'=' {
            i += 1;
        }
        let key = s[ns..i].to_ascii_lowercase();
        while i < b.len() && is_ws(b[i]) {
            i += 1;
        }
        let mut value = String::new();
        if i < b.len() && b[i] == b'=' {
            i += 1;
            while i < b.len() && is_ws(b[i]) {
                i += 1;
            }
            if i >= b.len() {
                return None;
            }
            if b[i] == b'"' || b[i] == b'\'' {
                let q = b[i] as char;
                let end = s[i + 1..].find(q).map(|k| i + 1 + k)?;
                value = decode_entities(&s[i + 1..end], true);
                i = end + 1;
            } else {
                let vs = i;
                while i < b.len() && !is_ws(b[i]) && b[i] != b'>' {
                    i += 1;
                }
                value = decode_entities(&s[vs..i], true);
            }
        }
        if !attrs.iter().any(|(k, _)| *k == key) {
            attrs.push((key, value));
        }
    }
}

/// The content of a raw text or RCDATA element starting at `at`, up to its
/// end tag, and the index after that end tag (the input's end if none).
fn raw_text<'a>(s: &'a str, at: usize, name: &str) -> (&'a str, usize) {
    let b = s.as_bytes();
    let mut i = at;
    while let Some(k) = s[i..].find("</") {
        let p = i + k;
        let ne = p + 2 + name.len();
        if ne <= b.len()
            && b[p + 2..ne].eq_ignore_ascii_case(name.as_bytes())
            && (ne == b.len() || is_ws(b[ne]) || b[ne] == b'/' || b[ne] == b'>')
        {
            let close = s[ne..].find('>').map_or(b.len(), |k| ne + k + 1);
            return (&s[at..p], close);
        }
        i = p + 2;
    }
    (&s[at..], b.len())
}

/// Windows-1252 for numeric references 0x80..=0x9F (HTML5).
const C1: [u32; 32] = [
    0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039,
    0x0152, 0x8D, 0x017D, 0x8F, 0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178,
];

/// The named character references decoded (a subset of HTML5's table: the
/// ones rich text editors and Mumble produce). The first ones also decode
/// without a semicolon, as HTML5's legacy names do.
const ENTITIES: &[(&str, &str)] = &[
    ("amp", "&"),
    ("lt", "<"),
    ("gt", ">"),
    ("quot", "\""),
    ("nbsp", "\u{a0}"),
    ("copy", "\u{a9}"),
    ("reg", "\u{ae}"),
    // Semicolon required from here on.
    ("apos", "'"),
    ("trade", "\u{2122}"),
    ("hellip", "\u{2026}"),
    ("mdash", "\u{2014}"),
    ("ndash", "\u{2013}"),
    ("lsquo", "\u{2018}"),
    ("rsquo", "\u{2019}"),
    ("sbquo", "\u{201a}"),
    ("ldquo", "\u{201c}"),
    ("rdquo", "\u{201d}"),
    ("bdquo", "\u{201e}"),
    ("laquo", "\u{ab}"),
    ("raquo", "\u{bb}"),
    ("lsaquo", "\u{2039}"),
    ("rsaquo", "\u{203a}"),
    ("middot", "\u{b7}"),
    ("bull", "\u{2022}"),
    ("deg", "\u{b0}"),
    ("euro", "\u{20ac}"),
    ("pound", "\u{a3}"),
    ("yen", "\u{a5}"),
    ("cent", "\u{a2}"),
    ("sect", "\u{a7}"),
    ("para", "\u{b6}"),
    ("times", "\u{d7}"),
    ("divide", "\u{f7}"),
    ("plusmn", "\u{b1}"),
    ("frac12", "\u{bd}"),
    ("frac14", "\u{bc}"),
    ("frac34", "\u{be}"),
    ("iexcl", "\u{a1}"),
    ("iquest", "\u{bf}"),
    ("shy", "\u{ad}"),
    ("micro", "\u{b5}"),
    ("dagger", "\u{2020}"),
    ("Dagger", "\u{2021}"),
    ("permil", "\u{2030}"),
    ("larr", "\u{2190}"),
    ("rarr", "\u{2192}"),
    ("uarr", "\u{2191}"),
    ("darr", "\u{2193}"),
    ("harr", "\u{2194}"),
    ("hearts", "\u{2665}"),
    ("ensp", "\u{2002}"),
    ("emsp", "\u{2003}"),
    ("thinsp", "\u{2009}"),
    ("zwnj", "\u{200c}"),
    ("zwj", "\u{200d}"),
    ("tab", "\t"),
    ("newline", "\n"),
    ("excl", "!"),
    ("num", "#"),
    ("dollar", "$"),
    ("percnt", "%"),
    ("lpar", "("),
    ("rpar", ")"),
    ("ast", "*"),
    ("plus", "+"),
    ("comma", ","),
    ("period", "."),
    ("sol", "/"),
    ("colon", ":"),
    ("semi", ";"),
    ("equals", "="),
    ("quest", "?"),
    ("commat", "@"),
    ("lsqb", "["),
    ("bsol", "\\"),
    ("rsqb", "]"),
    ("lowbar", "_"),
    ("grave", "`"),
    ("lcub", "{"),
    ("verbar", "|"),
    ("rcub", "}"),
    ("acute", "\u{b4}"),
    ("uml", "\u{a8}"),
    ("ordf", "\u{aa}"),
    ("ordm", "\u{ba}"),
    ("not", "\u{ac}"),
    ("sup1", "\u{b9}"),
    ("sup2", "\u{b2}"),
    ("sup3", "\u{b3}"),
    ("Agrave", "\u{c0}"),
    ("Aacute", "\u{c1}"),
    ("Acirc", "\u{c2}"),
    ("Atilde", "\u{c3}"),
    ("Auml", "\u{c4}"),
    ("Aring", "\u{c5}"),
    ("AElig", "\u{c6}"),
    ("Ccedil", "\u{c7}"),
    ("Egrave", "\u{c8}"),
    ("Eacute", "\u{c9}"),
    ("Ecirc", "\u{ca}"),
    ("Euml", "\u{cb}"),
    ("Igrave", "\u{cc}"),
    ("Iacute", "\u{cd}"),
    ("Icirc", "\u{ce}"),
    ("Iuml", "\u{cf}"),
    ("Ntilde", "\u{d1}"),
    ("Ograve", "\u{d2}"),
    ("Oacute", "\u{d3}"),
    ("Ocirc", "\u{d4}"),
    ("Otilde", "\u{d5}"),
    ("Ouml", "\u{d6}"),
    ("Oslash", "\u{d8}"),
    ("Ugrave", "\u{d9}"),
    ("Uacute", "\u{da}"),
    ("Ucirc", "\u{db}"),
    ("Uuml", "\u{dc}"),
    ("Yacute", "\u{dd}"),
    ("szlig", "\u{df}"),
    ("agrave", "\u{e0}"),
    ("aacute", "\u{e1}"),
    ("acirc", "\u{e2}"),
    ("atilde", "\u{e3}"),
    ("auml", "\u{e4}"),
    ("aring", "\u{e5}"),
    ("aelig", "\u{e6}"),
    ("ccedil", "\u{e7}"),
    ("egrave", "\u{e8}"),
    ("eacute", "\u{e9}"),
    ("ecirc", "\u{ea}"),
    ("euml", "\u{eb}"),
    ("igrave", "\u{ec}"),
    ("iacute", "\u{ed}"),
    ("icirc", "\u{ee}"),
    ("iuml", "\u{ef}"),
    ("ntilde", "\u{f1}"),
    ("ograve", "\u{f2}"),
    ("oacute", "\u{f3}"),
    ("ocirc", "\u{f4}"),
    ("otilde", "\u{f5}"),
    ("ouml", "\u{f6}"),
    ("oslash", "\u{f8}"),
    ("ugrave", "\u{f9}"),
    ("uacute", "\u{fa}"),
    ("ucirc", "\u{fb}"),
    ("uuml", "\u{fc}"),
    ("yacute", "\u{fd}"),
    ("yuml", "\u{ff}"),
];

/// How many [`ENTITIES`] decode without their semicolon.
const LEGACY: usize = 7;

/// Decodes character references in `s`. In an attribute value a legacy
/// reference without its semicolon followed by `=` or an alphanumeric is
/// left alone, as HTML5 says.
pub fn decode_entities(s: &str, attribute: bool) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'&' {
            let next = s[i..].find('&').map_or(b.len(), |k| i + k);
            out.push_str(&s[i..next]);
            i = next;
            continue;
        }
        if let Some((text, used)) = reference(&s[i + 1..], attribute) {
            out.push_str(&text);
            i += 1 + used;
        } else {
            out.push('&');
            i += 1;
        }
    }
    out
}

/// Decodes the reference after an `&`: the text and the bytes used.
fn reference(s: &str, attribute: bool) -> Option<(String, usize)> {
    let b = s.as_bytes();
    if b.first() == Some(&b'#') {
        let (hex, start) = match b.get(1) {
            Some(b'x' | b'X') => (true, 2),
            _ => (false, 1),
        };
        let mut i = start;
        let mut v: u32 = 0;
        while i < b.len() {
            let d = match (hex, b[i]) {
                (_, c @ b'0'..=b'9') => u32::from(c - b'0'),
                (true, c @ b'a'..=b'f') => u32::from(c - b'a' + 10),
                (true, c @ b'A'..=b'F') => u32::from(c - b'A' + 10),
                _ => break,
            };
            v = v
                .saturating_mul(if hex { 16 } else { 10 })
                .saturating_add(d);
            i += 1;
        }
        if i == start {
            return None;
        }
        if b.get(i) == Some(&b';') {
            i += 1;
        }
        let c = match v {
            0x80..=0x9F => char::from_u32(C1[(v - 0x80) as usize]),
            0 | 0xD800..=0xDFFF => None,
            _ => char::from_u32(v),
        }
        .unwrap_or('\u{fffd}');
        return Some((c.to_string(), i));
    }
    let n = b.iter().take_while(|c| c.is_ascii_alphanumeric()).count();
    if n == 0 {
        return None;
    }
    let name = &s[..n];
    let semi = b.get(n) == Some(&b';');
    if semi && let Some((_, v)) = ENTITIES.iter().find(|(k, _)| *k == name) {
        return Some((v.to_string(), n + 1));
    }
    // Legacy names match as a prefix without the semicolon (the longest).
    let mut best: Option<(&str, usize)> = None;
    for (k, v) in &ENTITIES[..LEGACY] {
        if name.starts_with(k) && best.is_none_or(|(_, l)| k.len() > l) {
            best = Some((v, k.len()));
        }
    }
    let (v, l) = best?;
    if attribute
        && b.get(l)
            .is_some_and(|c| *c == b'=' || c.is_ascii_alphanumeric())
    {
        return None;
    }
    Some((v.to_string(), l))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(d: &Doc, n: usize, out: &mut String) {
        match &d.nodes[n].kind {
            Kind::Root => {}
            Kind::Element { name, .. } => out.push_str(&format!("<{name}>")),
            Kind::Text(t) => out.push_str(&format!("{t:?}")),
            Kind::Comment => out.push_str("<!>"),
        }
        for &c in &d.nodes[n].children {
            shape(d, c, out);
        }
        if let Kind::Element { name, .. } = &d.nodes[n].kind {
            out.push_str(&format!("</{name}>"));
        }
    }

    fn tree(s: &str) -> String {
        let d = parse_fragment(s);
        let mut out = String::new();
        shape(&d, 0, &mut out);
        out
    }

    #[test]
    fn fragments_parse_like_html5() {
        for (input, want) in [
            ("a<b>b</b>c", r#""a"<b>"b"</b>"c""#),
            ("<p>one<p>two", r#"<p>"one"</p><p>"two"</p>"#),
            (
                "<ul><li>a<li>b</ul>",
                r#"<ul><li>"a"</li><li>"b"</li></ul>"#,
            ),
            ("x<br>y</br>z", r#""x"<br></br>"y"<br></br>"z""#),
            ("</p>", "<p></p>"),
            (
                "<html><head><title>t</title></head><body>x</body></html>",
                r#"<title>"t"</title>"x""#,
            ),
            ("<script>a<b>c</script>d", r#"<script>"a<b>c"</script>"d""#),
            ("<pre>\nx</pre>", r#"<pre>"x"</pre>"#),
            ("a<!-- c -->b", r#""a"<!>"b""#),
            ("<!DOCTYPE html>x", r#"<!>"x""#),
            ("a < b", r#""a < b""#),
            ("<td>x</td>", r#""x""#),
            (
                "<table><tr><td>a<td>b</table>",
                r#"<table><tr><td>"a"</td><td>"b"</td></tr></table>"#,
            ),
            ("<b>x", r#"<b>"x"</b>"#),
            ("<div><b>x</div>y", r#"<div><b>"x"</b></div>"y""#),
            ("<b>unterminated", r#"<b>"unterminated"</b>"#),
            ("<a href='u", ""),
        ] {
            assert_eq!(tree(input), want, "{input:?}");
        }
    }

    #[test]
    fn attributes_and_references() {
        let d = parse_fragment(r#"<a HREF="x?a=1&amp;b=2" href=no title=&quot;q&quot;>t</a>"#);
        let a = d.nodes[0].children[0];
        assert_eq!(d.attr(a, "href"), "x?a=1&b=2");
        assert_eq!(d.attr(a, "title"), "\"q\"");
        for (input, want) in [
            ("&amp;&lt;&gt;&quot;&apos;&nbsp;", "&<>\"'\u{a0}"),
            ("&#65;&#x42;&#X43;&#0;&#x80;", "ABC\u{fffd}\u{20ac}"),
            ("&ampx &copy2 &unknown; & &", "&x \u{a9}2 &unknown; & &"),
        ] {
            assert_eq!(decode_entities(input, false), want, "{input:?}");
        }
        assert_eq!(decode_entities("a&amp=b", true), "a&amp=b");
    }
}
