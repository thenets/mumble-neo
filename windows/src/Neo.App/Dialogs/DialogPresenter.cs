// The dialogs, as ContentDialogs for the open DialogRoute (the Mac's sheets,
// macos/Sources/NeoUI/Dialogs.swift DialogHost), and the TOFU question of an
// untrusted certificate (JoinView.swift TofuSheet). WinUI shows one
// ContentDialog at a time: opening another route closes the current one
// first. Closing a dialog by its buttons or Esc closes the route.

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

/// <summary>A dialog's content and buttons.</summary>
public abstract class DialogBody : IDisposable
{
    protected DialogBody(AppModel model) => Model = model;

    protected AppModel Model { get; }

    public abstract FrameworkElement Root { get; }

    /// <summary>The content's width (ContentDialog's default caps at 548).</summary>
    public virtual double Width => 480;

    /// <summary>The dialog this body sits in, once shown.</summary>
    public ContentDialog? Dialog { get; set; }

    /// <summary>Set the buttons (default: one Done).</summary>
    public virtual void Configure(ContentDialog d)
    {
        d.CloseButtonText = "Done";
        d.DefaultButton = ContentDialogButton.Close;
    }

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
        public override FrameworkElement Root => body.Root;
        protected override void Refresh(IReadOnlySet<string> changed) => body.Refresh();
        public void MarkDirty() => Mark("body");
    }
}

public sealed class DialogPresenter : IDisposable
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly Func<XamlRoot?> _root;
    private ContentDialog? _open;
    private object? _openFor;
    private DialogBody? _body;
    private bool _closingForSwitch;
    private bool _disposed;

    public DialogPresenter(AppServices app, Func<XamlRoot?> root)
    {
        _app = app;
        _model = app.Model;
        _root = root;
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
            // Close the current one; Closed shows what is wanted then.
            _closingForSwitch = true;
            _open.Hide();
            return;
        }
        if (want is null || _root() is not { } xamlRoot) return;
        Show(want, xamlRoot);
    }

    private void Show(object want, XamlRoot xamlRoot)
    {
        var body = want switch
        {
            UntrustedCert u => new TofuBody(_model, u),
            DialogRoute r => Body(r),
            _ => null,
        };
        if (body is null) return;
        var d = new ContentDialog
        {
            XamlRoot = xamlRoot,
            Content = new ScrollViewer
            {
                Content = body.Root,
                VerticalScrollBarVisibility = Microsoft.UI.Xaml.Controls.ScrollBarVisibility.Auto,
                Padding = new Thickness(0, 0, 12, 0),
            },
            Style = (Style)Application.Current.Resources["DefaultContentDialogStyle"],
            RequestedTheme = Brand.CurrentTheme,
        };
        d.Resources["ContentDialogMaxWidth"] = Math.Max(548, body.Width + 100);
        d.Resources["ContentDialogMaxHeight"] = 900.0;
        body.Root.Width = body.Width;
        body.Dialog = d;
        body.Configure(d);
        _open = d;
        _openFor = want;
        _body = body;
        d.Closed += (_, _) =>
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
            Sync();
        };
        _ = d.ShowAsync();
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
            _open.Hide();
        }
    }
}

/// <summary>Trust on first use: the server's certificate is self-signed; show its fingerprint and ask (trust.rs's policy).</summary>
public sealed class TofuBody : DialogBody
{
    private readonly UntrustedCert _cert;
    private readonly StackPanel _root = new() { Spacing = 14 };

    public TofuBody(AppModel model, UntrustedCert cert) : base(model)
    {
        _cert = cert;
        var changed = cert.ChangedFrom is not null;
        _root.Children.Add(Ui.DialogHeader(changed ? Glyph.Error : Glyph.Shield,
            changed ? "The Certificate Changed" : "Unverified Certificate", cert.Address, changed ? Brand.DangerBrush : Brand.WarnBrush));
        if (cert.ChangedFrom is { } old)
        {
            _root.Children.Add(Ui.Text(
                $"{cert.Address} presented a different certificate from the one you trusted. Someone may be intercepting the connection, or the server's certificate was replaced. If the administrator confirms the new one, forget the old one, then join again to check the new one.",
                14, wrap: true));
            _root.Children.Add(Fingerprint("Trusted", old));
        }
        else
        {
            _root.Children.Add(Ui.Text(
                $"{cert.Address} uses a certificate that no certificate authority vouches for. That is normal for a mumble-neo server with its own self-signed certificate.",
                14, wrap: true));
        }
        _root.Children.Add(Fingerprint(changed ? "Presented now" : "SHA-256 fingerprint", cert.Fingerprint));
        if (!changed)
        {
            _root.Children.Add(Ui.Text(
                "If it matches the one the server's administrator gave you, trust it. The app remembers it for this server and refuses to connect if it ever changes.",
                13, color: Brand.Secondary, wrap: true));
        }
    }

    public override FrameworkElement Root => _root;

    private static StackPanel Fingerprint(string label, string fp)
    {
        var box = new Border
        {
            Child = Ui.Mono(fp.Contains(':') ? fp : InfoFormat.Grouped(fp), 13),
            Padding = new Thickness(10),
            CornerRadius = new CornerRadius(8),
            Background = Brand.Subtle,
        };
        return Ui.VStack(4, Ui.Text(label, 12, Microsoft.UI.Text.FontWeights.SemiBold, Brand.Secondary), box);
    }

    public override void Configure(ContentDialog d)
    {
        d.CloseButtonText = "Cancel";
        if (_cert.ChangedFrom is null)
        {
            d.PrimaryButtonText = "Trust and Connect";
            d.DefaultButton = ContentDialogButton.Primary;
            d.PrimaryButtonClick += (_, _) => Model.TrustCertificate();
        }
        else
        {
            // No one-click trust for a changed certificate (trust.rs).
            d.PrimaryButtonText = "Forget the Old Certificate";
            d.PrimaryButtonClick += (_, _) => Model.ForgetCertificate();
        }
    }
}

/// <summary>Local volume as a dialog (from a menu outside the lists).</summary>
public sealed class LocalVolumeBody : DialogBody
{
    private readonly StackPanel _root = new() { Spacing = 8 };

    public LocalVolumeBody(AppModel model, uint session) : base(model)
    {
        var u = model.State.Users.Get(session);
        _root.Children.Add(Ui.DialogHeader(Glyph.Speaker, u?.Name ?? "Local volume", "Only on this PC: nobody else hears the change."));
        _root.Children.Add(new LocalVolumeControls(model, session, compact: false).Root);
    }

    public override FrameworkElement Root => _root;

    public override double Width => 420;
}

/// <summary>A dialog this build does not draw yet.</summary>
public sealed class StubBody : DialogBody
{
    private readonly FrameworkElement _root;

    public StubBody(AppModel model, DialogRoute route) : base(model) =>
        _root = Ui.DialogHeader(Glyph.Hammer, route.Title, "Coming in a later update of the Windows app. The web client has it today.");

    public override FrameworkElement Root => _root;
}
