// The base of the code-built views (the Windows View.cs): a root widget, the
// model, and a coalesced refresh. AppModel raises one PropertyChanged per
// property that changed, often several per engine event; a view marks itself
// dirty and refreshes once on the next main-loop turn (posted through the
// GLib SynchronizationContext Program installs).

using System.ComponentModel;
using Neo.Core;

namespace Neo.Linux.App;

public abstract class View : IDisposable
{
    protected AppModel Model { get; }
    private readonly SynchronizationContext? _context = SynchronizationContext.Current;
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

    public abstract Gtk.Widget Root { get; }

    protected bool Disposed => _disposed;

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
        void Run(object? _)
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
        }
        if (_context is { } c) c.Post(Run, null);
        else Run(null);
    }

    /// <summary>Bring the view in line with the model; changed names what moved (empty: everything).</summary>
    protected abstract void Refresh(IReadOnlySet<string> changed);

    public virtual void Dispose()
    {
        _disposed = true;
        Model.PropertyChanged -= OnModelChanged;
        Model.Settings.PropertyChanged -= OnSettingsChanged;
    }
}

/// <summary>The ring a user shows: yours from your own gate, others' from the engine's talking edges.</summary>
public static class Talking
{
    public static VoiceContext? Of(AppModel model, User user) =>
        user.Session == model.State.Session ? (model.SelfTalking ? VoiceContext.Normal : null) : model.Talking.Context(user.Session);
}

/// <summary>Small status glyphs after a name, in a fixed order (Theme.swift UserGlyphs).</summary>
public static class UserGlyphs
{
    public static Gtk.Box For(User user)
    {
        var p = Ui.HBox(4);
        void G(string icon, string tone, string help) => p.Append(Ui.Icon(icon, 12, tone).Tip(help));
        if (user.Bridged) G(Icon.Unlock, "neo-warn", Classic.Tooltip);
        if (user.PrioritySpeaker) G(Icon.Star, "dim-label", "Priority speaker");
        if (user.Recording) G(Icon.Record, "neo-danger", "Recording");
        if (user.ScreenShare is not null) G(Icon.Screen, "neo-accent", "Sharing their screen");
        if (user.Mute || user.Suppress) G(Icon.MicOff, "neo-danger", user.Suppress ? "Suppressed" : "Muted by an admin");
        if (user.Deaf) G(Icon.SpeakerOff, "neo-danger", "Deafened by an admin");
        if (user.SelfDeaf) G(Icon.Headphones, "dim-label", "Deafened");
        else if (user.SelfMute) G(Icon.MicOff, "dim-label", "Muted");
        return p;
    }

    /// <summary>After a name: you muted them, or turned them up or down, here (LocalVolumeGlyph).</summary>
    public static Gtk.Widget? LocalVolume(AppModel model, uint session)
    {
        if (session == model.State.Session || model.LocalAdjusted(session) is not { } a) return null;
        if (a.Muted) return Ui.Icon(Icon.SpeakerOff, 12, "dim-label").Tip("Muted for you");
        return Ui.Icon(a.Volume < 1 ? Icon.Volume1 : Icon.Volume3, 12, "dim-label").Tip($"Local volume {Math.Round(a.Volume * 100)}%");
    }
}

/// <summary>Comment helpers (CommentEditor.swift CommentText.has).</summary>
public static class Comments
{
    public static bool Has(User u) => ProfileActions.CommentHash(u) is not null || !string.IsNullOrEmpty(u.Comment);
}

/// <summary>A user's comment text, asking the blob store for it when only its hash is known.</summary>
public static class CommentSource
{
    public static string? Text(User u, BlobStore blobs)
    {
        if (ProfileActions.CommentHash(u) is { } h && blobs.Phase(h) is null) blobs.Request(h);
        return ProfileActions.CommentText(u, blobs);
    }

    public static bool Failed(User u, BlobStore blobs) =>
        ProfileActions.CommentHash(u) is { } h && blobs.Phase(h) is BlobPhase.Failed;
}
