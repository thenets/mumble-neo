// The arithmetic of LineChart (the Windows LineChart.cs's Draw, without the
// drawing): the x range, a zero-based y axis rounded up to a nice step, the
// grid and label positions, and a series split into runs at its gaps. Pure:
// tested on any OS.

namespace Neo.Linux.App;

public static class ChartScale
{
    /// <summary>The axes of a plot: x from MinX to MaxX, y from 0 to Top in Step increments.</summary>
    public sealed record Axes(double MinX, double MaxX, double Step, double Top)
    {
        /// <summary>The y values of the grid lines (0, Step, … Top).</summary>
        public IEnumerable<double> YTicks()
        {
            for (var v = 0.0; v <= Top + 1e-9; v += Step) yield return v;
        }

        /// <summary>About four x labels at a nice step, inside the range.</summary>
        public IEnumerable<double> XTicks()
        {
            var step = NiceStep(MaxX - MinX, 4);
            for (var x = Math.Ceiling(MinX / step) * step; x <= MaxX + 1e-9; x += step) yield return x;
        }

        /// <summary>x in a plot area from left, width wide.</summary>
        public double X(double x, double left, double width) => left + (x - MinX) / (MaxX - MinX) * width;

        /// <summary>y in a plot area from top, height high (0 at the bottom).</summary>
        public double Y(double y, double top, double height) => top + (1 - y / Top) * height;
    }

    /// <summary>The axes for these points (a range of at least one on x; y from zero).</summary>
    public static Axes For(IEnumerable<(double X, double? Y)> points)
    {
        var list = points.ToList();
        var xs = list.Select(p => p.X).DefaultIfEmpty(0).ToList();
        var minX = xs.Min();
        var maxX = Math.Max(minX + 1, xs.Max());
        var maxY = list.Where(p => p.Y is not null).Select(p => p.Y!.Value).DefaultIfEmpty(0).Max();
        var step = NiceStep(maxY);
        var top = Math.Max(step, Math.Ceiling(maxY / step) * step);
        return new Axes(minX, maxX, step, top);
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

    /// <summary>A y label: "1.5k" from a thousand, else at most one decimal.</summary>
    public static string Format(double v) =>
        v >= 1000 ? (v / 1000).ToString("0.#", System.Globalization.CultureInfo.InvariantCulture) + "k"
        : v % 1 == 0 ? v.ToString("0", System.Globalization.CultureInfo.InvariantCulture)
        : v.ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>The points split at gaps (null y); runs of fewer than two points are dropped (nothing to draw).</summary>
    public static List<List<(double X, double Y)>> Runs(IEnumerable<(double X, double? Y)> points)
    {
        var runs = new List<List<(double, double)>>();
        var run = new List<(double, double)>();
        void Flush()
        {
            if (run.Count >= 2) runs.Add(run);
            run = [];
        }
        foreach (var (x, y) in points)
        {
            if (y is { } v) run.Add((x, v));
            else Flush();
        }
        Flush();
        return runs;
    }
}
