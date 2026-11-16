// The base of the code-built views: a root element, the model, and a
// coalesced refresh. AppModel raises one PropertyChanged per property that
// changed, often several per engine event; a view marks itself dirty and
// refreshes once on the next dispatcher turn.

using System.ComponentModel;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Neo.Core;

namespace Neo.App;

public abstract class View : IDisposable
{
    protected AppModel Model { get; }
    private readonly DispatcherQueue _queue = DispatcherQueue.GetForCurrentThread();
    private readonly HashSet<string> _dirty = [];
    private bool _queued;
    private bool _disposed;

    /// <summary>The model properties this view draws from (null: all of them).</summary>
    protected virtual IReadOnlySet<string>? Watches => null;

    protected View(AppModel model)
    {
        Model = model;
        Model.PropertyChanged += OnModelChanged;
        Model.Settings.PropertyChanged += OnSettingsChanged;
    }

    public abstract FrameworkElement Root { get; }

    private void OnSettingsChanged(object? sender, PropertyChangedEventArgs e) => Mark("Settings");

    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        var name = e.PropertyName ?? "";
        if (Watches is { } w && !w.Contains(name)) return;
        Mark(name);
    }

    /// <summary>Ask for a refresh on the next turn.</summary>
    protected void Mark(string what)
    {
        if (_disposed) return;
        _dirty.Add(what);
        if (_queued) return;
        _queued = true;
        _queue.TryEnqueue(DispatcherQueuePriority.Normal, () =>
        {
            _queued = false;
            if (_disposed) return;
            var changed = _dirty.ToHashSet();
            _dirty.Clear();
            try
            {
                Refresh(changed);
            }
            catch (Exception e)
            {
                // A view that cannot draw this state stays as it was; the app goes on.
                Log.Error($"{GetType().Name}.Refresh", e);
            }
        });
    }

    /// <summary>Bring the view in line with the model; changed names what moved.</summary>
    protected abstract void Refresh(IReadOnlySet<string> changed);

    public virtual void Dispose()
    {
        _disposed = true;
        Model.PropertyChanged -= OnModelChanged;
        Model.Settings.PropertyChanged -= OnSettingsChanged;
    }
}

/// <summary>
/// A round avatar: initials on the user's colour (their picture once the
/// image codec is in), and the speaking ring when talking (Theme.swift Avatar).
/// </summary>
public sealed class AvatarView : Grid
{
    private readonly Ellipse _ring;
    private readonly Ellipse _fill;
    private readonly TextBlock _initials;

    public AvatarView(double size = 22)
    {
        var outer = size + 5;
        Width = outer;
        Height = outer;
        _fill = new Ellipse { Width = size, Height = size, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        _initials = new TextBlock
        {
            FontSize = Math.Max(7, size * 0.42),
            FontWeight = FontWeights.SemiBold,
            Foreground = Brand.White,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
        };
        _ring = new Ellipse { Width = outer, Height = outer, StrokeThickness = 2, Opacity = 0 };
        Children.Add(_fill);
        Children.Add(_initials);
        Children.Add(_ring);
    }

    public AvatarView Set(User user, VoiceContext? talking)
    {
        var c = Brand.Identicon(user);
        _fill.Fill = new LinearGradientBrush
        {
            StartPoint = new Windows.Foundation.Point(0, 0),
            EndPoint = new Windows.Foundation.Point(0, 1),
            GradientStops =
            {
                new GradientStop { Color = Lighten(c, 0.12), Offset = 0 },
                new GradientStop { Color = c, Offset = 1 },
            },
        };
        _initials.Text = Brand.Initials(user.Name);
        _ring.Stroke = talking switch
        {
            VoiceContext.Whisper => Brand.AccentBrush,
            VoiceContext.Shout => Brand.WarnBrush,
            _ => Brand.SpeakingBrush,
        };
        _ring.Opacity = talking is null ? 0 : 1;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(this, talking is null ? user.Name : $"{user.Name}, talking");
        return this;
    }

    private static Windows.UI.Color Lighten(Windows.UI.Color c, double k) => Windows.UI.Color.FromArgb(
        c.A, (byte)(c.R + (255 - c.R) * k), (byte)(c.G + (255 - c.G) * k), (byte)(c.B + (255 - c.B) * k));

    public static AvatarView For(User user, VoiceContext? talking, double size = 22) => new AvatarView(size).Set(user, talking);
}

/// <summary>Small status glyphs after a name, in a fixed order (Theme.swift UserGlyphs).</summary>
public static class UserGlyphs
{
    public static StackPanel For(User user)
    {
        var p = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
        void G(string glyph, Brush color, string help) => p.Children.Add(Ui.Icon(glyph, 11, color).Tip(help));
        if (user.Bridged) G(Glyph.Unlock, Brand.WarnBrush, Classic.Tooltip);
        if (user.PrioritySpeaker) G(Glyph.Star, Brand.Secondary, "Priority speaker");
        if (user.Recording) G(Glyph.Record, Brand.DangerBrush, "Recording");
        if (user.ScreenShare is not null) G(Glyph.Screen, Brand.AccentBrush, "Sharing their screen");
        if (user.Mute || user.Suppress) G(Glyph.MicOff, Brand.DangerBrush, user.Suppress ? "Suppressed" : "Muted by an admin");
        if (user.Deaf) G(Glyph.SpeakerOff, Brand.DangerBrush, "Deafened by an admin");
        if (user.SelfDeaf) G(Glyph.Headphones, Brand.Secondary, "Deafened");
        else if (user.SelfMute) G(Glyph.MicOff, Brand.Secondary, "Muted");
        return p;
    }

    /// <summary>After a name: you muted them, or turned them up or down, here (LocalVolumeGlyph).</summary>
    public static UIElement? LocalVolume(AppModel model, uint session)
    {
        if (session == model.State.Session || model.LocalAdjusted(session) is not { } a) return null;
        if (a.Muted) return Ui.Icon(Glyph.SpeakerOff, 11, Brand.Secondary).Tip("Muted for you");
        return Ui.Icon(a.Volume < 1 ? Glyph.Volume1 : Glyph.Volume3, 11, Brand.Secondary).Tip($"Local volume {Math.Round(a.Volume * 100)}%");
    }

    /// <summary>An unread count: a pill, amber when a line mentions you (ChatHeader.swift UnreadBadge).</summary>
    public static Border Unread(int count, bool mentioned = false) => new Border
    {
        Child = new TextBlock
        {
            Text = count > 99 ? "99+" : $"{count}",
            FontSize = 11,
            FontWeight = FontWeights.Bold,
            Foreground = Brand.White,
            HorizontalAlignment = HorizontalAlignment.Center,
        },
        Background = mentioned ? Brand.WarnBrush : Brand.AccentBrush,
        CornerRadius = new CornerRadius(8),
        Padding = new Thickness(5, 0, 5, 1),
        MinWidth = 16,
        MinHeight = 16,
        VerticalAlignment = VerticalAlignment.Center,
    }.Named($"{count} unread");
}
