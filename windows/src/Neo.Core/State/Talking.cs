// Who is talking right now, kept apart from the app state (a port of
// macos/Sources/NeoKit/State/Talking.swift, web/src/state/talking.ts). Talking
// flips many times a second across a busy channel; AppModel keeps it in its
// own observable property so an edge re-renders the rows that read it, not
// the whole roster.
//
// Swift's mutating struct: a record whose Set/Clear change it in place
// (value equality, and `with` copies it).

namespace Neo.Core;

public sealed record TalkingState
{
    public ValueMap<uint, VoiceContext> On { get; private set; }

    /// <summary>Returns whether anything changed (a repeated edge is not a change).</summary>
    public bool Set(uint session, bool talking, VoiceContext context = VoiceContext.Normal)
    {
        var prev = On.Get(session);
        if (talking ? prev == context : prev is null) return false;
        On = talking ? On.SetItem(session, context) : On.Remove(session);
        return true;
    }

    public void Clear() => On = default;

    /// <summary>The voice context a session is heard in, or null when silent.</summary>
    public VoiceContext? Context(uint session) => On.Get(session);
}
