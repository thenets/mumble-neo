// Small builders for views made in code: the app builds its UI in C# (no
// x:Bind), and refreshes what changed from AppModel's PropertyChanged.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Neo.Core;
using Windows.ApplicationModel.DataTransfer;
using Windows.UI.Text;

namespace Neo.App;

public static class Ui
{
    public static TextBlock Text(string text, double size = 14, FontWeight? weight = null, Brush? color = null, bool wrap = false,
        bool select = false, int maxLines = 0)
    {
        var t = new TextBlock
        {
            Text = text,
            FontSize = size,
            TextWrapping = wrap ? TextWrapping.Wrap : TextWrapping.NoWrap,
            TextTrimming = wrap ? TextTrimming.None : TextTrimming.CharacterEllipsis,
            IsTextSelectionEnabled = select,
            VerticalAlignment = VerticalAlignment.Center,
        };
        if (weight is { } w) t.FontWeight = w;
        if (color is not null) t.Foreground = color;
        if (maxLines > 0)
        {
            t.MaxLines = maxLines;
            t.TextWrapping = TextWrapping.Wrap;
            t.TextTrimming = TextTrimming.CharacterEllipsis;
        }
        return t;
    }

    public static TextBlock Caption(string text, Brush? color = null, bool wrap = false) =>
        Text(text, 12, color: color ?? Brand.Secondary, wrap: wrap);

    public static TextBlock Title(string text, double size = 20) => Text(text, size, FontWeights.SemiBold);

    public static TextBlock Mono(string text, double size = 12, bool select = true, bool wrap = true)
    {
        var t = Text(text, size, wrap: wrap, select: select);
        t.FontFamily = new FontFamily("Cascadia Mono, Consolas");
        return t;
    }

    public static FontIcon Icon(string glyph, double size = 14, Brush? color = null)
    {
        var i = new FontIcon { Glyph = glyph, FontSize = size, VerticalAlignment = VerticalAlignment.Center };
        if (color is not null) i.Foreground = color;
        return i;
    }

    /// <summary>
    /// The app icon, `size` px square with its own transparent margin: a
    /// picture from the app's Assets (icon.png, or tray-idle@2x.png, the
    /// heavier drawing for small sizes).
    /// </summary>
    public static Image Logo(double size, string file = "icon.png")
    {
        // The decode size goes before the source, so the picture is scaled once, for this display.
        var bmp = new BitmapImage { DecodePixelType = DecodePixelType.Logical, DecodePixelWidth = (int)size };
        bmp.UriSource = new Uri(System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", file));
        return new Image
        {
            Source = bmp,
            Width = size,
            Height = size,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
        };
    }

    public static StackPanel HStack(double spacing = 8, params UIElement[] children)
    {
        var p = new StackPanel { Orientation = Orientation.Horizontal, Spacing = spacing };
        foreach (var c in children) p.Children.Add(c);
        return p;
    }

    public static StackPanel VStack(double spacing = 8, params UIElement[] children)
    {
        var p = new StackPanel { Orientation = Orientation.Vertical, Spacing = spacing };
        foreach (var c in children) p.Children.Add(c);
        return p;
    }

    /// <summary>A Grid with the given column widths ("auto", "*", "2*", "120").</summary>
    public static Grid Columns(params string[] widths)
    {
        var g = new Grid();
        foreach (var w in widths) g.ColumnDefinitions.Add(new ColumnDefinition { Width = Length(w) });
        return g;
    }

    public static Grid Rows(params string[] heights)
    {
        var g = new Grid();
        foreach (var h in heights) g.RowDefinitions.Add(new RowDefinition { Height = Length(h) });
        return g;
    }

    public static GridLength Length(string w) => w switch
    {
        "auto" => GridLength.Auto,
        "*" => new GridLength(1, GridUnitType.Star),
        _ when w.EndsWith('*') => new GridLength(double.Parse(w[..^1], System.Globalization.CultureInfo.InvariantCulture), GridUnitType.Star),
        _ => new GridLength(double.Parse(w, System.Globalization.CultureInfo.InvariantCulture)),
    };

    public static T At<T>(this T e, int column, int row = 0, int columnSpan = 1) where T : FrameworkElement
    {
        Grid.SetColumn(e, column);
        Grid.SetRow(e, row);
        if (columnSpan > 1) Grid.SetColumnSpan(e, columnSpan);
        return e;
    }

    public static T Add<T>(this T panel, params UIElement[] children) where T : Panel
    {
        foreach (var c in children) panel.Children.Add(c);
        return panel;
    }

    public static T Tip<T>(this T e, string tip) where T : DependencyObject
    {
        ToolTipService.SetToolTip(e, tip);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(e, tip);
        return e;
    }

    public static T Named<T>(this T e, string name) where T : DependencyObject
    {
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(e, name);
        return e;
    }

    /// <summary>A card: the rounded, bordered group the settings and dialogs lay rows out in.</summary>
    public static Border Card(UIElement child, double padding = 16) => new()
    {
        Child = child,
        Padding = new Thickness(padding),
        CornerRadius = new CornerRadius(8),
        Background = Brand.CardBackground,
        BorderBrush = Brand.CardStroke,
        BorderThickness = new Thickness(1),
    };

    /// <summary>A section header above a card.</summary>
    public static TextBlock Header(string text) => new()
    {
        Text = text,
        FontSize = 14,
        FontWeight = FontWeights.SemiBold,
        Margin = new Thickness(2, 14, 0, 6),
    };

    /// <summary>A footer below a card.</summary>
    public static TextBlock Footer(string text) => new()
    {
        Text = text,
        FontSize = 12,
        Foreground = Brand.Secondary,
        TextWrapping = TextWrapping.Wrap,
        Margin = new Thickness(2, 6, 0, 0),
    };

    /// <summary>One row of a form: label on the left, the control on the right.</summary>
    public static Grid Row(string label, UIElement control, string? sub = null)
    {
        var g = Columns("*", "auto");
        g.MinHeight = 36;
        g.ColumnSpacing = 16;
        var left = VStack(1, Text(label, wrap: true));
        if (sub is not null) left.Children.Add(Caption(sub, wrap: true));
        left.VerticalAlignment = VerticalAlignment.Center;
        g.Children.Add(left.At(0));
        if (control is FrameworkElement fe)
        {
            fe.VerticalAlignment = VerticalAlignment.Center;
            fe.HorizontalAlignment = HorizontalAlignment.Right;
        }
        g.Children.Add(((FrameworkElement)control).At(1));
        return g;
    }

    /// <summary>A row whose value is text (an info dialog's LabeledContent).</summary>
    public static Grid ValueRow(string label, string value, bool mono = false, Brush? color = null)
    {
        var v = mono ? Mono(value) : Text(value, wrap: true, select: true);
        v.TextAlignment = TextAlignment.Right;
        v.HorizontalTextAlignment = TextAlignment.Right;
        v.MaxWidth = 340;
        if (color is not null) v.Foreground = color;
        var r = Row(label, v);
        if (color is not null) ((TextBlock)((StackPanel)r.Children[0]).Children[0]).Foreground = color;
        return r;
    }

    /// <summary>Rows separated by thin lines, in a card.</summary>
    public static Border Group(IEnumerable<UIElement> rows, double padding = 12)
    {
        var p = new StackPanel { Spacing = 0 };
        var first = true;
        foreach (var r in rows)
        {
            if (!first) p.Children.Add(Separator());
            first = false;
            if (r is FrameworkElement fe) fe.Margin = new Thickness(0, 6, 0, 6);
            p.Children.Add(r);
        }
        return Card(p, padding);
    }

    public static Border Separator() => new()
    {
        Height = 1,
        Background = Brand.Divider,
        HorizontalAlignment = HorizontalAlignment.Stretch,
    };

    public static Border VSeparator() => new()
    {
        Width = 1,
        Background = Brand.Divider,
        VerticalAlignment = VerticalAlignment.Stretch,
    };

    /// <summary>A pill with text (a tag, "Classic", "this PC").</summary>
    public static Border Pill(string text, Windows.UI.Color color, double opacity = 0.15, double size = 11)
    {
        var t = Text(text, size, FontWeights.SemiBold, new SolidColorBrush(color));
        return new Border
        {
            Child = t,
            Background = Brand.Brush(color, opacity),
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(6, 1, 6, 2),
            VerticalAlignment = VerticalAlignment.Center,
        };
    }

    public static Button Button(string label, Action click, bool accent = false, bool enabled = true)
    {
        var b = new Button { Content = label, IsEnabled = enabled };
        if (accent) b.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        b.Click += (_, _) => click();
        return b;
    }

    public static Button IconButton(string glyph, string tip, Action click, double size = 14)
    {
        var b = new Button
        {
            Content = Icon(glyph, size),
            Padding = new Thickness(6),
            Background = Brand.Transparent,
            BorderThickness = new Thickness(0),
        };
        b.Click += (_, _) => click();
        return b.Tip(tip);
    }

    public static HyperlinkButton Link(string label, Action click)
    {
        var b = new HyperlinkButton { Content = label, Padding = new Thickness(4, 2, 4, 2) };
        b.Click += (_, _) => click();
        return b;
    }

    public static ToggleSwitch Toggle(bool on, Action<bool> changed, string? on_ = null, string? off = null)
    {
        var t = new ToggleSwitch { IsOn = on, OnContent = on_ ?? "", OffContent = off ?? "", MinWidth = 0 };
        t.Toggled += (_, _) => changed(t.IsOn);
        return t;
    }

    /// <summary>A label with an icon, for an error or warning line.</summary>
    public static Grid Notice(string glyph, string text, Brush color)
    {
        // A grid, not a horizontal StackPanel: that measures the text at
        // infinite width, so it wrapped only at a fixed MaxWidth and was cut
        // off in a narrower card (the encryption dialog's Classic warning).
        var g = Columns("auto", "*");
        g.ColumnSpacing = 8;
        var icon = Icon(glyph, 14, color);
        icon.VerticalAlignment = VerticalAlignment.Top;
        icon.Margin = new Thickness(0, 2, 0, 0);
        g.Children.Add(icon.At(0));
        g.Children.Add(Text(text, 13, color: color, wrap: true).At(1));
        return g;
    }

    /// <summary>Put text on the clipboard and say so.</summary>
    public static void Copy(string text, string what, AppModel model)
    {
        var p = new DataPackage();
        p.SetText(text);
        Clipboard.SetContent(p);
        model.ShowToast($"{what} copied");
    }

    public static Button CopyButton(string text, string what, AppModel model)
    {
        var b = new Button { Content = "Copy", Padding = new Thickness(8, 2, 8, 3), FontSize = 12 };
        b.Click += (_, _) => Copy(text, what, model);
        return b.Named($"Copy {what.ToLowerInvariant()}");
    }

    /// <summary>A dialog header: symbol, title, one line (the Mac's DialogHeader).</summary>
    public static Grid DialogHeader(string glyph, string title, string subtitle, Brush? tint = null)
    {
        var g = Columns("auto", "*");
        g.ColumnSpacing = 14;
        g.Margin = new Thickness(0, 0, 0, 12);
        g.Children.Add(Icon(glyph, 28, tint ?? Brand.AccentBrush).At(0));
        g.Children.Add(VStack(2, Text(title, 18, FontWeights.SemiBold, wrap: true), Text(subtitle, 13, color: Brand.Secondary, wrap: true)).At(1));
        return g;
    }

    /// <summary>Format a time of day as the transcript does ("14:05").</summary>
    public static string Clock(double ms) =>
        DateTimeOffset.FromUnixTimeMilliseconds((long)ms).ToLocalTime().ToString("t", System.Globalization.CultureInfo.CurrentCulture);

    public static string DateTime(double ms) =>
        DateTimeOffset.FromUnixTimeMilliseconds((long)ms).ToLocalTime().ToString("g", System.Globalization.CultureInfo.CurrentCulture);

    /// <summary>A RichTextBlock paragraph from Markdown runs (Markdown.Rendered).</summary>
    public static Paragraph Paragraph(IEnumerable<MdRun> runs, double size = 14)
    {
        var p = new Paragraph();
        foreach (var r in runs) p.Inlines.Add(Inline(r, size));
        return p;
    }

    public static Inline Inline(MdRun r, double size = 14, Brush? color = null, Brush? background = null, bool bold = false)
    {
        var run = new Run { Text = r.Text, FontSize = size };
        if (r.Style.HasFlag(MdStyle.Strong) || bold) run.FontWeight = FontWeights.SemiBold;
        if (r.Style.HasFlag(MdStyle.Emphasis)) run.FontStyle = FontStyle.Italic;
        if (r.Style.HasFlag(MdStyle.Strikethrough)) run.TextDecorations = TextDecorations.Strikethrough;
        if (r.Style.HasFlag(MdStyle.Code))
        {
            run.FontFamily = new FontFamily("Cascadia Mono, Consolas");
            run.FontSize = size - 1;
        }
        if (color is not null) run.Foreground = color;
        if (r.Link is { } href && Uri.TryCreate(href, UriKind.Absolute, out var uri))
        {
            var h = new Hyperlink { NavigateUri = uri };
            h.Inlines.Add(run);
            ToolTipService.SetToolTip(h, href);
            return h;
        }
        _ = background;
        return run;
    }

    /// <summary>Markdown as a read-only, selectable RichTextBlock.</summary>
    public static RichTextBlock Markdown(string src, double size = 14, int maxLines = 0)
    {
        var rtb = new RichTextBlock { IsTextSelectionEnabled = true, TextWrapping = TextWrapping.Wrap, FontSize = size };
        rtb.Blocks.Add(Paragraph(global::Neo.Core.Markdown.Rendered(src), size));
        if (maxLines > 0)
        {
            rtb.MaxLines = maxLines;
            rtb.TextTrimming = TextTrimming.CharacterEllipsis;
        }
        return rtb;
    }

    public static ScrollViewer Scroll(UIElement content, bool horizontal = false) => new()
    {
        Content = content,
        VerticalScrollBarVisibility = horizontal ? ScrollBarVisibility.Disabled : ScrollBarVisibility.Auto,
        HorizontalScrollBarVisibility = horizontal ? ScrollBarVisibility.Auto : ScrollBarVisibility.Disabled,
        HorizontalScrollMode = horizontal ? ScrollMode.Enabled : ScrollMode.Disabled,
        VerticalScrollMode = horizontal ? ScrollMode.Disabled : ScrollMode.Enabled,
    };

    /// <summary>Show a flyout at an element (no-op when it has no XamlRoot yet).</summary>
    public static void ShowAt(FlyoutBase f, FrameworkElement at)
    {
        if (at.XamlRoot is null) return;
        // Transient: the flyout does not take focus (a Standard one closes at once when the window is not in front).
        f.ShowAt(at, new FlyoutShowOptions { Placement = FlyoutPlacementMode.Right, ShowMode = FlyoutShowMode.Transient });
    }
}
