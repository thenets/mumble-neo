// A small line chart drawn with Cairo (the Windows LineChart.cs, the Mac's
// Swift Charts in the user info dialog): a few series of (x, y) points as
// polylines, an optional filled area, a zero-based y axis with a few grid
// lines, x labels in seconds and a legend. The arithmetic is ChartScale;
// redrawn when the data or the size changes, in the theme's colours.

namespace Neo.Linux.App;

public sealed class LineChart
{
    /// <summary>One line: its name (legend), colour (0xRRGGBB), points (null y: a gap) and whether the area under it is filled.</summary>
    public sealed record Series(string Name, uint Color, IReadOnlyList<(double X, double? Y)> Points, bool Fill = false);

    private const double Left = 34, Bottom = 14, TopPad = 4, RightPad = 4;

    private readonly Gtk.DrawingArea _area = Gtk.DrawingArea.New();
    private readonly Gtk.Box _legend = Ui.HBox(12);
    private readonly Gtk.Label _empty = Ui.Caption("");
    private IReadOnlyList<Series> _series = [];

    public Gtk.Box Root { get; }

    public LineChart(string title, string unit, int height = 90)
    {
        _area.ContentHeight = height;
        _area.Hexpand = true;
        _area.SetDrawFunc(Draw);
        var head = Ui.HBox(8, Ui.Text($"{title} ({unit})", "caption-heading dim-label").Expand(), _legend);
        var plot = Gtk.Overlay.New();
        plot.Child = _area;
        _empty.Halign = Gtk.Align.Center;
        _empty.Valign = Gtk.Align.Center;
        _empty.CanTarget = false;
        plot.AddOverlay(_empty);
        Root = Ui.VBox(4, head, plot);
        Root.TooltipText = $"{title} over the last two minutes";
        // The theme can change while it is shown: the colours follow.
        _area.OnMap += (_, _) => _area.QueueDraw();
    }

    /// <summary>The data; empty shows when no series has a point.</summary>
    public void Set(IReadOnlyList<Series> series, string empty = "", bool legend = true)
    {
        _series = series;
        var any = series.Any(s => s.Points.Any(p => p.Y is not null));
        _empty.SetText(any ? "" : empty);
        _empty.Visible = !any && empty.Length > 0;
        Ui.Clear(_legend);
        if (legend)
        {
            foreach (var s in series) _legend.Append(Ui.HBox(4, Dot(s.Color), Ui.Caption(s.Name)));
        }
        _area.QueueDraw();
    }

    private static Gtk.DrawingArea Dot(uint color)
    {
        var d = Gtk.DrawingArea.New();
        d.ContentWidth = 8;
        d.ContentHeight = 8;
        d.Valign = Gtk.Align.Center;
        d.SetDrawFunc((_, cr, w, h) =>
        {
            Brand.Source(cr, color);
            cr.Arc(w / 2.0, h / 2.0, Math.Min(w, h) / 2.0, 0, 2 * Math.PI);
            cr.Fill();
        });
        return d;
    }

    private void Draw(Gtk.DrawingArea area, Cairo.Context cr, int w, int h)
    {
        if (w <= 0 || h <= 0) return;
        var axes = ChartScale.For(_series.SelectMany(s => s.Points));
        var plotW = w - Left - RightPad;
        var plotH = h - TopPad - Bottom;
        double X(double x) => axes.X(x, Left, plotW);
        double Y(double y) => axes.Y(y, TopPad, plotH);

        var layout = PangoCairo.Functions.CreateLayout(cr);
        layout.SetFontDescription(Pango.FontDescription.FromString("Sans 7.5"));
        void Label(string text, double x, double y)
        {
            layout.SetText(text, -1);
            Brand.Foreground(cr, 0.55);
            cr.MoveTo(x, y);
            PangoCairo.Functions.ShowLayout(cr, layout);
        }

        // Grid and y labels.
        cr.LineWidth = 1;
        foreach (var v in axes.YTicks())
        {
            var y = Math.Round(Y(v)) + 0.5;
            Brand.Foreground(cr, 0.12);
            cr.MoveTo(Left, y);
            cr.LineTo(w - RightPad, y);
            cr.Stroke();
            Label(ChartScale.Format(v), 0, Y(v) - 7);
        }
        // x labels: about four, in seconds.
        foreach (var x in axes.XTicks()) Label($"{x:0} s", X(x) - 8, h - Bottom + 1);

        cr.LineJoin = Cairo.LineJoin.Round;
        foreach (var s in _series)
        {
            foreach (var run in ChartScale.Runs(s.Points))
            {
                if (s.Fill)
                {
                    cr.MoveTo(X(run[0].X), Y(0));
                    foreach (var (x, y) in run) cr.LineTo(X(x), Y(y));
                    cr.LineTo(X(run[^1].X), Y(0));
                    cr.ClosePath();
                    Brand.Source(cr, s.Color, 0.25);
                    cr.Fill();
                }
                cr.MoveTo(X(run[0].X), Y(run[0].Y));
                foreach (var (x, y) in run.Skip(1)) cr.LineTo(X(x), Y(y));
                Brand.Source(cr, s.Color);
                cr.LineWidth = 1.6;
                cr.Stroke();
            }
        }
    }
}
