// The one piece of macos/Sources/NeoKit/Chat/ChatInbox.swift the reducer
// needs: the key of a person's direct conversation. The rest of ChatPeer
// (conversation(of:), Conversation) and the chat inbox belong to a later lane
// (Neo.Core part 2), which adds them to this partial class.

namespace Neo.Core;

public static partial class ChatPeer
{
    /// <summary>
    /// The key of a person's direct conversation: their identity fingerprint,
    /// or, for a client without one, their name.
    /// </summary>
    public static string Key(User u)
    {
        if (u.Fingerprint is { Length: > 0 } fp) return "fp:" + fp.ToLowerInvariant();
        return "name:" + u.Name.ToLowerInvariant();
    }
}
