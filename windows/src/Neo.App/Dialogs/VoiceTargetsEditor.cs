// The voice targets editor (macos/Sources/NeoUI/VoiceTargetsEditor.swift, web
// VoiceTargetsEditorDialog.tsx): targets 1-30, each whispering to people
// (kept by identity fingerprint, so it still reaches them after they
// reconnect) and shouting into channels (one, or "your current channel", with
// an optional group filter, linked channels and subchannels), and the key
// held to talk to it. Save writes settings.voiceTargets; AppModel's
// VoiceTargetSync resolves them and sends the VoiceTargetSets.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

public sealed class VoiceTargetsBody : DialogBody
{
    private const int CurrentChannelTag = -1;

    private List<VoiceTargetBinding> _list;
    private int? _selected;
    private readonly Grid _root = Ui.Columns("210", "auto", "*");
    private readonly ListView _targets = new() { SelectionMode = ListViewSelectionMode.Single };
    private readonly Border _editor = new() { Padding = new Thickness(16, 0, 0, 0) };
    private readonly Button _delete;
    private readonly Button _add;
    private bool _syncing;

    public VoiceTargetsBody(AppModel model) : base(model)
    {
        _list = model.Settings.Settings.VoiceTargets
            .Select(b => b with { Targets = VoiceTargetEditing.SplitEntries(b.Targets) }).ToList();
        _selected = _list.FirstOrDefault()?.Id;
        model.EnsurePermissions(Neo.Core.Channel.RootId);

        var header = Ui.DialogHeader(Glyph.People, "Voice Targets", "Hold a target’s key to whisper to people or shout into channels.");
        var left = Ui.Rows("*", "auto");
        _targets.SelectionChanged += (_, _) =>
        {
            if (_syncing) return;
            if (_targets.SelectedItem is FrameworkElement { Tag: int id }) _selected = id;
            DrawEditor();
        };
        left.Children.Add(_targets.At(0, 0));
        _add = Ui.IconButton(Glyph.Add, "New Target", Add);
        _delete = Ui.IconButton(Glyph.Remove, "Delete", Remove);
        var buttons = Ui.HStack(6, _add, _delete);
        buttons.Margin = new Thickness(0, 6, 0, 0);
        left.Children.Add(buttons.At(0, 1));
        _root.Children.Add(left.At(0));
        _root.Children.Add(Ui.VSeparator().At(1));
        _root.Children.Add(_editor.At(2));
        _root.MinHeight = 420;
        Outer = Ui.VStack(0, header, _root);
        DrawList();
        DrawEditor();
    }

    private StackPanel Outer { get; }

    public override FrameworkElement Root => Outer;

    public override double Width => 720;

    private List<VoiceTargetBinding> Cleaned => VoiceTargetEditing.CleanBindings(_list).ToList();

    private bool Dirty => !Cleaned.SequenceEqual(VoiceTargetEditing.CleanBindings(Model.Settings.Settings.VoiceTargets));

    public override void Configure(ContentDialog d)
    {
        d.PrimaryButtonText = "Save";
        d.CloseButtonText = "Cancel";
        d.DefaultButton = ContentDialogButton.Primary;
        d.PrimaryButtonClick += (_, _) =>
        {
            var next = Cleaned.ToValueList();
            Model.Settings.Update(s => s with { VoiceTargets = next });
            Model.ShowToast("Voice targets saved.");
        };
        UpdateButtons();
    }

    private void UpdateButtons()
    {
        if (Dialog is { } d) d.IsPrimaryButtonEnabled = Dirty;
        _add.IsEnabled = _list.Count < VoiceTargetEditing.MaxTarget;
        _delete.IsEnabled = _selected is not null;
    }

    private void DrawList()
    {
        _syncing = true;
        _targets.Items.Clear();
        foreach (var b in _list)
        {
            var g = Ui.Columns("auto", "*", "auto");
            g.ColumnSpacing = 8;
            var id = Ui.Caption($"{b.Id}");
            id.MinWidth = 18;
            id.TextAlignment = TextAlignment.Right;
            g.Children.Add(id.At(0));
            g.Children.Add(Ui.Text(b.Label.Length == 0 ? $"Target {b.Id}" : b.Label).At(1));
            if (b.Key.Length > 0) g.Children.Add(KeyCap(KeyCodes.Label(b.Key)).At(2));
            g.Tag = b.Id;
            _targets.Items.Add(g);
            if (b.Id == _selected) _targets.SelectedItem = g;
        }
        _syncing = false;
        UpdateButtons();
    }

    private static Border KeyCap(string text) => new()
    {
        Child = Ui.Mono(text, 11, select: false, wrap: false),
        Padding = new Thickness(5, 1, 5, 1),
        CornerRadius = new CornerRadius(4),
        Background = Brand.Subtle,
    };

    private void Add()
    {
        if (VoiceTargetEditing.NextFreeTargetId(_list) is not { } id) return;
        _list = [.. _list.Append(new VoiceTargetBinding(id, $"Target {id}")).OrderBy(b => b.Id)];
        _selected = id;
        DrawList();
        DrawEditor();
    }

    private void Remove()
    {
        if (_selected is not { } sel) return;
        _list.RemoveAll(b => b.Id == sel);
        _selected = _list.FirstOrDefault()?.Id;
        DrawList();
        DrawEditor();
    }

    private void Change(int id, Func<VoiceTargetBinding, VoiceTargetBinding> f, bool redrawEditor = true)
    {
        var i = _list.FindIndex(b => b.Id == id);
        if (i < 0) return;
        _list[i] = f(_list[i]);
        DrawList();
        if (redrawEditor) DrawEditor();
        UpdateButtons();
    }

    private string? Conflict(int id, string key)
    {
        var s = Model.Settings.Settings;
        if (s.MicMode != MicMode.Vad && key == s.PttKey) return "push to talk";
        return VoiceTargetEditing.KeyConflict(_list, id, key) is { } other ? $"target {other}" : null;
    }

    private void DrawEditor()
    {
        if (_list.FirstOrDefault(b => b.Id == _selected) is not { } target)
        {
            _editor.Child = Ui.VStack(6,
                Ui.Text("No Target Selected", 16, FontWeights.SemiBold),
                Ui.Text("Create a target to whisper to specific people or shout into channels.", 14, color: Brand.Secondary, wrap: true));
            UpdateButtons();
            return;
        }
        var id = target.Id;
        var p = Ui.VStack(14);
        var name = new TextBox { Text = target.Label, PlaceholderText = $"Target {id}", MaxLength = 64, Width = 280 };
        name.TextChanged += (_, _) => Change(id, b => b with { Label = name.Text }, redrawEditor: false);
        p.Children.Add(Ui.Row("Name", name));

        var warning = Ui.Caption("", Brand.WarnBrush, wrap: true);
        var recorder = new KeyRecorder(KeyRecording.Kind.Binding, target.Key, allowsNone: true, showHint: true);
        recorder.Changed += key =>
        {
            warning.Text = key.Length > 0 && Conflict(id, key) is { } other
                ? $"{KeyCodes.Label(key)} is also bound to {other}; the key pressed last wins while both are held."
                : "";
            Change(id, b => b with { Key = key }, redrawEditor: false);
        };
        p.Children.Add(Ui.Row("Key", Ui.VStack(4, recorder.Root, warning)));

        p.Children.Add(Ui.Text("Talks to", 15, FontWeights.SemiBold));
        if (target.Targets.IsEmpty) p.Children.Add(Ui.Text("Add people or channels below.", 14, color: Brand.Secondary));
        for (var i = 0; i < target.Targets.Count; i++) p.Children.Add(EntryCard(id, i, target.Targets[i]));
        p.Children.Add(Ui.HStack(8,
            Ui.Button("Add People", () => Change(id, b => b with { Targets = b.Targets.Add(new StoredVoiceTarget(Fingerprints: ValueList<string>.Empty)) })),
            Ui.Button("Add Channel", () => Change(id, b => b with { Targets = b.Targets.Add(new StoredVoiceTarget(CurrentChannel: true)) }))));
        _editor.Child = new ScrollViewer { Content = p, MaxHeight = 460, Padding = new Thickness(0, 0, 10, 0) };
        UpdateButtons();
    }

    private Border EntryCard(int id, int index, StoredVoiceTarget entry)
    {
        var people = VoiceTargetEditing.IsPeople(entry);
        void Set(StoredVoiceTarget e, bool redraw = true) =>
            Change(id, b => b with { Targets = b.Targets.SetItem(index, e) }, redraw);
        var p = Ui.VStack(8);
        var head = Ui.Columns("*", "auto");
        head.Children.Add(Ui.HStack(6, Ui.Icon(people ? Glyph.People : Glyph.Speaker, 13),
            Ui.Text(people ? "People" : "Channel", 13, FontWeights.SemiBold)).At(0));
        var remove = Ui.Button("Remove", () => Change(id, b => b with { Targets = b.Targets.RemoveRange(index, 1) }));
        remove.Foreground = Brand.DangerBrush;
        remove.Named($"Remove {(people ? "people" : "channel")} entry {index + 1}");
        head.Children.Add(remove.At(1));
        p.Children.Add(head);

        var s = Model.State;
        if (people)
        {
            var users = s.Users.Values.Where(u => u.Session != s.Session).OrderBy(u => u.Name, StringComparer.CurrentCultureIgnoreCase).ToList();
            var selected = (entry.Fingerprints ?? default).ToHashSet();
            var online = users.Where(u => u.Fingerprint is not null).Select(u => u.Fingerprint!).ToHashSet();
            var offline = selected.Where(f => !online.Contains(f)).Order(StringComparer.Ordinal).ToList();
            void Toggle(string fp)
            {
                var fps = (entry.Fingerprints ?? default).ToList();
                if (!fps.Remove(fp)) fps.Add(fp);
                Set(new StoredVoiceTarget(Fingerprints: fps.ToValueList()), redraw: false);
                entry = new StoredVoiceTarget(Fingerprints: fps.ToValueList());
            }
            foreach (var u in users)
            {
                var cb = new CheckBox
                {
                    Content = u.Name + (u.Fingerprint is null ? " (no identity)" : ""),
                    IsChecked = u.Fingerprint is { } f && selected.Contains(f),
                    IsEnabled = u.Fingerprint is not null,
                };
                var fp = u.Fingerprint;
                cb.Click += (_, _) =>
                {
                    if (fp is not null) Toggle(fp);
                };
                p.Children.Add(cb);
            }
            foreach (var fp in offline)
            {
                var cb = new CheckBox { Content = $"Offline · {fp[..Math.Min(12, fp.Length)]}…", IsChecked = true };
                cb.Click += (_, _) => Toggle(fp);
                p.Children.Add(cb);
            }
            if (users.Count == 0 && offline.Count == 0) p.Children.Add(Ui.Text("Nobody else is online.", 14, color: Brand.Secondary));
            p.Children.Add(Ui.Caption("People are remembered by identity, so the target still reaches them after they reconnect.", wrap: true));
        }
        else
        {
            var combo = new ComboBox { MinWidth = 240 };
            combo.Items.Add(new ComboBoxItem { Content = "Your current channel", Tag = CurrentChannelTag });
            foreach (var (ch, depth) in FlatChannels())
                combo.Items.Add(new ComboBoxItem { Content = new string(' ', depth * 4) + (ch.Parent is null ? "Root" : ch.Name), Tag = (int)ch.Id });
            if (!entry.CurrentChannel && entry.Channel is { } gone && !s.Channels.ContainsKey(gone))
                combo.Items.Add(new ComboBoxItem { Content = $"Channel {gone} (gone)", Tag = (int)gone });
            var tag = entry.CurrentChannel ? CurrentChannelTag : (int)(entry.Channel ?? Neo.Core.Channel.RootId);
            combo.SelectedItem = combo.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (int)i.Tag == tag);
            combo.SelectionChanged += (_, _) =>
            {
                if (combo.SelectedItem is not ComboBoxItem { Tag: int t }) return;
                if (t == CurrentChannelTag) Set(entry with { CurrentChannel = true, Channel = null });
                else
                {
                    Model.EnsurePermissions((uint)t);
                    Set(entry with { CurrentChannel = false, Channel = (uint)t });
                }
            };
            p.Children.Add(Ui.Row("Channel", combo));
            var group = new TextBox { Text = entry.Group ?? "", PlaceholderText = "everyone in it", Width = 200 };
            group.TextChanged += (_, _) =>
            {
                entry = entry with { Group = group.Text };
                Set(entry, redraw: false);
            };
            p.Children.Add(Ui.Row("Only group", group, "Optional, e.g. admin or ~in."));
            var links = new CheckBox { Content = "Linked channels", IsChecked = entry.Links };
            links.Click += (_, _) =>
            {
                entry = entry with { Links = links.IsChecked == true };
                Set(entry, redraw: false);
            };
            var children = new CheckBox { Content = "Subchannels", IsChecked = entry.Children };
            children.Click += (_, _) =>
            {
                entry = entry with { Children = children.IsChecked == true };
                Set(entry, redraw: false);
            };
            p.Children.Add(Ui.HStack(18, links, children));
            var channel = entry.CurrentChannel ? s.SelfUser?.Channel : entry.Channel;
            if (channel is { } c && Reducer.PermissionKnown(s, c) && !Model.Can(c, Perm.Whisper))
                p.Children.Add(Ui.Notice(Glyph.Warning, "You do not have Whisper permission in this channel.", Brand.WarnBrush));
        }
        return new Border
        {
            Child = p,
            Padding = new Thickness(12),
            CornerRadius = new CornerRadius(10),
            Background = Brand.Subtle,
        };
    }

    private List<(Channel Channel, int Depth)> FlatChannels()
    {
        var output = new List<(Channel, int)>();
        void Walk(TreeNode n, int depth)
        {
            output.Add((n.Channel, depth));
            foreach (var c in n.Children) Walk(c, depth + 1);
        }
        var tree = Model.Tree;
        if (tree.Root is { } root) Walk(root, 0);
        foreach (var o in tree.Orphans) Walk(o, 0);
        return output;
    }
}
