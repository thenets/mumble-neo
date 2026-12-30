//! Go's RE2 pattern syntax, read by the regex crate.
//!
//! Go matches a name by runes (`.`, a negated class and a literal such as `é`
//! are one character each), but its `\w \d \s \b` are ASCII only, and it has
//! `\Q...\E`, which the regex crate lacks. So the engine runs with Unicode on,
//! over the name's UTF-8, and [`translate`] first rewrites the pattern to say
//! the same thing in the crate's syntax. It also refuses what Go refuses and
//! the crate would take (`a**`, `\u00e9`, flags other than `i m s U`, repeat
//! counts over 1000), and takes what Go takes and the crate would refuse (a
//! `{` that is not a repeat, octal escapes, `\p{^L}`, repeated group names).

const WORD: &str = "0-9A-Za-z_";
const DIGIT: &str = "0-9";
const SPACE: &str = "\\t\\n\\f\\r ";

/// The letters Go accepts after a backslash (besides digits and punctuation).
const GO_ESCAPES: &str = "afnrtvxAbBdDsSwWzpPQE";

/// Rewrites an RE2 pattern into the regex crate's syntax with the same
/// meaning. Pass the whole expression as Go compiles it, `^(?:expr)$`, so a
/// `\Q` without `\E` swallows the closing text as it does there.
pub fn translate(expr: &str) -> Result<String, String> {
    let cs: Vec<char> = expr.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    let mut in_class = false;
    let mut in_posix = false;
    // After a repetition operator: 0 no, 1 yes, 2 yes and made lazy by `?`.
    let mut rep = 0u8;
    while i < cs.len() {
        let c = cs[i];
        i += 1;
        let prev_rep = std::mem::take(&mut rep);
        if in_posix {
            out.push(c);
            if c == ']' {
                in_posix = false;
            }
            continue;
        }
        match c {
            '\\' => {
                let Some(&n) = cs.get(i) else {
                    return Err("trailing backslash at end of expression".into());
                };
                i += 1;
                match n {
                    'Q' => {
                        while i < cs.len() {
                            if cs[i] == '\\' && cs.get(i + 1) == Some(&'E') {
                                i += 2;
                                break;
                            }
                            push_literal(&mut out, cs[i]);
                            i += 1;
                        }
                    }
                    'E' => {}
                    'w' | 'd' | 's' => {
                        let set = match n {
                            'w' => WORD,
                            'd' => DIGIT,
                            _ => SPACE,
                        };
                        if in_class {
                            out.push_str(set);
                        } else {
                            out.push_str(&format!("[{set}]"));
                        }
                    }
                    'W' | 'D' | 'S' => {
                        let set = match n {
                            'W' => WORD,
                            'D' => DIGIT,
                            _ => SPACE,
                        };
                        out.push_str(&format!("[^{set}]"));
                    }
                    'b' | 'B' if !in_class => out.push_str(&format!("(?-u:\\{n})")),
                    'p' | 'P' => {
                        // `\p{^L}` is `\P{L}` and `\P{^L}` is `\p{L}`.
                        let negated = cs.get(i) == Some(&'{') && cs.get(i + 1) == Some(&'^');
                        out.push('\\');
                        out.push(match (n, negated) {
                            ('p', true) => 'P',
                            ('P', true) => 'p',
                            _ => n,
                        });
                        i += if negated { 2 } else { 0 };
                        if negated || cs.get(i) == Some(&'{') {
                            // The braces of the property name are copied.
                            if !negated {
                                i += 1;
                            }
                            out.push('{');
                            copy_braced(&cs, &mut i, &mut out);
                        }
                    }
                    'x' if cs.get(i) == Some(&'{') => {
                        i += 1;
                        out.push_str("\\x{");
                        copy_braced(&cs, &mut i, &mut out);
                    }
                    '0'..='7' => {
                        // An octal escape of up to three digits; a lone
                        // `\1`..`\7` is a back reference, which Go refuses.
                        let mut v = n as u32 - '0' as u32;
                        let mut digits = 1;
                        while digits < 3 && matches!(cs.get(i), Some('0'..='7')) {
                            v = v * 8 + (cs[i] as u32 - '0' as u32);
                            i += 1;
                            digits += 1;
                        }
                        if n != '0' && digits == 1 {
                            return Err("invalid escape sequence".into());
                        }
                        out.push_str(&format!("\\x{{{v:X}}}"));
                    }
                    _ if n.is_ascii_alphabetic() || n.is_ascii_digit() => {
                        if !GO_ESCAPES.contains(n) {
                            return Err(format!("invalid escape sequence: `\\{n}`"));
                        }
                        out.push('\\');
                        out.push(n);
                    }
                    _ if n.is_ascii() => push_literal(&mut out, n),
                    _ => return Err(format!("invalid escape sequence: `\\{n}`")),
                }
            }
            '[' if in_class => {
                if cs.get(i) == Some(&':') {
                    in_posix = true;
                    out.push('[');
                } else {
                    out.push_str("\\[");
                }
            }
            '[' => {
                in_class = true;
                out.push('[');
                if cs.get(i) == Some(&'^') {
                    out.push('^');
                    i += 1;
                }
                // A `]` right after the opening is a literal.
                if cs.get(i) == Some(&']') {
                    out.push_str("\\]");
                    i += 1;
                }
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '&' | '~' if in_class => {
                out.push('\\');
                out.push(c);
            }
            '(' if !in_class && cs.get(i) == Some(&'?') => {
                // A named group: the name is dropped (Go lets one repeat).
                let skip = if cs.get(i + 1) == Some(&'P') && cs.get(i + 2) == Some(&'<') {
                    Some(i + 3)
                } else if cs.get(i + 1) == Some(&'<') {
                    Some(i + 2)
                } else {
                    None
                };
                if let Some(start) = skip {
                    let len = cs[start..]
                        .iter()
                        .take_while(|c| c.is_ascii_alphanumeric() || **c == '_')
                        .count();
                    if len > 0 && cs.get(start + len) == Some(&'>') {
                        out.push('(');
                        i = start + len + 1;
                        continue;
                    }
                }
                // Flags: only RE2's.
                let mut j = i + 1;
                let mut flags = String::new();
                while j < cs.len() && (cs[j].is_ascii_alphabetic() || cs[j] == '-') {
                    flags.push(cs[j]);
                    j += 1;
                }
                if matches!(cs.get(j), Some(')' | ':'))
                    && !flags.is_empty()
                    && !flags.chars().all(|f| "imsU-".contains(f))
                {
                    return Err(format!("invalid or unsupported Perl syntax: `(?{flags}`"));
                }
                out.push('(');
            }
            '*' | '+' | '?' if !in_class => {
                rep = repeat(prev_rep, c == '?')?;
                out.push(c);
            }
            '{' if !in_class => {
                // A repeat is `{n}`, `{n,}` or `{n,m}`, each at most 1000;
                // any other `{` is a literal.
                let mut j = i;
                while j < cs.len() && (cs[j].is_ascii_digit() || cs[j] == ',') {
                    j += 1;
                }
                let body: String = cs[i..j].iter().collect();
                let parts: Vec<&str> = body.split(',').collect();
                let valid = cs.get(j) == Some(&'}') && !parts[0].is_empty() && parts.len() <= 2;
                if valid {
                    if parts
                        .iter()
                        .any(|p| p.parse::<u64>().is_ok_and(|n| n > 1000))
                    {
                        return Err("invalid repeat count".into());
                    }
                    rep = repeat(prev_rep, false)?;
                    out.push('{');
                    out.push_str(&body);
                    out.push('}');
                    i = j + 1;
                } else {
                    out.push_str("\\{");
                }
            }
            '}' if !in_class => out.push_str("\\}"),
            _ => out.push(c),
        }
    }
    Ok(out)
}

/// The state after one more repetition operator (`lazy` is a `?`), or the
/// error Go gives for `a**`.
fn repeat(prev: u8, lazy: bool) -> Result<u8, String> {
    match (prev, lazy) {
        (0, _) => Ok(1),
        (1, true) => Ok(2),
        _ => Err("invalid nested repetition operator".into()),
    }
}

/// Copies up to and including the `}` that closes a `\p{` or `\x{`; when
/// there is none, the rest (the engine then refuses it, as Go does).
fn copy_braced(cs: &[char], i: &mut usize, out: &mut String) {
    while *i < cs.len() {
        let c = cs[*i];
        *i += 1;
        out.push(c);
        if c == '}' {
            break;
        }
    }
}

/// One character as a literal, whatever the context.
fn push_literal(out: &mut String, c: char) {
    if c.is_ascii_alphanumeric() || !c.is_ascii() || c == ' ' || c == '_' {
        out.push(c);
    } else {
        out.push_str(&format!("\\x{{{:X}}}", c as u32));
    }
}
