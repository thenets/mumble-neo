// A port of macos/Tests/NeoKitTests/TreeTests.swift (Tree and Classic suites).

using Neo.Core;
using static Neo.Core.Tests.H;

namespace Neo.Core.Tests;

public class TreeTests
{
    private static IEnumerable<string> Names(IEnumerable<TreeNode> nodes) => nodes.Select(n => n.Channel.Name);

    [Fact]
    public void NestsChannelsByPositionThenNameWithUsers()
    {
        var t = Tree.Build(Chans(FakeEngine.Channels()), Users(FakeEngine.Users("Zed")));
        Assert.Equal("Root", t.Root?.Channel.Name);
        Assert.Equal(["Lobby", "Gaming", "Music", "Admins"], Names(t.Root!.Children));
        Assert.Equal(["AFK"], Names(t.Root.Children[1].Children));
        Assert.Equal(["Alice", "Bob", "Zed"], t.Root.Children[0].Users.Select(u => u.Name));
        Assert.Equal(2, t.Root.Children[1].Children[0].Depth);
        Assert.Empty(t.Orphans);
    }

    [Fact]
    public void ListsListenersUnderTheChannelTheyListenTo()
    {
        var us = FakeEngine.Users("Zed");
        us[0] = us[0] with { Listening = [4, 1] }; // 1 is their own channel: ignored
        var t = Tree.Build(Chans(FakeEngine.Channels()), Users(us));
        var music = t.Root!.Children.First(n => n.Channel.Name == "Music");
        Assert.Equal(["Zed"], music.Listeners.Select(u => u.Name));
        Assert.Empty(t.Root.Children[0].Listeners);
    }

    [Fact]
    public void UsersOfAnUnknownChannelGoToTheRoot()
    {
        var u = FakeEngine.Users("Zed")[0] with { Channel = 777 };
        var t = Tree.Build(Chans(FakeEngine.Channels()), Users([u]));
        Assert.Equal(["Zed"], t.Root!.Users.Select(x => x.Name));
    }

    [Fact]
    public void SurvivesCyclesAndMissingParents()
    {
        var list = FakeEngine.Channels();
        var b = list[1];
        Channel Ch(uint id, uint parent, string name) => b with { Id = id, Parent = parent, Name = name };
        list.AddRange([Ch(10, 11, "A"), Ch(11, 10, "B"), Ch(12, 99, "Lost"), Ch(13, 13, "Self")]);
        var t = Tree.Build(Chans(list), ValueMap<uint, User>.Empty);
        var all = t.Flattened.Select(n => n.Channel.Name).Order(StringComparer.Ordinal);
        Assert.Equal(["A", "AFK", "Admins", "B", "Gaming", "Lobby", "Lost", "Music", "Root", "Self"], all);
        Assert.Equal("Lost", Names(t.Orphans).First());
    }

    [Fact]
    public void WalksAncestorsAndSubtreesWithCycleGuards()
    {
        var list = FakeEngine.Channels();
        list.Add(list[1] with { Id = 10, Parent = 11, Name = "A" });
        list.Add(list[1] with { Id = 11, Parent = 10, Name = "B" });
        var m = Chans(list);
        Assert.Equal([2u, 0u], Tree.Ancestors(m, 3));
        Assert.Equal([11u], Tree.Ancestors(m, 10));
        Assert.Equal([2u, 3u], Tree.Subtree(m, 2).Order());
        Assert.Equal([10u, 11u], Tree.Subtree(m, 10).Order());
        Assert.True(Tree.IsWithin(m, 3, 2));
        Assert.False(Tree.IsWithin(m, 2, 3));
        Assert.Equal("Root / Gaming / AFK", Tree.ChannelPath(m, 3));
    }

    [Fact]
    public void RefusesImpossibleReparents()
    {
        var m = Chans(FakeEngine.Channels());
        Assert.False(Tree.CanReparent(m, 2, 3));
        Assert.False(Tree.CanReparent(m, 2, 2));
        Assert.False(Tree.CanReparent(m, 0, 1));
        Assert.True(Tree.CanReparent(m, 3, 0));
        Assert.False(Tree.CanReparent(m, 3, 2));
    }

    [Fact]
    public void MemberOrderPutsYourselfLast()
    {
        var list = FakeEngine.Users("Alex");
        var me = list.First(u => u.Name == "Alex").Session;
        var order = list.Order(Comparer<User>.Create(Tree.MemberOrder(me))).Select(u => u.Name).ToList();
        Assert.Equal("Alex", order[^1]);
        Assert.Equal(["Alice", "Bob", "Carol", "Dave", "Frank"], order[..^1]);
        Assert.Equal("Alex", list.Order(Comparer<User>.Create(Tree.MemberOrder(null))).First().Name);
    }
}

public class ClassicTests
{
    private static AppState State(uint selfIn)
    {
        var users = FakeEngine.Users("Zed");
        users[0] = users[0] with { Channel = selfIn };
        return Reducer.Reduce(new AppState(), Ev(new ServerEvent.Sync(new SyncSnapshot(
            1, "", Perm.All, FakeEngine.Config, FakeEngine.Channels(), users, 1))));
    }

    [Fact]
    public void AudienceIncludesHereLinkedAndListening()
    {
        Assert.Empty(Classic.Audience(State(1)));
        Assert.Equal(["Frank"], Classic.Audience(State(2)).Select(u => u.Name));
        // Music is linked to Gaming, where Frank is.
        Assert.Equal(["Frank"], Classic.Audience(State(4)).Select(u => u.Name));
        var s = State(1).WithUser(6, u => u with { Channel = 5, Listening = [1] });
        var closure = Classic.LinkClosure(s.Channels, 1);
        Assert.Equal(ClassicVia.Listening, Classic.Via(s.Users[6], 1, closure));
        Assert.Equal(["Frank"], Classic.Audience(s).Select(u => u.Name));
        Assert.Equal(["Frank"], Classic.Users(s).Select(u => u.Name));
    }

    [Fact]
    public void LinkClosureFollowsOneSidedLinks()
    {
        var m = Chans(FakeEngine.Channels());
        m = m.SetItem(4, m[4] with { Links = default });
        Assert.True(Classic.LinkClosure(m, 4).SetEquals([2u, 4u]));
    }
}
