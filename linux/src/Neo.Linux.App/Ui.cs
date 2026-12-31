// Small builders for views made in code (the Windows Ui.cs): the app builds
// its GTK widgets in C#, and refreshes what changed from AppModel's
// PropertyChanged (View.cs).

using Neo.Core;

namespace Neo.Linux.App;

public static class Ui
{
    public static Gtk.Label Text(string text, string? css = null, bool wrap = false, bool select = false, int maxLines = 0, float xalign = 0)
    {
        var l = Gtk.Label.New(text);
        l.Xalign = xalign;
        l.Valign = Gtk.Align.Center;
        if (wrap)
        {
            l.Wrap = true;
            l.WrapMode = Pango.WrapMode.WordChar;
            l.NaturalWrapMode = Gtk.NaturalWrapMode.Word;
        }
        else
        {
            l.Ellipsize = Pango.EllipsizeMode.End;
        }
        if (maxLines > 0)
        {
            l.Wrap = true;
            l.Lines = maxLines;
            l.Ellipsize = Pango.EllipsizeMode.End;
        }
        l.Selectable = select;
        if (css is not null) foreach (var c in css.Split(' ', StringSplitOptions.RemoveEmptyEntries)) l.AddCssClass(c);
        return l;
    }

    /// <summary>Pango markup in a label (Markdown runs: PangoMarkup).</summary>
    public static Gtk.Label Markup(string markup, string? css = null, bool select = true, int maxLines = 0)
    {
        var l = Text("", css, wrap: true, select: select, maxLines: maxLines);
        l.SetMarkup(markup);
        return l;
    }

    /// <summary>Markdown as a selectable, wrapping label.</summary>
    public static Gtk.Label Markdown(string src, string? css = null, int maxLines = 0) => Markup(PangoMarkup.FromMarkdown(src), css, maxLines: maxLines);

    public static Gtk.Label Caption(string text, bool wrap = false) => Text(text, "caption dim-label", wrap);

    public static Gtk.Label Title(string text, string css = "title-2") => Text(text, css, wrap: true);

    public static Gtk.Label Mono(string text, bool select = true) => Text(text, "monospace", wrap: true, select: select);

    public static Gtk.Image Icon(string name, int size = 16, string? css = null)
    {
        var i = Gtk.Image.NewFromIconName(name);
        i.PixelSize = size;
        i.Valign = Gtk.Align.Center;
        if (css is not null) foreach (var c in css.Split(' ', StringSplitOptions.RemoveEmptyEntries)) i.AddCssClass(c);
        return i;
    }

    /// <summary>The app icon (Assets/icon.png), `size` px square with its own transparent margin.</summary>
    public static Gtk.Image Logo(int size)
    {
        var i = Gtk.Image.NewFromFile(System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "icon.png"));
        i.PixelSize = size;
        i.Halign = Gtk.Align.Center;
        return i;
    }

    public static Gtk.Box HBox(int spacing = 8, params Gtk.Widget[] children)
    {
        var b = Gtk.Box.New(Gtk.Orientation.Horizontal, spacing);
        foreach (var c in children) b.Append(c);
        return b;
    }

    public static Gtk.Box VBox(int spacing = 8, params Gtk.Widget[] children)
    {
        var b = Gtk.Box.New(Gtk.Orientation.Vertical, spacing);
        foreach (var c in children) b.Append(c);
        return b;
    }

    /// <summary>Remove every child of a box.</summary>
    public static void Clear(Gtk.Box box)
    {
        while (box.GetFirstChild() is { } c) box.Remove(c);
    }

    /// <summary>
    /// Remove a list's rows, and only its rows. Not GtkListBox.RemoveAll: it
    /// removes the first child until there is none, and a popover parented to
    /// the list (a context menu, the local volume popover) is a child but not
    /// a row, which gtk_list_box_remove refuses ("Tried to remove non-child"):
    /// RemoveAll then spins forever on the main loop. The rows are dropped:
    /// their wrappers are released (GirLifetime).
    /// </summary>
    public static void RemoveRows(Gtk.ListBox list) => GirLifetime.RemoveRows(list);

    public static T Css<T>(this T w, string classes) where T : Gtk.Widget
    {
        foreach (var c in classes.Split(' ', StringSplitOptions.RemoveEmptyEntries)) w.AddCssClass(c);
        return w;
    }

    public static T Tip<T>(this T w, string tip) where T : Gtk.Widget
    {
        w.TooltipText = tip;
        return w;
    }

    public static T Margins<T>(this T w, int top, int end, int bottom, int start) where T : Gtk.Widget
    {
        w.MarginTop = top;
        w.MarginEnd = end;
        w.MarginBottom = bottom;
        w.MarginStart = start;
        return w;
    }

    public static T Margins<T>(this T w, int all) where T : Gtk.Widget => w.Margins(all, all, all, all);

    public static T Expand<T>(this T w, bool h = true, bool v = false) where T : Gtk.Widget
    {
        w.Hexpand = h;
        w.Vexpand = v;
        return w;
    }

    public static T Align<T>(this T w, Gtk.Align h, Gtk.Align v = Gtk.Align.Fill) where T : Gtk.Widget
    {
        w.Halign = h;
        w.Valign = v;
        return w;
    }

    public static T Show<T>(this T w, bool visible) where T : Gtk.Widget
    {
        w.Visible = visible;
        return w;
    }

    public static Gtk.Button Button(string label, Action click, string? css = null, bool enabled = true)
    {
        var b = Gtk.Button.NewWithLabel(label);
        b.Sensitive = enabled;
        if (css is not null) b.Css(css);
        b.OnClicked += (_, _) => click();
        return b;
    }

    public static Gtk.Button IconButton(string icon, string tip, Action click, string css = "flat")
    {
        var b = Gtk.Button.NewFromIconName(icon);
        b.Css(css);
        b.TooltipText = tip;
        b.OnClicked += (_, _) => click();
        return b;
    }

    /// <summary>A button with an icon and a label (Adw.ButtonContent).</summary>
    public static Gtk.Button IconLabelButton(string icon, string label, Action click, string? css = null)
    {
        var content = Adw.ButtonContent.New();
        content.IconName = icon;
        content.Label = label;
        var b = Gtk.Button.New();
        b.Child = content;
        if (css is not null) b.Css(css);
        b.OnClicked += (_, _) => click();
        return b;
    }

    public static Gtk.Separator Separator(Gtk.Orientation o = Gtk.Orientation.Horizontal) => Gtk.Separator.New(o);

    public static Gtk.ScrolledWindow Scroll(Gtk.Widget child, bool horizontal = false)
    {
        var s = Gtk.ScrolledWindow.New();
        s.Child = child;
        s.HscrollbarPolicy = horizontal ? Gtk.PolicyType.Automatic : Gtk.PolicyType.Never;
        s.VscrollbarPolicy = horizontal ? Gtk.PolicyType.Never : Gtk.PolicyType.Automatic;
        s.Vexpand = !horizontal;
        s.Hexpand = true;
        return s;
    }

    /// <summary>A pill with text (a tag, "Classic", "this PC").</summary>
    public static Gtk.Label Pill(string text, string tone = "warn") => Text(text, $"neo-pill {tone}").Align(Gtk.Align.Start, Gtk.Align.Center);

    /// <summary>An unread count: a pill, amber when a line mentions you (ChatHeader.swift UnreadBadge).</summary>
    public static Gtk.Label Unread(int count, bool mentioned = false)
    {
        var l = Text(count > 99 ? "99+" : $"{count}", mentioned ? "neo-unread mention" : "neo-unread", xalign: 0.5f);
        l.Valign = Gtk.Align.Center;
        l.TooltipText = $"{count} unread";
        return l;
    }

    /// <summary>A label with an icon, for an error or warning line.</summary>
    public static Gtk.Box Notice(string icon, string text, string tone)
    {
        var i = Icon(icon, 14, tone);
        i.Valign = Gtk.Align.Start;
        i.MarginTop = 2;
        var t = Text(text, tone, wrap: true).Expand();
        return HBox(8, i, t);
    }

    /// <summary>A dialog header: symbol, title, one line (the Mac's DialogHeader).</summary>
    public static Gtk.Box DialogHeader(string icon, string title, string subtitle, string tone = "neo-accent")
    {
        var i = Icon(icon, 32, tone);
        i.Valign = Gtk.Align.Start;
        var text = VBox(2, Text(title, "title-3", wrap: true), Text(subtitle, "dim-label", wrap: true));
        text.Hexpand = true;
        var g = HBox(14, i, text);
        g.MarginBottom = 6;
        return g;
    }

    /// <summary>A boxed list (libadwaita's card list) holding rows.</summary>
    public static Gtk.ListBox BoxedList(params Gtk.Widget[] rows)
    {
        var l = Gtk.ListBox.New();
        l.SelectionMode = Gtk.SelectionMode.None;
        l.AddCssClass("boxed-list");
        foreach (var r in rows) l.Append(r);
        return l;
    }

    /// <summary>A row whose value is text (an info dialog's LabeledContent).</summary>
    public static Adw.ActionRow ValueRow(string label, string value, bool mono = false, string? tone = null)
    {
        var r = Adw.ActionRow.New();
        r.Title = Escape(label);
        var v = Text(value, mono ? "monospace" : "dim-label", wrap: true, select: true, xalign: 1);
        Natural(v, 32);
        if (tone is not null)
        {
            v.AddCssClass(tone);
            r.AddCssClass(tone);
        }
        r.AddSuffix(v);
        return r;
    }

    /// <summary>
    /// Give a wrapping label its natural width up to max characters: a wrapping
    /// label otherwise asks for almost nothing, and a row's suffix wraps after
    /// every word ("6 /" over "100").
    /// </summary>
    public static Gtk.Label Natural(Gtk.Label l, int max)
    {
        var len = l.GetText().Split('\n').Max(x => x.Length);
        l.WidthChars = Math.Min(len, max);
        l.MaxWidthChars = max;
        return l;
    }

    /// <summary>Row titles and subtitles are markup in libadwaita: escape plain text.</summary>
    public static string Escape(string s) => PangoMarkup.Escape(s);

    /// <summary>Put text on the clipboard and say so.</summary>
    public static void Copy(string text, string what, AppModel model)
    {
        Gdk.Display.GetDefault()?.GetClipboard().SetText(text);
        model.ShowToast($"{what} copied");
    }

    public static Gtk.Button CopyButton(string text, string what, AppModel model)
    {
        var b = Button("Copy", () => Copy(text, what, model), "flat");
        b.TooltipText = $"Copy {what.ToLowerInvariant()}";
        b.Valign = Gtk.Align.Center;
        return b;
    }

    /// <summary>Format a time of day as the transcript does ("14:05").</summary>
    public static string Clock(double ms) =>
        DateTimeOffset.FromUnixTimeMilliseconds((long)ms).ToLocalTime().ToString("t", System.Globalization.CultureInfo.CurrentCulture);

    public static string DateTime(double ms) =>
        DateTimeOffset.FromUnixTimeMilliseconds((long)ms).ToLocalTime().ToString("g", System.Globalization.CultureInfo.CurrentCulture);

    /// <summary>Run on a primary click (single, or double with n = 2).</summary>
    public static void OnClick(Gtk.Widget w, Action<int, double, double> pressed, uint button = 1)
    {
        var g = Gtk.GestureClick.New();
        g.Button = button;
        g.OnPressed += (_, e) => pressed(e.NPress, e.X, e.Y);
        w.AddController(g);
    }

    /// <summary>Run on a secondary click (a context menu): x, y in the widget.</summary>
    public static void OnContext(Gtk.Widget w, Action<double, double> pressed)
    {
        var g = Gtk.GestureClick.New();
        g.Button = 3;
        g.OnPressed += (_, e) => pressed(e.X, e.Y);
        w.AddController(g);
        // Long press for touch.
        var lp = Gtk.GestureLongPress.New();
        lp.OnPressed += (_, e) => pressed(e.X, e.Y);
        w.AddController(lp);
    }

    /// <summary>A popover's rectangle pointing at (x, y) in its parent.</summary>
    public static Gdk.Rectangle Point(double x, double y, int w = 1, int h = 1)
    {
        var r = new Gdk.Rectangle();
        r.X = (int)x;
        r.Y = (int)y;
        r.Width = w;
        r.Height = h;
        return r;
    }

    /// <summary>The bounds of a widget in another (the popovers anchored on a list row).</summary>
    public static Gdk.Rectangle? BoundsIn(Gtk.Widget w, Gtk.Widget target)
    {
        if (!w.ComputeBounds(target, out var b)) return null;
        return Point(b.GetX(), b.GetY(), (int)Math.Max(1, b.GetWidth()), (int)Math.Max(1, b.GetHeight()));
    }
}
