// The entry point: an AdwApplication run with Gir.Core's GLib
// SynchronizationContext (GLib.Internal.MainLoopSynchronizationContext,
// posting through g_idle), so SynchronizationContext.Current is the main loop
// for everything the app builds in activate: RealScheduler and
// AppServices.After, the live engine's event delivery, TestModeIO and
// View's coalesced refresh all post to it unchanged.

// The app runs on Linux only (Neo.Platform.Linux's services are marked so).
[assembly: System.Runtime.Versioning.SupportedOSPlatform("linux")]

namespace Neo.Linux.App;

public static class Program
{
    public const string AppId = "org.thenets.MumbleNeo";

    public static int Main(string[] args)
    {
        AppDomain.CurrentDomain.UnhandledException += (_, e) => Log.Error("unhandled (domain)", e.ExceptionObject as Exception);
        TaskScheduler.UnobservedTaskException += (_, e) => Log.Error("unobserved task", e.Exception);
        var launch = LaunchOptions.Current();
        // Unique, so notification clicks reach it; test and demo runs NonUnique (AppInstance).
        var unique = AppInstance.Unique(launch.Test is not null, launch.Fake is not null, LaunchOptions.Value("NEO_TEST_NOTIFY"));
        var app = Adw.Application.New(AppId, AppInstance.Flags(unique));
        var neo = new NeoApp(app, launch, () => LinuxPlatform.Services(launch));
        app.OnActivate += (_, _) => neo.Activate();
        app.OnShutdown += (_, _) => neo.Shutdown();
        // No command-line options of its own: configuration is the environment (LaunchOptions).
        return app.RunWithSynchronizationContext(null);
    }
}
