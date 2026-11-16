// A user's connection details and statistics: a port of
// macos/Sources/NeoKit/Info/UserInfo.swift (web UserInfoDialog.tsx):
// UserStatsGet every 2 s while the dialog is open. The answers are also kept
// as a short history, so the dialog can chart ping, loss and bandwidth over
// the last two minutes.

namespace Neo.Core;

/// <summary>One poll, reduced to what the charts plot.</summary>
public sealed record UserStatsSample(
    /// <summary>Seconds since the dialog opened.</summary>
    double T,
    /// <summary>Round trip as their client measured it, ms.</summary>
    double? PingMs,
    /// <summary>Round trip as the server's QUIC stack measured it, ms.</summary>
    double? ServerPingMs,
    /// <summary>Loss over the interval since the previous poll, percent: what their client lost of what was sent to it.</summary>
    double? LossToClient,
    /// <summary>What the server lost of theirs, percent.</summary>
    double? LossToServer,
    /// <summary>Their voice bandwidth, kbit/s.</summary>
    double Kbps)
{
    public double Id => T;
}

/// <summary>
/// The last Capacity polls, with loss computed per interval from the
/// cumulative counters (a counter that went down, after a reconnect, starts
/// over). Swift's mutating struct: Add changes it in place.
/// </summary>
public sealed record UserStatsHistory(int Capacity = 60)
{
    public ValueList<UserStatsSample> Samples { get; private set; }
    private UserStats? _last;

    public void Add(UserStats s, double t)
    {
        static double? Loss(uint? recv, uint? lost, uint? recv0, uint? lost0)
        {
            if (recv is not { } r || lost is not { } l) return null;
            if (recv0 is not { } r0 || lost0 is not { } l0 || r < r0 || l < l0) return null;
            double dr = r - r0, dl = l - l0;
            return dr + dl > 0 ? dl / (dr + dl) * 100 : null;
        }
        var c = s.FromClient;
        var srv = s.FromServer;
        var sample = new UserStatsSample(
            t,
            c is not null ? c.RttMs : null,
            srv is { QuicRttUs: > 0 } ? srv.QuicRttUs / 1000.0 : null,
            Loss(c?.DgramRecv, c?.DgramLost, _last?.FromClient?.DgramRecv, _last?.FromClient?.DgramLost),
            Loss(srv?.DgramRecv, srv?.DgramLost, _last?.FromServer?.DgramRecv, _last?.FromServer?.DgramLost),
            s.Bandwidth / 1000.0);
        _last = s;
        var list = Samples.Add(sample);
        if (list.Count > Capacity) list = list.RemoveRange(0, list.Count - Capacity);
        Samples = list;
    }
}

public sealed class UserInfoModel : ObservableObject
{
    /// <summary>How often the dialog asks (web REFRESH_MS).</summary>
    public const double RefreshMs = 2000;

    private readonly AppModel _model;
    private readonly double _opened;
    private UserStats? _stats;
    private string? _error;

    public UserInfoModel(AppModel model, uint session)
    {
        _model = model;
        Session = session;
        Name = model.State.Users.Get(session)?.Name ?? $"session {session}";
        _opened = Reducer.Now();
    }

    public uint Session { get; }

    /// <summary>The name when the dialog opened (kept after the user leaves).</summary>
    public string Name { get; }

    public UserStats? Stats { get => _stats; private set => Set(ref _stats, value); }
    public string? Error { get => _error; private set => Set(ref _error, value); }

    /// <summary>The polls so far (mutated in place; a change raises PropertyChanged("History")).</summary>
    public UserStatsHistory History { get; } = new();

    public User? User => _model.State.Users.Get(Session);

    /// <summary>One UserStatsGet; nothing while the user is gone.</summary>
    public async Task RefreshAsync()
    {
        if (!_model.State.Users.ContainsKey(Session)) return;
        switch (await _model.Engine.SendAsync(new ClientCommand.UserStatsGet(Session)))
        {
            case CommandResult.Success { Reply: CommandReply.UserStats us }:
                Stats = us.Stats;
                Error = null;
                History.Add(us.Stats, (Reducer.Now() - _opened) / 1000);
                OnPropertyChanged(nameof(History));
                break;
            case CommandResult.Success:
                Error = "Loading statistics: unexpected reply.";
                break;
            case CommandResult.Failure f:
                Error = AppModel.Describe(f.Error, "Loading statistics");
                break;
        }
    }

    /// <summary>Poll until cancelled (while the dialog is open).</summary>
    public async Task PollAsync(CancellationToken cancel)
    {
        while (!cancel.IsCancellationRequested)
        {
            await RefreshAsync();
            try
            {
                await Task.Delay(TimeSpan.FromMilliseconds(RefreshMs), cancel);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }

    /// <summary>The state tags under the title (web: "server muted", …).</summary>
    public static List<string> Flags(User u) => new[]
    {
        u.Mute ? "server muted" : null,
        u.Deaf ? "server deafened" : null,
        u.Suppress ? "suppressed" : null,
        u.SelfMute ? "self muted" : null,
        u.SelfDeaf ? "self deafened" : null,
        u.PrioritySpeaker ? "priority speaker" : null,
        u.Recording ? "recording" : null,
    }.OfType<string>().ToList();

    private static string? NonEmpty(string s) => s.Length == 0 ? null : s;

    /// <summary>The Identity section.</summary>
    public static List<InfoRow> IdentityRows(UserStats s, User? user)
    {
        var rows = new List<InfoRow>
        {
            new("Registered", s.Registered ? "yes" + (user?.UserId is { } id ? $" (#{id})" : "") : "no"),
            new("Fingerprint", s.Fingerprint.Length == 0 ? "–" : s.Fingerprint, Copyable: s.Fingerprint.Length > 0),
            new("Client", NonEmpty(string.Join(" ", new[] { s.ClientName, s.ClientVersion }.Where(x => x.Length > 0))) ?? "–"),
            new("OS", NonEmpty(s.Os) ?? "–"),
        };
        if (s.Transport is { } t)
        {
            rows.Add(new InfoRow("Transport", t switch
            {
                SessionTransport.Quic => "QUIC (WebTransport)",
                SessionTransport.Relay => "WebSocket relay",
                _ => "classic Mumble (bridged)",
            }));
        }
        if (s.Address is { Length: > 0 } a) rows.Add(new InfoRow("Address", a, Copyable: true));
        return rows;
    }

    /// <summary>The Connection section.</summary>
    public static List<InfoRow> ConnectionRows(UserStats s) =>
    [
        new("Online", InfoFormat.Duration(s.OnlineSecs)),
        new("Idle", InfoFormat.Duration(s.IdleSecs)),
        new("Bandwidth", s.Bandwidth > 0 ? InfoFormat.F1(s.Bandwidth / 1000.0) + " kbit/s" : "–"),
    ];

    /// <summary>The voice packet table: measure, to them, to the server (web PingRows).</summary>
    public static List<(string Measure, string ToClient, string ToServer)> PacketRows(UserStats s)
    {
        const string dash = "–";
        var c = s.FromClient;
        var srv = s.FromServer;
        return
        [
            ("Received", c is null ? dash : InfoFormat.Count(c.DgramRecv), srv is null ? dash : InfoFormat.Count(srv.DgramRecv)),
            (
                "Lost",
                c is null ? dash : $"{InfoFormat.Count(c.DgramLost)} ({InfoFormat.LossPercent(c.DgramRecv, c.DgramLost)})",
                srv is null ? dash : $"{InfoFormat.Count(srv.DgramLost)} ({InfoFormat.LossPercent(srv.DgramRecv, srv.DgramLost)})"
            ),
            ("Late", c is null ? dash : InfoFormat.Count(c.DgramLate), dash),
            ("Reordered", c is null ? dash : InfoFormat.Count(c.DgramReordered), dash),
            (
                "Ping",
                c is null ? dash : $"{InfoFormat.F1(c.RttMs)} ms ± {InfoFormat.F1(c.RttVarMs)}",
                srv is null ? dash : $"{InfoFormat.F1(srv.QuicRttUs / 1000.0)} ms"
            ),
        ];
    }
}
