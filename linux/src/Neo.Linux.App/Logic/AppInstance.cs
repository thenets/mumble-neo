// Whether this process registers as the app's single instance on the session
// bus. Unique is what a desktop app wants, and what a notification click
// needs: gnome-shell (and the Notification portal) activate a click with
// org.freedesktop.Application.ActivateAction on the app id's bus name, so a
// process that does not own org.thenets.MumbleNeo never hears the click
// (the app was NonUnique for every run, and clicks went nowhere). A second
// launch of a unique app hands its activation to the running one, which
// brings its window forward (NeoApp.Activate).
//
// Test and demo runs start several instances at once (the e2e's app and its
// second, notifying instance; the fake scenarios): those stay NonUnique,
// except the test instance that posts real notifications (NEO_TEST_NOTIFY=post),
// which needs the clicks. Pure: tested on any OS.

namespace Neo.Linux.App;

public static class AppInstance
{
    public static bool Unique(bool testMode, bool fake, string? testNotify) => !(testMode || fake) || (testMode && testNotify == "post");

    public static Gio.ApplicationFlags Flags(bool unique) => unique ? Gio.ApplicationFlags.DefaultFlags : Gio.ApplicationFlags.NonUnique;
}
