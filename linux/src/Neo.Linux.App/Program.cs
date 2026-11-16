namespace Neo.Linux.App;

/// <summary>Entry point (placeholder until the shell lands).</summary>
public static class Program
{
    public static int Main(string[] args)
    {
        var app = Adw.Application.New("org.thenets.MumbleNeo", Gio.ApplicationFlags.NonUnique);
        app.OnActivate += (_, _) =>
        {
            var win = Adw.ApplicationWindow.New(app);
            win.Title = "Mumble Neo";
            win.Present();
        };
        return app.RunWithSynchronizationContext(args);
    }
}
