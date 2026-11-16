// The chat on the desktop's rules (Logic/ChatDesktopLogic.cs): focus, the
// toast's text and the argument that brings its conversation back.

using Neo.Core;

namespace Neo.Shell.Tests;

public class ChatDesktopTests
{
    [Fact]
    public void FocusNeedsActiveVisibleAndNotMinimised()
    {
        Assert.True(ChatDesktopLogic.Focused(null, active: true, visible: true, minimized: false));
        Assert.False(ChatDesktopLogic.Focused(null, active: false, visible: true, minimized: false));
        Assert.False(ChatDesktopLogic.Focused(null, active: true, visible: false, minimized: false));
        Assert.False(ChatDesktopLogic.Focused(null, active: true, visible: true, minimized: true));
        // Test mode's "focus on|off" wins over the real state.
        Assert.True(ChatDesktopLogic.Focused(true, active: false, visible: false, minimized: true));
        Assert.False(ChatDesktopLogic.Focused(false, active: true, visible: true, minimized: false));
    }

    [Fact]
    public void ThreadRoundTrips()
    {
        Assert.Equal("room", ChatDesktopLogic.Thread(Conversation.Room));
        Assert.Equal("direct:fp:abc", ChatDesktopLogic.Thread(Conversation.Direct("fp:abc")));
        Assert.Equal(Conversation.Room, ChatDesktopLogic.ConversationOf("room"));
        Assert.Equal(Conversation.Direct("name:bob"), ChatDesktopLogic.ConversationOf("direct:name:bob"));
        Assert.Null(ChatDesktopLogic.ConversationOf("direct:"));
        Assert.Null(ChatDesktopLogic.ConversationOf("something"));
        Assert.Null(ChatDesktopLogic.ConversationOf(null));
    }

    [Fact]
    public void ToastTextFollowsTheMac()
    {
        var dm = new ChatNotice(ChatNoticeKind.Direct, "Alice", "see **this**", Conversation.Direct("fp:1"), 7);
        Assert.Equal(new NoticeText("Alice", "Direct message", "see this"), ChatDesktopLogic.Text(dm, "Gaming"));
        var mention = dm with { Kind = ChatNoticeKind.Mention, Conversation = Conversation.Room };
        Assert.Equal("Mentioned you in Gaming", ChatDesktopLogic.Text(mention, "Gaming").Subtitle);
        Assert.Equal("Mentioned you in the channel", ChatDesktopLogic.Text(mention, null).Subtitle);
    }

    [Fact]
    public void RawWords()
    {
        Assert.Equal("direct", ChatDesktopLogic.Raw(ChatNoticeKind.Direct));
        Assert.Equal("mention", ChatDesktopLogic.Raw(ChatNoticeKind.Mention));
        Assert.Equal("message", ChatDesktopLogic.Raw(ChatSound.Message));
        Assert.Equal("leave", ChatDesktopLogic.Raw(ChatSound.Leave));
        Assert.Equal("tree", ChatDesktopLogic.Raw(ChatScope.Tree));
    }
}
