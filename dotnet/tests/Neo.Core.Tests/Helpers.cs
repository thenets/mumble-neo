using Neo.Core;

namespace Neo.Core.Tests;

internal static class H
{
    public static ValueMap<uint, Channel> Chans(IEnumerable<Channel> list) => list.ToValueMap(c => c.Id, c => c);

    public static ValueMap<uint, User> Users(IEnumerable<User> list) => list.ToValueMap(u => u.Session, u => u);

    public static AppState Synced(AppState? state = null, string welcome = "Hi", ulong version = 10) =>
        Reducer.Reduce(
            state ?? new AppState(),
            new AppAction.Event(new ServerEvent.Sync(new SyncSnapshot(
                1, welcome, Perm.All, FakeEngine.Config, FakeEngine.Channels(), FakeEngine.Users("Zed"), version))));

    public static AppAction Ev(ServerEvent e) => new AppAction.Event(e);

    /// <summary>A user changed in place in a state (Swift's s.users[k]?.x = y).</summary>
    public static AppState WithUser(this AppState s, uint session, Func<User, User> edit) =>
        s with { Users = s.Users.SetItem(session, edit(s.Users[session])) };
}
