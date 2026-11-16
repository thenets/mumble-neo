// The composer's logic (Composer.swift ComposerHistory and ComposerKeys):
// sent-message history and which keys send. Pure: tested on any OS
// (dotnet/tests/Neo.Shell.Tests).

using Neo.Core;

namespace Neo.Shell;

/// <summary>Sent-message history for the composer (Up/Down).</summary>
public sealed class ComposerHistory
{
    private readonly List<string> _entries = [];
    private string _draft = "";

    public const int Limit = 50;

    public IReadOnlyList<string> Entries => _entries;

    /// <summary>The position while browsing: Entries.Count = the draft.</summary>
    public int Cursor { get; private set; }

    public void Record(string text)
    {
        if (_entries.Count == 0 || _entries[^1] != text) _entries.Add(text);
        if (_entries.Count > Limit) _entries.RemoveRange(0, _entries.Count - Limit);
        Cursor = _entries.Count;
        _draft = "";
    }

    /// <summary>The previous entry (Up), keeping the current text as the draft; null at the top.</summary>
    public string? Previous(string current)
    {
        if (Cursor <= 0) return null;
        if (Cursor == _entries.Count) _draft = current;
        Cursor -= 1;
        return _entries[Cursor];
    }

    /// <summary>The next entry (Down), or the draft back at the end; null when not browsing.</summary>
    public string? Next()
    {
        if (Cursor >= _entries.Count) return null;
        Cursor += 1;
        return Cursor == _entries.Count ? _draft : _entries[Cursor];
    }
}

/// <summary>Which keys send: the settings' sendKey (web settings: 'enter' | 'ctrl-enter').</summary>
public static class ComposerKeys
{
    public enum Action { Send, Newline }

    /// <summary>
    /// What Enter does with these modifiers. "enter": Enter sends, Shift+Enter
    /// or Ctrl+Enter is a new line; "ctrl-enter": Ctrl+Enter sends, Enter is a
    /// new line.
    /// </summary>
    public static Action ReturnAction(SendKey sendKey, bool shift, bool control) => sendKey switch
    {
        SendKey.Enter => shift || control ? Action.Newline : Action.Send,
        _ => control ? Action.Send : Action.Newline,
    };
}
