package bridge

import (
	"strings"
	"testing"
)

func TestHTMLToMarkdown(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"plain text", "plain text"},
		{"a * b_c", `a \* b\_c`},
		{"<b>bold</b> and <i>it</i> and <s>gone</s>", "**bold** and *it* and ~~gone~~"},
		{"<strong>x</strong><em>y</em>", "**x***y*"},
		{"fish &amp; chips &lt;3", `fish & chips <3`},
		{"line one<br>line two<br/>three", "line one\nline two\nthree"},
		{"<p>para one</p><p>para two</p>", "para one\n\npara two"},
		{`<a href="https://example.org/x">site</a>`, "[site](https://example.org/x)"},
		{`<a href="https://example.org/">https://example.org/</a>`, "https://example.org/"},
		{`<a href="javascript:alert(1)">click</a>`, "click"},
		{`<img src="data:image/png;base64,AAAA">`, "[image]"},
		{"<code>x*y</code>", "`x*y`"},
		{"<pre>a\n  b</pre>", "```\na\n  b\n```"},
		{"<ul><li>one</li><li>two</li></ul>", "- one\n- two"},
		{"<ol><li>one</li><li>two</li></ol>", "1. one\n2. two"},
		{"<blockquote>quoted</blockquote>", "> quoted"},
		{"<script>alert(1)</script>hi", "hi"},
		{"<html><head><title>x</title></head><body><p>Mumble <span style='color:red'>rich</span> text</p></body></html>", "Mumble rich text"},
		{"<h1>Title</h1>body", "**Title**\n\nbody"},
	} {
		if got := htmlToMarkdown(tc.in); got != tc.want {
			t.Errorf("htmlToMarkdown(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestMarkdownToHTML(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"plain", "plain"},
		{"**bold** *it* __b2__ _i2_ ~~del~~", "<b>bold</b> <i>it</i> <b>b2</b> <i>i2</i> <s>del</s>"},
		{"snake_case_name", "snake_case_name"},
		{"2 * 3 * 4", "2 * 3 * 4"},
		{"`a < b`", "<code>a &lt; b</code>"},
		{"<script>alert(1)</script>", "&lt;script&gt;alert(1)&lt;/script&gt;"},
		{"[site](https://example.org)", `<a href="https://example.org">site</a>`},
		{"[bad](javascript:alert(1))", "bad"},
		{"see https://example.org/a?b=1&c=2.", `see <a href="https://example.org/a?b=1&amp;c=2">https://example.org/a?b=1&amp;c=2</a>.`},
		{`\*not italic\*`, "*not italic*"},
		{"one\ntwo", "one<br/>two"},
		{"one\n\ntwo", "one<br/>two"},
		{"- a\n- b", "<ul><li>a</li><li>b</li></ul>"},
		{"1. a\n2. b", "<ol><li>a</li><li>b</li></ol>"},
		{"> quote", "<blockquote>quote</blockquote>"},
		{"```\nx < y\n```", "<pre>x &lt; y</pre>"},
		{`"quotes" & 'apostrophes'`, "&#34;quotes&#34; &amp; &#39;apostrophes&#39;"},
	} {
		if got := markdownToHTML(tc.in); got != tc.want {
			t.Errorf("markdownToHTML(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// Markup survives a round trip through both conversions.
func TestTextRoundTrip(t *testing.T) {
	for _, md := range []string{
		"**bold** and *italic*",
		"~~strike~~ `code`",
		"[a link](https://example.org/x)",
		`literal \* star`,
		"- one\n- two",
	} {
		if got := htmlToMarkdown(markdownToHTML(md)); got != md {
			t.Errorf("round trip %q -> %q -> %q", md, markdownToHTML(md), got)
		}
	}
}

// Hostile input stays linear and bounded (deep nesting is cut off).
func FuzzText(f *testing.F) {
	f.Add("<b><i>x</i></b>")
	f.Add("**a *b* c**")
	f.Add(strings.Repeat("<b>", 200) + "x")
	f.Add(strings.Repeat("**", 300))
	f.Fuzz(func(t *testing.T, s string) {
		h := markdownToHTML(s)
		if strings.Contains(strings.ToLower(h), "<script") {
			t.Fatalf("markdownToHTML let a script tag through: %q", h)
		}
		_ = htmlToMarkdown(s)
		_ = htmlToMarkdown(h)
	})
}
