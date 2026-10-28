package monitor

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// MaxLogLines is how many WARN and ERROR lines the log tap keeps.
const MaxLogLines = 100

// LogLine is one captured WARN or ERROR record.
type LogLine struct {
	Time    time.Time
	Level   slog.Level
	Message string
	Attrs   string
}

// logBook is the log tap's shared state: the last MaxLogLines lines and
// counters (WARN, ERROR, and the subset that look like store errors).
type logBook struct {
	mu                sync.Mutex
	lines             *ring[LogLine]
	warns, errs       uint64
	storeErrs, dbBusy uint64
}

func newLogBook() *logBook { return &logBook{lines: newRing[LogLine](MaxLogLines)} }

func (b *logBook) add(l LogLine) {
	low := strings.ToLower(l.Message + " " + l.Attrs)
	b.mu.Lock()
	defer b.mu.Unlock()
	b.lines.push(l)
	if l.Level >= slog.LevelError {
		b.errs++
	} else {
		b.warns++
	}
	if strings.Contains(low, "database is locked") || strings.Contains(low, "sqlite_busy") || strings.Contains(low, "database table is locked") {
		b.dbBusy++
	} else if strings.Contains(low, "sqlite") || strings.Contains(low, "state: store") || strings.Contains(low, "store:") || strings.Contains(low, "database") {
		b.storeErrs++
	}
}

func (b *logBook) snapshot() (lines []LogLine, warns, errs, storeErrs, dbBusy uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lines.all(), b.warns, b.errs, b.storeErrs, b.dbBusy
}

// logTap is a slog.Handler that passes every record to the next handler
// and keeps WARN and ERROR records in a logBook.
type logTap struct {
	next   slog.Handler
	book   *logBook
	prefix string // attributes and groups from WithAttrs / WithGroup, formatted
	group  string
}

// Enabled is true for WARN and above (always captured) and whatever the
// next handler wants.
func (h *logTap) Enabled(ctx context.Context, l slog.Level) bool {
	return l >= slog.LevelWarn || h.next.Enabled(ctx, l)
}

func (h *logTap) Handle(ctx context.Context, r slog.Record) error {
	if r.Level >= slog.LevelWarn {
		var sb strings.Builder
		sb.WriteString(h.prefix)
		r.Attrs(func(a slog.Attr) bool {
			appendAttr(&sb, h.group, a)
			return true
		})
		t := r.Time
		if t.IsZero() {
			t = time.Now()
		}
		h.book.add(LogLine{Time: t, Level: r.Level, Message: r.Message, Attrs: strings.TrimSpace(sb.String())})
	}
	if h.next.Enabled(ctx, r.Level) {
		return h.next.Handle(ctx, r)
	}
	return nil
}

func (h *logTap) WithAttrs(as []slog.Attr) slog.Handler {
	var sb strings.Builder
	sb.WriteString(h.prefix)
	for _, a := range as {
		appendAttr(&sb, h.group, a)
	}
	return &logTap{next: h.next.WithAttrs(as), book: h.book, prefix: sb.String(), group: h.group}
}

func (h *logTap) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	g := name
	if h.group != "" {
		g = h.group + "." + name
	}
	return &logTap{next: h.next.WithGroup(name), book: h.book, prefix: h.prefix, group: g}
}

func appendAttr(sb *strings.Builder, group string, a slog.Attr) {
	a.Value = a.Value.Resolve()
	if a.Equal(slog.Attr{}) {
		return
	}
	key := a.Key
	if group != "" {
		key = group + "." + key
	}
	if a.Value.Kind() == slog.KindGroup {
		for _, sub := range a.Value.Group() {
			appendAttr(sb, key, sub)
		}
		return
	}
	v := a.Value.String()
	if strings.ContainsAny(v, " \t\"=") {
		v = fmt.Sprintf("%q", v)
	}
	sb.WriteByte(' ')
	sb.WriteString(key)
	sb.WriteByte('=')
	sb.WriteString(v)
}
