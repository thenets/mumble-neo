// The voice targets editor (the Windows VoiceTargetsEditor.cs,
// macos/Sources/NeoUI/VoiceTargetsEditor.swift, web
// VoiceTargetsEditorDialog.tsx): targets 1-30, each whispering to people
// (kept by identity fingerprint, so it still reaches them after they
// reconnect) and shouting into channels (one, or "your current channel",
// with an optional group filter, linked channels and subchannels), and the
// key held to talk to it. Save writes settings.voiceTargets; AppModel's
// VoiceTargetSync resolves them and sends the VoiceTargetSets.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class VoiceTargetsBody : DialogBody
{
    private const int CurrentChannelTag = -1;

    private List<VoiceTargetBinding> _list;
    private int? _selected;
    private readonly Gtk.Box _outer = Ui.VBox(0);
    private readonly Gtk.ListBox _targets = Gtk.ListBox.New();
    private readonly Dictionary<Gtk.ListBoxRow, int> _rowIds = [];
    private readonly Gtk.Box _editor = Ui.VBox(0);
    private readonly Gtk.Button _delete;
    private readonly Gtk.Button _add;
    private Gtk.Button? _save;
    private bool _syncing;

    public VoiceTargetsBody(AppModel model) : base(model)
    {
        _list = model.Settings.Settings.VoiceTargets
            .Select(b => b with { Targets = VoiceTargetEditing.SplitEntries(b.Targets) }).ToList();
        _selected = _list.FirstOrDefault()?.Id;
        model.EnsurePermissions(Neo.Core.Channel.RootId);

        var header = Ui.DialogHeader(Icon.People, "Voice Targets", "Hold a target’s key to whisper to people or shout into channels.");
        _targets.SelectionMode = Gtk.SelectionMode.Single;
        _targets.AddCssClass("navigation-sidebar");
        _targets.OnRowSelected += (_, _) =>
        {
            if (_syncing) return;
            if (_targets.GetSelectedRow() is { } row && _rowIds.TryGetValue(row, out var id)) _selected = id;
            DrawEditor();
        };
        var listScroll = Ui.Scroll(_targets);
        listScroll.AddCssClass("card");
        _add = Ui.IconButton(Icon.Add, "New Target", Add);
        _delete = Ui.IconButton(Icon.Remove, "Delete", Remove);
        var buttons = Ui.HBox(6, _add, _delete);
        buttons.MarginTop = 6;
        var left = Ui.VBox(0, listScroll, buttons);
        left.WidthRequest = 210;
        _editor.Hexpand = true;
        _editor.MarginStart = 16;
        var columns = Ui.HBox(0, left, Ui.Separator(Gtk.Orientation.Vertical), _editor);
        columns.HeightRequest = 420;
        _outer.Append(header);
        _outer.Append(columns);
        DrawList();
        DrawEditor();
    }

    public override Gtk.Widget Root => _outer;

    public override int Width => 720;

    private List<VoiceTargetBinding> Cleaned => VoiceTargetEditing.CleanBindings(_list).ToList();

    private bool Dirty => !Cleaned.SequenceEqual(VoiceTargetEditing.CleanBindings(Model.Settings.Settings.VoiceTargets));

    public override void Configure(DialogFrame f)
    {
        f.AddButton("Cancel");
        _save = f.AddButton("Save", () =>
        {
            var next = Cleaned.ToValueList();
            Model.Settings.Update(s => s with { VoiceTargets = next });
            Model.ShowToast("Voice targets saved.");
            return true;
        }, "suggested-action");
        UpdateButtons();
    }

    private void UpdateButtons()
    {
        if (_save is not null) _save.Sensitive = Dirty;
        _add.Sensitive = _list.Count < VoiceTargetEditing.MaxTarget;
        _delete.Sensitive = _selected is not null;
    }

    private void DrawList()
    {
        _syncing = true;
        _targets.RemoveAll();
        _rowIds.Clear();
        foreach (var b in _list)
        {
            var id = Ui.Text($"{b.Id}", "caption dim-label", xalign: 1);
            id.WidthChars = 2;
            var g = Ui.HBox(8, id, Ui.Text(b.Label.Length == 0 ? $"Target {b.Id}" : b.Label).Expand());
            if (b.Key.Length > 0) g.Append(KeyCap(KeyCodes.Label(b.Key)));
            var row = Gtk.ListBoxRow.New();
            row.Child = g;
            _rowIds[row] = b.Id;
            _targets.Append(row);
            if (b.Id == _selected) _targets.SelectRow(row);
        }
        _syncing = false;
        UpdateButtons();
    }

    private static Gtk.Label KeyCap(string text) => Ui.Text(text, "neo-ptt monospace caption");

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
        Ui.Clear(_editor);
        if (_list.FirstOrDefault(b => b.Id == _selected) is not { } target)
        {
            _editor.Append(Ui.VBox(6,
                Ui.Text("No Target Selected", "title-4"),
                Ui.Text("Create a target to whisper to specific people or shout into channels.", "dim-label", wrap: true)));
            UpdateButtons();
            return;
        }
        var id = target.Id;
        var p = Ui.VBox(14);
        var name = Gtk.Entry.New();
        name.SetText(target.Label);
        name.PlaceholderText = $"Target {id}";
        name.MaxLength = 64;
        name.WidthRequest = 280;
        name.OnChanged += (_, _) =>
        {
            var text = name.GetText();
            Change(id, b => b with { Label = text }, redrawEditor: false);
        };

        var warning = Ui.Caption("", wrap: true);
        warning.AddCssClass("neo-warn");
        warning.Visible = false;
        var recorder = new KeyCatcher(target.Key);
        recorder.Changed += key =>
        {
            var msg = key.Length > 0 && Conflict(id, key) is { } other
                ? $"{KeyCodes.Label(key)} is also bound to {other}; the key pressed last wins while both are held."
                : "";
            warning.SetText(msg);
            warning.Visible = msg.Length > 0;
            Change(id, b => b with { Key = key }, redrawEditor: false);
        };
        p.Append(DialogParts.Group([DialogParts.Row("Name", name), DialogParts.Row("Key", recorder.Root)]));
        p.Append(warning);

        p.Append(Ui.Text("Talks to", "heading"));
        if (target.Targets.IsEmpty) p.Append(Ui.Text("Add people or channels below.", "dim-label"));
        for (var i = 0; i < target.Targets.Count; i++) p.Append(EntryCard(id, i, target.Targets[i]));
        p.Append(Ui.HBox(8,
            Ui.Button("Add People", () => Change(id, b => b with { Targets = b.Targets.Add(new StoredVoiceTarget(Fingerprints: ValueList<string>.Empty)) })),
            Ui.Button("Add Channel", () => Change(id, b => b with { Targets = b.Targets.Add(new StoredVoiceTarget(CurrentChannel: true)) }))));
        var scroll = Ui.Scroll(p.Margins(0, 10, 0, 0));
        scroll.PropagateNaturalHeight = true;
        scroll.MaxContentHeight = 460;
        _editor.Append(scroll);
        UpdateButtons();
    }

    private Gtk.Widget EntryCard(int id, int index, StoredVoiceTarget entry)
    {
        var people = VoiceTargetEditing.IsPeople(entry);
        void Set(StoredVoiceTarget e, bool redraw = true) =>
            Change(id, b => b with { Targets = b.Targets.SetItem(index, e) }, redraw);
        var p = Ui.VBox(8);
        var title = Ui.HBox(6, Ui.Icon(people ? Icon.People : Icon.Speaker, 14), Ui.Text(people ? "People" : "Channel", "heading"));
        title.Hexpand = true;
        var remove = Ui.Button("Remove", () => Change(id, b => b with { Targets = b.Targets.RemoveRange(index, 1) }), "flat destructive-action");
        remove.TooltipText = $"Remove {(people ? "people" : "channel")} entry {index + 1}";
        p.Append(Ui.HBox(8, title, remove));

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
                var cb = Gtk.CheckButton.NewWithLabel(u.Name + (u.Fingerprint is null ? " (no identity)" : ""));
                cb.Active = u.Fingerprint is { } f && selected.Contains(f);
                cb.Sensitive = u.Fingerprint is not null;
                var fp = u.Fingerprint;
                cb.OnToggled += (_, _) =>
                {
                    if (fp is not null) Toggle(fp);
                };
                p.Append(cb);
            }
            foreach (var fp in offline)
            {
                var cb = Gtk.CheckButton.NewWithLabel($"Offline · {fp[..Math.Min(12, fp.Length)]}…");
                cb.Active = true;
                cb.OnToggled += (_, _) => Toggle(fp);
                p.Append(cb);
            }
            if (users.Count == 0 && offline.Count == 0) p.Append(Ui.Text("Nobody else is online.", "dim-label"));
            p.Append(Ui.Caption("People are remembered by identity, so the target still reaches them after they reconnect.", wrap: true));
        }
        else
        {
            var labels = new List<string> { "Your current channel" };
            var tags = new List<int> { CurrentChannelTag };
            foreach (var (ch, depth) in FlatChannels())
            {
                labels.Add(new string(' ', depth * 4) + (ch.Parent is null ? "Root" : ch.Name));
                tags.Add((int)ch.Id);
            }
            if (!entry.CurrentChannel && entry.Channel is { } gone && !s.Channels.ContainsKey(gone))
            {
                labels.Add($"Channel {gone} (gone)");
                tags.Add((int)gone);
            }
            var combo = Gtk.DropDown.NewFromStrings([.. labels]);
            combo.WidthRequest = 240;
            var tag = entry.CurrentChannel ? CurrentChannelTag : (int)(entry.Channel ?? Neo.Core.Channel.RootId);
            var at = tags.IndexOf(tag);
            if (at >= 0) combo.Selected = (uint)at;
            combo.OnNotify += (_, e) =>
            {
                if (e.Pspec.GetName() != "selected" || combo.Selected >= tags.Count) return;
                var t = tags[(int)combo.Selected];
                if (t == CurrentChannelTag) Set(entry with { CurrentChannel = true, Channel = null });
                else
                {
                    Model.EnsurePermissions((uint)t);
                    Set(entry with { CurrentChannel = false, Channel = (uint)t });
                }
            };
            var group = Gtk.Entry.New();
            group.SetText(entry.Group ?? "");
            group.PlaceholderText = "everyone in it";
            group.WidthRequest = 200;
            group.OnChanged += (_, _) =>
            {
                entry = entry with { Group = group.GetText() };
                Set(entry, redraw: false);
            };
            p.Append(DialogParts.Group([DialogParts.Row("Channel", combo), DialogParts.Row("Only group", group, "Optional, e.g. admin or ~in.")]));
            var links = Gtk.CheckButton.NewWithLabel("Linked channels");
            links.Active = entry.Links;
            links.OnToggled += (_, _) =>
            {
                entry = entry with { Links = links.Active };
                Set(entry, redraw: false);
            };
            var children = Gtk.CheckButton.NewWithLabel("Subchannels");
            children.Active = entry.Children;
            children.OnToggled += (_, _) =>
            {
                entry = entry with { Children = children.Active };
                Set(entry, redraw: false);
            };
            p.Append(Ui.HBox(18, links, children));
            var channel = entry.CurrentChannel ? s.SelfUser?.Channel : entry.Channel;
            if (channel is { } c && Reducer.PermissionKnown(s, c) && !Model.Can(c, Perm.Whisper))
                p.Append(Ui.Notice(Icon.Warning, "You do not have Whisper permission in this channel.", "neo-warn"));
        }
        return DialogParts.Card(p);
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

    /// <summary>
    /// Records a target's key (the Windows KeyRecorder for KeyRecording.Kind.Binding,
    /// VoiceTargetsEditor.swift KeyCaptureField): click, then press a key;
    /// Esc or Tab cancels, Delete or Backspace clears, modifier keys alone
    /// are not a binding. While it listens TransmitKeys.Recording is on, so no
    /// key acts and the global keys are not watched.
    /// </summary>
    private sealed class KeyCatcher
    {
        private readonly Gtk.Button _button = Gtk.Button.New();
        private readonly Gtk.Button _clear;
        private readonly Gtk.Label _hint = Ui.Caption("", wrap: true);
        private string _value;
        private bool _listening;
        private string? _pendingModifier;

        public Gtk.Box Root { get; }

        /// <summary>The recorded value changed (the new value).</summary>
        public event Action<string>? Changed;

        public KeyCatcher(string value)
        {
            _value = value;
            _button.WidthRequest = 140;
            _clear = Ui.IconButton(Icon.Close, "No key", () => Set(""));
            _button.OnClicked += (_, _) =>
            {
                if (_listening) Stop();
                else Start();
            };
            var keys = Gtk.EventControllerKey.New();
            keys.PropagationPhase = Gtk.PropagationPhase.Capture;
            keys.OnKeyPressed += (_, e) => Down(e.Keycode, (uint)e.State);
            keys.OnKeyReleased += (_, e) => Up(e.Keycode, (uint)e.State);
            _button.AddController(keys);
            var focus = Gtk.EventControllerFocus.New();
            focus.OnLeave += (_, _) => Stop();
            _button.AddController(focus);
            // An editor redrawn or a dialog closed while listening must not leave the keys off.
            _button.OnUnmap += (_, _) => Stop();
            Root = Ui.VBox(4, Ui.HBox(6, _button, _clear), _hint);
            Root.Valign = Gtk.Align.Center;
            Root.MarginTop = 6;
            Root.MarginBottom = 6;
            Update();
        }

        private string Label => _value.Length == 0 ? "Not bound" : KeyCodes.Label(_value);

        private void Update()
        {
            _button.Label = _listening ? "Press a key… (Esc cancels)" : Label;
            _clear.Visible = _value.Length > 0 && !_listening;
            _hint.SetText(_listening ? "Escape cancels, Delete clears." : "Click, then press the key to hold while talking.");
            if (_listening) _button.AddCssClass("suggested-action");
            else _button.RemoveCssClass("suggested-action");
            _button.TooltipText = _listening ? "Recording a key" : $"Key: {Label}. Click to record another";
        }

        private void Start()
        {
            _listening = true;
            _pendingModifier = null;
            SetRecording(true);
            Update();
        }

        private void Stop()
        {
            if (!_listening) return;
            _listening = false;
            SetRecording(false);
            Update();
        }

        /// <summary>The app's TransmitKeys.Recording (absent before the app's services exist).</summary>
        private static void SetRecording(bool on)
        {
            try
            {
                if (NeoApp.Current is { } app) app.Services.Keys.Keys.Recording = on;
            }
            catch (InvalidOperationException)
            {
                // Not activated (tests): nothing to pause.
            }
        }

        private void Set(string v)
        {
            _value = v;
            Stop();
            Update();
            Changed?.Invoke(v);
        }

        private bool Down(uint keycode, uint state)
        {
            if (!_listening) return false;
            var code = GdkKeys.Code(keycode);
            var outcome = KeyRecording.Record(code, isKeyDown: true, GdkKeys.After(code, state, true), KeyRecording.Kind.Binding);
            _pendingModifier = code is not null && KeyCodes.Modifier(code) is not null ? code : null;
            Apply(outcome);
            return true;
        }

        private void Up(uint keycode, uint state)
        {
            if (!_listening) return;
            var code = GdkKeys.Code(keycode);
            // A modifier pressed and released on its own.
            if (code is not null && code == _pendingModifier)
                Apply(KeyRecording.Record(code, isKeyDown: false, GdkKeys.Modifiers(state) | KeyCodes.Modifier(code)!.Value, KeyRecording.Kind.Binding));
        }

        private void Apply(KeyRecording.Outcome o)
        {
            switch (o)
            {
                case KeyRecording.Outcome.Value(var v): Set(v); break;
                case KeyRecording.Outcome.Clear: Set(""); break;
                case KeyRecording.Outcome.Cancel: Stop(); break;
            }
        }
    }
}
