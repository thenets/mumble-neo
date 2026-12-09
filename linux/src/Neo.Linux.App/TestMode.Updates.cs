// Test mode for self-update (Updates.cs), for the VM check of an AppImage
// update against a local site (docs/linux.md "Updates"). The updater is off
// in test mode unless NEO_UPDATER=1; the bar's buttons are pressed with `press`.
//
//   update                  what the updater and its bar say
//   update check            "Check now"
//
//   neotest update on=0|1 install=AppImage|Flatpak|Other running=<build> phase=<UpdatePhase>
//                  version=<v|-> build=<n> staged=<build|-> pending=0|1 bar=<text|->

using Neo.Update;

namespace Neo.Linux.App;

public sealed partial class TestMode
{
    partial void RegisterUpdates()
    {
        Command("update", arg =>
        {
            if (arg == "check") _host.Updates?.CheckNow();
            else if (arg.Length > 0)
            {
                Error("usage: update [check]");
                return;
            }
            ReportUpdate();
        });
    }

    private void ReportUpdate()
    {
        var ui = _host.Updates;
        var u = ui?.Updater;
        var st = u?.Status ?? UpdateStatus.Initial;
        Say("update", ("on", u is null ? "0" : "1"), ("install", ui?.Install.Kind.ToString() ?? "-"),
            ("running", AppBuild.Current.Build.ToString()), ("phase", st.Phase.ToString()), ("version", st.Version ?? "-"),
            ("build", st.Build.ToString()), ("staged", u?.Staged?.Build.ToString() ?? "-"), ("pending", u?.RestartPending == true ? "1" : "0"),
            ("bar", ui?.BannerText is { Length: > 0 } b ? b : "-"));
    }
}
