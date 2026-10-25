package bridge

import (
	"net/url"
	"regexp"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// Text crosses the bridge in two dialects: Mumble clients send and render a
// subset of HTML (Qt's rich text: <b>, <i>, <a>, <br>, <p>, lists, tables,
// inline images as data: URLs), neo clients the Markdown subset of
// web/src/components/dialogs/markdown.tsx (**bold**, *italic*, ~~strike~~,
// `code`, fenced code, [links](url), bare URLs, > quotes, - and 1. lists,
// line breaks, blank-line paragraphs, \-escapes). htmlToMarkdown and
// markdownToHTML translate what both can say and degrade the rest to plain
// text; neither ever lets markup from one side reach the other unescaped
// (the web client renders no HTML at all, and Mumble clients get only tags
// this file writes, with every text escaped).

// markdownSpecial are the characters the neo Markdown subset gives meaning
// to inline or at a line start; literal ones from HTML text are escaped.
const markdownSpecial = "\\`*_~[]()#+-.!>"

// htmlToMarkdown converts a Mumble message, comment or channel description.
// Images (Mumble pastes them inline as data: URLs) become "[image]".
func htmlToMarkdown(s string) string {
	if !strings.ContainsAny(s, "<&") {
		// Plain text, as Mumble's own markdown and text modes may send.
		return escapeMarkdown(s)
	}
	nodes, err := html.ParseFragment(strings.NewReader(s), &html.Node{Type: html.ElementNode, DataAtom: atom.Body, Data: "body"})
	if err != nil {
		return escapeMarkdown(s)
	}
	var w mdWriter
	for _, n := range nodes {
		w.node(n, 0)
	}
	return strings.TrimSpace(collapseBlankLines(w.b.String()))
}

type mdWriter struct {
	b     strings.Builder
	quote int // blockquote depth
}

// lineStart reports whether the output is at the start of a line.
func (w *mdWriter) lineStart() bool {
	s := w.b.String()
	return s == "" || strings.HasSuffix(s, "\n")
}

func (w *mdWriter) newline() {
	w.b.WriteByte('\n')
	for range w.quote {
		w.b.WriteString("> ")
	}
}

// block ends the current line and leaves a blank line before what follows.
func (w *mdWriter) block() {
	s := w.b.String()
	if s == "" {
		return
	}
	if !strings.HasSuffix(s, "\n") {
		w.newline()
	}
	w.newline()
}

func (w *mdWriter) children(n *html.Node, depth int) {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		w.node(c, depth+1)
	}
}

// wrap writes children between delimiters, unless they render to nothing.
func (w *mdWriter) wrap(n *html.Node, depth int, open, close string) {
	var inner mdWriter
	inner.quote = w.quote
	inner.children(n, depth)
	t := inner.b.String()
	if strings.TrimSpace(t) == "" {
		w.b.WriteString(t)
		return
	}
	w.b.WriteString(open + t + close)
}

func (w *mdWriter) node(n *html.Node, depth int) {
	if depth > 64 {
		return
	}
	switch n.Type {
	case html.TextNode:
		// HTML whitespace collapses; Qt's rich text does the same.
		t := strings.Join(strings.Fields(n.Data), " ")
		if t == "" {
			if n.Data != "" && !w.lineStart() {
				w.b.WriteByte(' ')
			}
			return
		}
		if n.Data[0] == ' ' || n.Data[0] == '\n' || n.Data[0] == '\t' {
			if !w.lineStart() {
				t = " " + t
			}
		}
		if last := n.Data[len(n.Data)-1]; last == ' ' || last == '\n' || last == '\t' {
			t += " "
		}
		w.b.WriteString(escapeMarkdown(t))
		return
	case html.ElementNode:
	default:
		w.children(n, depth)
		return
	}
	switch n.DataAtom {
	case atom.Script, atom.Style, atom.Head, atom.Title:
		return
	case atom.Br:
		w.newline()
	case atom.B, atom.Strong:
		w.wrap(n, depth, "**", "**")
	case atom.I, atom.Em:
		w.wrap(n, depth, "*", "*")
	case atom.S, atom.Strike, atom.Del:
		w.wrap(n, depth, "~~", "~~")
	case atom.Code, atom.Tt, atom.Kbd, atom.Samp:
		t := textOf(n)
		if t != "" {
			fence := "`"
			if strings.Contains(t, "`") {
				fence = "``"
			}
			w.b.WriteString(fence + t + fence)
		}
	case atom.Pre:
		w.block()
		t := strings.TrimRight(textOf(n), "\n")
		w.b.WriteString("```")
		for _, l := range strings.Split(t, "\n") {
			w.newline()
			w.b.WriteString(strings.ReplaceAll(l, "```", "` ``"))
		}
		w.newline()
		w.b.WriteString("```")
		w.block()
	case atom.A:
		href := safeURL(attr(n, "href"))
		var inner mdWriter
		inner.children(n, depth)
		label := strings.TrimSpace(inner.b.String())
		switch {
		case href == "":
			w.b.WriteString(label)
		case label == "" || label == escapeMarkdown(href):
			w.b.WriteString(href)
		default:
			w.b.WriteString("[" + label + "](" + strings.NewReplacer("(", "%28", ")", "%29", " ", "%20").Replace(href) + ")")
		}
	case atom.Img:
		w.b.WriteString("[image]")
	case atom.P, atom.Div, atom.H1, atom.H2, atom.H3, atom.H4, atom.H5, atom.H6, atom.Table, atom.Center:
		w.block()
		if isHeading(n.DataAtom) {
			w.wrap(n, depth, "**", "**")
		} else {
			w.children(n, depth)
		}
		w.block()
	case atom.Tr:
		if !w.lineStart() {
			w.newline()
		}
		w.children(n, depth)
	case atom.Td, atom.Th:
		w.children(n, depth)
		w.b.WriteByte(' ')
	case atom.Blockquote:
		w.block()
		w.quote++
		w.b.WriteString("> ")
		w.children(n, depth)
		w.quote--
		w.block()
	case atom.Ul, atom.Ol:
		w.block()
		i := 0
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			if c.Type != html.ElementNode || c.DataAtom != atom.Li {
				continue
			}
			i++
			if !w.lineStart() {
				w.newline()
			}
			if n.DataAtom == atom.Ol {
				w.b.WriteString(itoa(i) + ". ")
			} else {
				w.b.WriteString("- ")
			}
			var inner mdWriter
			inner.children(c, depth+1)
			w.b.WriteString(strings.Join(strings.Fields(inner.b.String()), " "))
		}
		w.block()
	default:
		w.children(n, depth)
	}
}

func isHeading(a atom.Atom) bool {
	switch a {
	case atom.H1, atom.H2, atom.H3, atom.H4, atom.H5, atom.H6:
		return true
	}
	return false
}

func itoa(i int) string {
	if i < 10 {
		return string(rune('0' + i))
	}
	return itoa(i/10) + string(rune('0'+i%10))
}

func attr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Key == key {
			return a.Val
		}
	}
	return ""
}

// textOf is the text content of n, unescaped and unformatted.
func textOf(n *html.Node) string {
	var b strings.Builder
	var walk func(*html.Node, int)
	walk = func(n *html.Node, depth int) {
		if depth > 64 {
			return
		}
		switch {
		case n.Type == html.TextNode:
			b.WriteString(n.Data)
		case n.Type == html.ElementNode && n.DataAtom == atom.Br:
			b.WriteByte('\n')
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c, depth+1)
		}
	}
	walk(n, 0)
	return b.String()
}

func escapeMarkdown(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r < 0x80 && strings.ContainsRune(markdownSpecial, r) {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

var blankLines = regexp.MustCompile(`\n(?:[ >]*\n){2,}`)

func collapseBlankLines(s string) string { return blankLines.ReplaceAllString(s, "\n\n") }

// safeURL returns href when it is an absolute http, https or mailto URL
// (the only links the neo subset renders), else "".
func safeURL(href string) string {
	href = strings.TrimSpace(href)
	if href == "" || strings.ContainsFunc(href, func(r rune) bool { return r <= ' ' || r == 0x7f }) {
		return ""
	}
	u, err := url.Parse(href)
	if err != nil {
		return ""
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		if u.Host == "" {
			return ""
		}
	case "mailto":
	default:
		return ""
	}
	return u.String()
}

// markdownToHTML converts neo Markdown for a Mumble client: every text is
// HTML-escaped, and only the tags below are written.
func markdownToHTML(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	lines := strings.Split(s, "\n")
	var b strings.Builder
	var para []string
	flush := func() {
		if len(para) == 0 {
			return
		}
		if b.Len() > 0 {
			b.WriteString("<br/>")
		}
		for i, l := range para {
			if i > 0 {
				b.WriteString("<br/>")
			}
			b.WriteString(inlineHTML(l))
		}
		para = para[:0]
	}
	for i := 0; i < len(lines); i++ {
		l := lines[i]
		t := strings.TrimSpace(l)
		switch {
		case strings.HasPrefix(t, "```"):
			flush()
			var code []string
			for i++; i < len(lines) && !strings.HasPrefix(strings.TrimSpace(lines[i]), "```"); i++ {
				code = append(code, lines[i])
			}
			b.WriteString("<pre>" + html.EscapeString(strings.Join(code, "\n")) + "</pre>")
		case t == "":
			flush()
		case strings.HasPrefix(t, ">"):
			flush()
			var q []string
			for ; i < len(lines) && strings.HasPrefix(strings.TrimSpace(lines[i]), ">"); i++ {
				q = append(q, strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(lines[i]), ">"), " "))
			}
			i--
			b.WriteString("<blockquote>" + markdownToHTML(strings.Join(q, "\n")) + "</blockquote>")
		case listItem(t) != "":
			flush()
			kind := listKind(t)
			b.WriteString("<" + kind + ">")
			for ; i < len(lines); i++ {
				lt := strings.TrimSpace(lines[i])
				item := listItem(lt)
				if item == "" || listKind(lt) != kind {
					break
				}
				b.WriteString("<li>" + inlineHTML(item) + "</li>")
			}
			i--
			b.WriteString("</" + kind + ">")
		default:
			para = append(para, l)
		}
	}
	flush()
	return b.String()
}

var orderedItem = regexp.MustCompile(`^[0-9]{1,9}[.)] `)

// listItem returns the text of a list item line, or "".
func listItem(t string) string {
	if strings.HasPrefix(t, "- ") || strings.HasPrefix(t, "* ") || strings.HasPrefix(t, "+ ") {
		return strings.TrimSpace(t[2:])
	}
	if m := orderedItem.FindString(t); m != "" {
		return strings.TrimSpace(t[len(m):])
	}
	return ""
}

func listKind(t string) string {
	if orderedItem.MatchString(t) {
		return "ol"
	}
	return "ul"
}

// inlineHTML converts one line of inline Markdown.
func inlineHTML(s string) string {
	var b strings.Builder
	inline(&b, s, 0)
	return b.String()
}

var bareURL = regexp.MustCompile(`^(?:https?://|mailto:)[^\s<>"]+`)

func inline(b *strings.Builder, s string, depth int) {
	if depth > 8 {
		b.WriteString(html.EscapeString(s))
		return
	}
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case c == '\\' && i+1 < len(s) && strings.IndexByte(markdownSpecial, s[i+1]) >= 0:
			b.WriteString(html.EscapeString(s[i+1 : i+2]))
			i += 2
			continue
		case c == '`':
			n := 1
			for i+n < len(s) && s[i+n] == '`' {
				n++
			}
			fence := s[i : i+n]
			if j := strings.Index(s[i+n:], fence); j >= 0 {
				b.WriteString("<code>" + html.EscapeString(strings.TrimSpace(s[i+n:i+n+j])) + "</code>")
				i += 2*n + j
				continue
			}
		case c == '*' || c == '_' || c == '~':
			if n := emphasis(b, s, i, depth); n > 0 {
				i += n
				continue
			}
		case c == '[':
			if j := strings.Index(s[i:], "]("); j > 0 {
				if k := closingParen(s[i+j+2:]); k >= 0 {
					label, href := s[i+1:i+j], safeURL(s[i+j+2:i+j+2+k])
					if href != "" {
						b.WriteString(`<a href="` + html.EscapeString(href) + `">`)
						inline(b, label, depth+1)
						b.WriteString("</a>")
					} else {
						inline(b, label, depth+1)
					}
					i += j + 3 + k
					continue
				}
			}
		case c == 'h' || c == 'm':
			if i == 0 || !isWordByte(s[i-1]) {
				if m := bareURL.FindString(s[i:]); m != "" {
					m = strings.TrimRight(m, ".,;:!?)")
					if href := safeURL(m); href != "" {
						b.WriteString(`<a href="` + html.EscapeString(href) + `">` + html.EscapeString(m) + "</a>")
						i += len(m)
						continue
					}
				}
			}
		}
		b.WriteString(html.EscapeString(s[i : i+1]))
		i++
	}
}

// emphasis writes the bold, italic or strike span starting at s[i] and
// returns how many bytes it took (0: not a span, the delimiter is literal).
func emphasis(b *strings.Builder, s string, i, depth int) int {
	for _, d := range []struct{ delim, tag string }{{"**", "b"}, {"__", "b"}, {"~~", "s"}, {"*", "i"}, {"_", "i"}} {
		if !strings.HasPrefix(s[i:], d.delim) {
			continue
		}
		rest := s[i+len(d.delim):]
		j := strings.Index(rest, d.delim)
		if j <= 0 || rest[0] == ' ' || rest[j-1] == ' ' {
			continue
		}
		// _ inside a word is literal (snake_case).
		if d.delim[0] == '_' && i > 0 && isWordByte(s[i-1]) {
			continue
		}
		b.WriteString("<" + d.tag + ">")
		inline(b, rest[:j], depth+1)
		b.WriteString("</" + d.tag + ">")
		return 2*len(d.delim) + j
	}
	return 0
}

// closingParen is the index of the ")" that closes a link destination
// (balanced parentheses inside it count, as in CommonMark), or -1.
func closingParen(s string) int {
	depth := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '(':
			depth++
		case ')':
			if depth == 0 {
				return i
			}
			depth--
		}
	}
	return -1
}

func isWordByte(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= 0x80
}
