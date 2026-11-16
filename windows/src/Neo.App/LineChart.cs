// A small line chart on a Canvas (the Mac's Swift Charts in the user info
// dialog): a few series of (x, y) points as polylines, an optional filled
// area, a zero-based y axis with a few grid lines, x labels in seconds and a
// legend. Redrawn when the data or the size changes.

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Windows.Foundation;
using Windows.UI;

namespace Neo.App;

public sealed class LineChart
{
    public sealed record Series(string Name, Color Color, IReadOnlyList<(double X, double? Y)> Points, bool Fill = false);

    private readonly Canvas _canvas = new() { Height = 90 };
    private readonly StackPanel _legend = new() { Orientation = Orientation.Horizontal, Spacing = 12 };
    private readonly TextBlock _empty = Ui.Caption("");
    private IReadOnlyList<Series> _series = [];

    public StackPanel Root { get; }

    public LineChart(string title, string unit, double height = 90)
    {
        _canvas.Height = height;
        var head = Ui.Columns("*", "auto");
        head.Children.Add(Ui.Text($"{title} ({unit})", 12, Microsoft.UI.Text.FontWeights.SemiBold, Brand.Secondary).At(0));
        head.Children.Add(_legend.At(1));
        var plot = new Grid();
        plot.Children.Add(_canvas);
        _empty.HorizontalAlignment = HorizontalAlignment.Center;
        _empty.VerticalAlignment = VerticalAlignment.Center;
        plot.Children.Add(_empty);
        Root = Ui.VStack(4, head, plot);
        _canvas.SizeChanged += (_, _) => Draw();
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(Root, $"{title} over the last two minutes");
    }

    /// <summary>The data; empty shows when no series has a point.</summary>
    public void Set(IReadOnlyList<Series> series, string empty = "", bool legend = true)
    {
        _series = series;
        _empty.Text = series.Any(s => s.Points.Any(p => p.Y is not null)) ? "" : empty;
        _legend.Children.Clear();
        if (legend)
        {
            foreach (var s in series)
            {
                _legend.Children.Add(Ui.HStack(4,
                    new Ellipse { Width = 8, Height = 8, Fill = new SolidColorBrush(s.Color) },
                    Ui.Caption(s.Name)));
            }
        }
        Draw();
    }

    /// <summary>A step for the y grid: 1, 2 or 5 times a power of ten.</summary>
    public static double NiceStep(double max, int lines = 3)
    {
        if (max <= 0) return 1;
        var raw = max / lines;
        var p = Math.Pow(10, Math.Floor(Math.Log10(raw)));
        foreach (var m in new[] { 1.0, 2.0, 5.0, 10.0 })
        {
            if (raw <= m * p) return m * p;
        }
        return 10 * p;
    }

    private void Draw()
    {
        _canvas.Children.Clear();
        var w = _canvas.ActualWidth;
        var h = _canvas.ActualHeight;
        if (w <= 0 || h <= 0) return;
        const double left = 34, bottom = 14, top = 4;
        var points = _series.SelectMany(s => s.Points).ToList();
        var xs = points.Select(p => p.X).DefaultIfEmpty(0).ToList();
        var minX = xs.Min();
        var maxX = Math.Max(minX + 1, xs.Max());
        var maxY = points.Where(p => p.Y is not null).Select(p => p.Y!.Value).DefaultIfEmpty(0).Max();
        var step = NiceStep(maxY);
        var top_ = Math.Max(step, Math.Ceiling(maxY / step) * step);
        double X(double x) => left + (x - minX) / (maxX - minX) * (w - left - 4);
        double Y(double y) => top + (1 - y / top_) * (h - top - bottom);

        // Grid and y labels.
        var grid = Brand.Divider;
        for (var v = 0.0; v <= top_ + 1e-9; v += step)
        {
            _canvas.Children.Add(new Line { X1 = left, X2 = w - 4, Y1 = Y(v), Y2 = Y(v), Stroke = grid, StrokeThickness = 1 });
            var label = Ui.Caption(Format(v));
            label.FontSize = 10;
            Canvas.SetLeft(label, 0);
            Canvas.SetTop(label, Y(v) - 7);
            _canvas.Children.Add(label);
        }
        // x labels: about four, in seconds.
        var xstep = NiceStep(maxX - minX, 4);
        for (var x = Math.Ceiling(minX / xstep) * xstep; x <= maxX + 1e-9; x += xstep)
        {
            var label = Ui.Caption($"{x:0} s");
            label.FontSize = 10;
            Canvas.SetLeft(label, X(x) - 8);
            Canvas.SetTop(label, h - bottom + 1);
            _canvas.Children.Add(label);
        }

        foreach (var s in _series)
        {
            // Split at gaps (null y).
            var run = new PointCollection();
            void Flush()
            {
                if (run.Count >= 2)
                {
                    if (s.Fill)
                    {
                        var area = new PointCollection { new Point(run[0].X, Y(0)) };
                        foreach (var p in run) area.Add(p);
                        area.Add(new Point(run[^1].X, Y(0)));
                        _canvas.Children.Add(new Polygon { Points = area, Fill = new SolidColorBrush(Brand.WithAlpha(s.Color, 0.25)) });
                    }
                    _canvas.Children.Add(new Polyline { Points = run, Stroke = new SolidColorBrush(s.Color), StrokeThickness = 1.6, StrokeLineJoin = PenLineJoin.Round });
                }
                run = [];
            }
            foreach (var (x, y) in s.Points)
            {
                if (y is { } v) run.Add(new Point(X(x), Y(v)));
                else Flush();
            }
            Flush();
        }
    }

    private static string Format(double v) => v >= 1000 ? $"{v / 1000:0.#}k" : v % 1 == 0 ? $"{v:0}" : $"{v:0.#}";
}
