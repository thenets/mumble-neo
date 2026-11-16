// The identity dialog's state and actions: a port of
// macos/Sources/NeoKit/Identity/IdentityModel.swift (web IdentityDialog.tsx):
// this PC's key, registering yourself, a one-time link code to add another
// device to your account, and your account's keys (with a two-step remove).
//
// Bringing a web account over goes the other way: the web client creates the
// link code, and this app redeems it on the join form ("Admin token or
// account link code"), which sends it as ConnectOptions.LinkCode.

namespace Neo.Core;

public sealed class IdentityModel : ObservableObject
{
    private readonly AppModel _model;
    private uint? _keysFor;
    private ValueList<string>? _keys;
    private string? _keysError;
    private KeyLinkCode? _code;
    private string? _confirmKey;
    private bool _busy;

    public IdentityModel(AppModel model) => _model = model;

    /// <summary>Your account's key fingerprints (null until loaded, or while unregistered).</summary>
    public ValueList<string>? Keys { get => _keys; private set => Set(ref _keys, value); }

    public string? KeysError { get => _keysError; private set => Set(ref _keysError, value); }

    /// <summary>The last link code created.</summary>
    public KeyLinkCode? Code { get => _code; private set => Set(ref _code, value); }

    /// <summary>The key whose Remove was pressed once (the second press removes it).</summary>
    public string? ConfirmKey { get => _confirmKey; set => Set(ref _confirmKey, value); }

    public bool Busy
    {
        get => _busy;
        private set
        {
            if (Set(ref _busy, value)) OnPropertyChanged(nameof(CanRemove));
        }
    }

    public IdentityInfo? Identity => _model.Identity;
    public User? Me => _model.SelfUser;
    public bool Registered => Me?.UserId is not null;

    /// <summary>Whether you may register yourself: null while root's permissions are unknown.</summary>
    public bool? CanSelfRegister =>
        Reducer.PermissionKnown(_model.State, Channel.RootId)
            ? Reducer.Can(_model.State, Channel.RootId, Perm.SelfRegister) || Reducer.Can(_model.State, Channel.RootId, Perm.Register)
            : null;

    /// <summary>The Account line.</summary>
    public string AccountLine
    {
        get
        {
            if (Me is not { } me) return "not connected";
            if (me.UserId is not { } id) return "not registered";
            return $"registered as {me.Name} (#{id})";
        }
    }

    /// <summary>Load the key list (once per account; again with force).</summary>
    public async Task LoadKeysAsync(bool force = false)
    {
        if (Me?.UserId is not { } uid)
        {
            Keys = null;
            KeysError = null;
            _keysFor = null;
            return;
        }
        if (!force && _keysFor == uid && Keys is not null) return;
        _keysFor = uid;
        switch (await _model.Engine.SendAsync(new ClientCommand.KeyList()))
        {
            case CommandResult.Success { Reply: CommandReply.Keys k }:
                Keys = k.Fingerprints;
                KeysError = null;
                break;
            case CommandResult.Success:
                KeysError = "Loading your keys: unexpected reply.";
                break;
            case CommandResult.Failure f:
                KeysError = AppModel.Describe(f.Error, "Loading your keys");
                break;
        }
        OnPropertyChanged(nameof(CanRemove));
    }

    public async Task RegisterAsync()
    {
        Busy = true;
        try
        {
            if (await _model.RunAsync(new ClientCommand.Register(), "Registering") is CommandResult.Success)
            {
                _model.ShowToast("You are registered. This PC’s key now signs in as you.");
                OnPropertyChanged(nameof(Registered));
                OnPropertyChanged(nameof(AccountLine));
            }
        }
        finally
        {
            Busy = false;
        }
    }

    public async Task CreateCodeAsync()
    {
        Busy = true;
        try
        {
            if (await _model.RunAsync(new ClientCommand.KeyLinkCreate(), "Creating a link code")
                is CommandResult.Success { Reply: CommandReply.KeyLinkCode c })
            {
                Code = c.Code;
            }
        }
        finally
        {
            Busy = false;
        }
    }

    /// <summary>The code's time left, ms (0 when expired or none).</summary>
    public double CodeLeft(double? now = null)
    {
        if (Code is not { } code) return 0;
        return Math.Max(0, code.ExpiresAt - (now ?? Reducer.Now()));
    }

    /// <summary>Remove pressed: the first press asks, the second removes.</summary>
    public async Task PressRemoveAsync(string fp)
    {
        if (ConfirmKey != fp)
        {
            ConfirmKey = fp;
            return;
        }
        Busy = true;
        try
        {
            if (await _model.RunAsync(new ClientCommand.KeyRemove(fp), "Removing the key") is CommandResult.Success)
            {
                _model.ShowToast("Key removed.");
                if (Keys is { } k) Keys = k.RemoveAll(x => x == fp);
            }
        }
        finally
        {
            Busy = false;
            ConfirmKey = null;
        }
    }

    /// <summary>The Remove button's label for a key.</summary>
    public string RemoveLabel(string fp)
    {
        if (ConfirmKey != fp) return "Remove";
        return fp == Identity?.Fingerprint ? "Sign this PC out?" : "Really?";
    }

    /// <summary>The last key cannot be removed.</summary>
    public bool CanRemove => (Keys?.Count ?? 0) > 1 && !Busy;
}
