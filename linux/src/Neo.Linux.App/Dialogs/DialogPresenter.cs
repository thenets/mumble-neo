// The dialogs, as AdwDialogs for the open DialogRoute (the Windows
// DialogPresenter.cs, the Mac's sheets in Dialogs.swift DialogHost), and the
// TOFU question of an untrusted certificate (JoinView.swift TofuSheet). One
// at a time: opening another route closes the current one first. Closing a
// dialog by its buttons, Esc or the close button closes the route.

using Neo.Core;

namespace Neo.Linux.App;

/// <summary>A dialog's frame: an AdwDialog with a header bar, the body (scrolling) and a row of buttons at the bottom.</summary>
public sealed class DialogFrame
{
    private readonly Gtk.Box _buttons = Ui.HBox(8);
    private readonly Adw.HeaderBar _header = Adw.HeaderBar.New();

    public Adw.Dialog Dialog { get; } = Adw.Dialog.New();

    public DialogFrame(DialogBody body)
    {
        Dialog.Title = body.Title;
        Dialog.ContentWidth = body.Width;
        Dialog.FollowsContentSize = false;
        if (body.Height > 0) Dialog.ContentHeight = body.Height;
        var view = Adw.ToolbarView.New();
        _header.ShowTitle = body.Title.Length > 0;
        view.AddTopBar(_header);
        var content = body.Root;
        content.Margins(6, 24, 18, 24);
        var scroll = Gtk.ScrolledWindow.New();
        scroll.Child = content;
        scroll.HscrollbarPolicy = Gtk.PolicyType.Never;
        scroll.PropagateNaturalHeight = true;
        scroll.MaxContentHeight = 640;
        view.Content = scroll;
        _buttons.Halign = Gtk.Align.End;
        _buttons.Margins(0, 18, 18, 18);
        view.AddBottomBar(_buttons);
        Dialog.Child = view;
    }

    /// <summary>
    /// A button at the bottom. click runs first; the dialog closes unless it
    /// returns false. css: "suggested-action", "destructive-action" or null.
    /// </summary>
    public Gtk.Button AddButton(string label, Func<bool>? click = null, string? css = null)
    {
        var b = Gtk.Button.NewWithLabel(label);
        b.AddCssClass("pill");
        if (css is not null) b.AddCssClass(css);
        b.OnClicked += (_, _) =>
        {
            if (click?.Invoke() == false) return;
            Dialog.Close();
        };
        _buttons.Append(b);
        // Focus starts on a button: a selectable label would take it and show all its text selected.
        if (css == "suggested-action")
        {
            Dialog.DefaultWidget = b;
            Dialog.FocusWidget = b;
        }
        else if (Dialog.FocusWidget is null)
        {
            Dialog.FocusWidget = b;
        }
        return b;
    }

    /// <summary>A widget at the start of the button row (a hint, a secondary action).</summary>
    public void AddStart(Gtk.Widget w)
    {
        _buttons.Halign = Gtk.Align.Fill;
        w.Hexpand = true;
        w.Halign = Gtk.Align.Start;
        _buttons.Prepend(w);
    }

    public void HideButtons() => _buttons.Visible = false;

    public void Close() => Dialog.Close();
}

/// <summary>A dialog's content and buttons.</summary>
public abstract class DialogBody : IDisposable
{
    protected DialogBody(AppModel model) => Model = model;

    protected AppModel Model { get; }

    public abstract Gtk.Widget Root { get; }

    /// <summary>The header bar's title ("" for none: the body has its own DialogHeader).</summary>
    public virtual string Title => "";

    /// <summary>The content's width.</summary>
    public virtual int Width => 480;

    /// <summary>A fixed height (0: as tall as the content, up to the cap).</summary>
    public virtual int Height => 0;

    /// <summary>The frame this body sits in, once shown.</summary>
    public DialogFrame? Frame { get; set; }

    /// <summary>Set the buttons (default: one Done).</summary>
    public virtual void Configure(DialogFrame f) => f.AddButton("Done", css: "suggested-action");

    public virtual void Dispose() { }
}

/// <summary>A body that redraws itself on model changes (coalesced, as View).</summary>
public abstract class LiveDialogBody : DialogBody
{
    private readonly LiveView _view;

    protected LiveDialogBody(AppModel model) : base(model) => _view = new LiveView(model, this);

    /// <summary>The model properties the body draws from.</summary>
    protected virtual IReadOnlySet<string>? Watches => null;

    /// <summary>Redraw.</summary>
    protected abstract void Refresh();

    protected void Mark() => _view.MarkDirty();

    public override void Dispose() => _view.Dispose();

    private sealed class LiveView(AppModel model, LiveDialogBody body) : View(model)
    {
        protected override IReadOnlySet<string>? Watches => body.Watches;
        public override Gtk.Widget Root => body.Root;
        protected override void Refresh(IReadOnlySet<string> changed) => body.Refresh();
        public void MarkDirty() => Mark("body");
    }
}

public sealed class DialogPresenter : IDisposable
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly Func<Gtk.Widget?> _parent;
    private DialogFrame? _open;
    private object? _openFor;
    private DialogBody? _body;
    private bool _closingForSwitch;
    private bool _disposed;

    /// <summary>The dialog on screen (test mode).</summary>
    public DialogBody? OpenBody => _body;

    public DialogPresenter(AppServices app, Func<Gtk.Widget?> parent)
    {
        _app = app;
        _model = app.Model;
        _parent = parent;
        _model.PropertyChanged += OnChanged;
        Sync();
    }

    private void OnChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppModel.Dialog) or nameof(AppModel.Untrusted)) Sync();
    }

    /// <summary>What should be up: the TOFU question first, then the route.</summary>
    private object? Wanted => (object?)_model.Untrusted ?? _model.Dialog;

    private void Sync()
    {
        if (_disposed) return;
        var want = Wanted;
        if (Equals(want, _openFor) && _open is not null) return;
        if (_open is not null)
        {
            // Close the current one; its closed signal shows what is wanted then.
            _closingForSwitch = true;
            _open.Dialog.ForceClose();
            return;
        }
        if (want is null || _parent() is not { } parent) return;
        Show(want, parent);
    }

    private void Show(object want, Gtk.Widget parent)
    {
        DialogBody? body;
        try
        {
            body = want switch
            {
                UntrustedCert u => new TofuBody(_model, u),
                DialogRoute r => Body(r),
                _ => null,
            };
        }
        catch (Exception e)
        {
            Log.Error($"dialog {want}", e);
            body = null;
        }
        if (body is null) return;
        var frame = new DialogFrame(body);
        body.Frame = frame;
        body.Configure(frame);
        _open = frame;
        _openFor = want;
        _body = body;
        frame.Dialog.OnClosed += (_, _) =>
        {
            var wasFor = _openFor;
            _open = null;
            _openFor = null;
            _body?.Dispose();
            _body = null;
            var forSwitch = _closingForSwitch;
            _closingForSwitch = false;
            if (!forSwitch)
            {
                // Closed by the user: the route (or the TOFU question) ends.
                if (wasFor is UntrustedCert && _model.Untrusted is not null) _model.DeclineCertificate();
                else if (wasFor is DialogRoute r && _model.Dialog == r) _model.CloseDialog();
            }
            // On the next turn: the closing dialog is still being taken down.
            // Released then (GirLifetime): nothing uses a closed dialog again.
            var dropped = frame.Dialog;
            SynchronizationContext.Current?.Post(_ =>
            {
                GirLifetime.Release(dropped);
                Sync();
            }, null);
        };
        frame.Dialog.Present(parent);
    }

    private DialogBody Body(DialogRoute r) => r switch
    {
        DialogRoute.ServerInfo => new ServerInfoBody(_model),
        DialogRoute.Encryption => new EncryptionBody(_model),
        DialogRoute.ClassicWarning => new ClassicWarningBody(_model),
        DialogRoute.LocalVolume l => new LocalVolumeBody(_model, l.Session),
        DialogRoute.Identity => new IdentityBody(_model),
        DialogRoute.UserInfo u => new UserInfoBody(_model, u.Session),
        DialogRoute.Comment c => c.Session is null || c.Session == _model.State.Session
            ? new OwnCommentBody(_model, _app.Blobs)
            : new OtherCommentBody(_model, c.Session.Value, _app.Blobs),
        DialogRoute.Avatar => new AvatarBody(_model, _app.Blobs),
        DialogRoute.VoiceTargets => new VoiceTargetsBody(_model),
        _ => new StubBody(_model, r),
    };

    public void Dispose()
    {
        _disposed = true;
        _model.PropertyChanged -= OnChanged;
        if (_open is not null)
        {
            _closingForSwitch = true;
            _open.Dialog.ForceClose();
        }
    }
}

/// <summary>Trust on first use: the server's certificate is self-signed; show its fingerprint and ask (trust.rs's policy).</summary>
public sealed class TofuBody : DialogBody
{
    private readonly UntrustedCert _cert;
    private readonly Gtk.Box _root = Ui.VBox(14);

    public TofuBody(AppModel model, UntrustedCert cert) : base(model)
    {
        _cert = cert;
        var changed = cert.ChangedFrom is not null;
        _root.Append(Ui.DialogHeader(changed ? Icon.Error : Icon.Shield,
            changed ? "The Certificate Changed" : "Unverified Certificate", cert.Address, changed ? "neo-danger" : "neo-warn"));
        if (cert.ChangedFrom is { } old)
        {
            _root.Append(Ui.Text(
                $"{cert.Address} presented a different certificate from the one you trusted. Someone may be intercepting the connection, or the server's certificate was replaced. If the administrator confirms the new one, forget the old one, then join again to check the new one.",
                wrap: true));
            _root.Append(Fingerprint("Trusted", old));
        }
        else
        {
            _root.Append(Ui.Text(
                $"{cert.Address} uses a certificate that no certificate authority vouches for. That is normal for a mumble-neo server with its own self-signed certificate.",
                wrap: true));
        }
        _root.Append(Fingerprint(changed ? "Presented now" : "SHA-256 fingerprint", cert.Fingerprint));
        if (!changed)
        {
            _root.Append(Ui.Text(
                "If it matches the one the server's administrator gave you, trust it. The app remembers it for this server and refuses to connect if it ever changes.",
                "dim-label", wrap: true));
        }
    }

    public override Gtk.Widget Root => _root;

    public override int Width => 500;

    private static Gtk.Box Fingerprint(string label, string fp)
    {
        var box = Ui.Text(fp.Contains(':') ? fp : InfoFormat.Grouped(fp), "neo-mono-box", wrap: true, select: true);
        return Ui.VBox(4, Ui.Text(label, "heading dim-label"), box);
    }

    public override void Configure(DialogFrame f)
    {
        f.AddButton("Cancel");
        if (_cert.ChangedFrom is null)
        {
            f.AddButton("Trust and Connect", () =>
            {
                Model.TrustCertificate();
                return true;
            }, "suggested-action");
        }
        else
        {
            // No one-click trust for a changed certificate (trust.rs).
            f.AddButton("Forget the Old Certificate", () =>
            {
                Model.ForgetCertificate();
                return true;
            }, "destructive-action");
        }
    }
}

/// <summary>Local volume as a dialog (from a menu outside the lists).</summary>
public sealed class LocalVolumeBody : DialogBody
{
    private readonly Gtk.Box _root = Ui.VBox(8);
    private readonly LocalVolumeControls _controls;

    public LocalVolumeBody(AppModel model, uint session) : base(model)
    {
        var u = model.State.Users.Get(session);
        _root.Append(Ui.DialogHeader(Icon.Speaker, u?.Name ?? "Local volume", "Only on this computer: nobody else hears the change."));
        _controls = new LocalVolumeControls(model, session, compact: false);
        _root.Append(_controls.Root);
    }

    public override Gtk.Widget Root => _root;

    public override int Width => 420;

    public override void Dispose() => _controls.Dispose();
}

/// <summary>A dialog this build does not draw yet.</summary>
public sealed class StubBody : DialogBody
{
    private readonly Gtk.Widget _root;

    public StubBody(AppModel model, DialogRoute route) : base(model) =>
        _root = Ui.DialogHeader(Icon.Hammer, route.Title, "Coming in a later update of the Linux app. The web client has it today.");

    public override Gtk.Widget Root => _root;
}
