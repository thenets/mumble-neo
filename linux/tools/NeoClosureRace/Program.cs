// The gate's SIGABRT, reproduced: GLib-GObject:ERROR:gsignal.c:
// invalid_closure_notify: assertion failed: (handler != NULL), from the .NET
// finalizer thread.
//
// Gir.Core 0.8.1 (and 0.9.0-preview.1) keeps a widget's signal closures in
// its ObjectHandle. When a widget GTK no longer holds (a list row removed, a
// menu's button) is collected, the finalizer thread releases the handle,
// which posts the last unref to the main loop (ToggleRegistration.
// RemoveToggleRef through MainContext.Invoke): the main thread disposes the
// widget and destroys its signal handlers. On the finalizer thread, at the
// same time, each closure's handle is released with g_closure_invalidate,
// whose invalidate notifier looks the handler up: when the main thread has
// just removed it, GLib asserts and aborts. The two threads overlap more
// under load, which is why only the full gate saw it.
//
//   NeoClosureRace [seconds] [plain|release]
//
// plain: each main-loop turn makes buttons with a clicked handler, parents
// them, then removes them and drops them; a GC every few turns, with the
// finalizers running beside the main loop. It aborts (exit 134) within
// seconds to a minute on the VM. release: the same, each dropped widget
// handed to GirLifetime.Release first (the app's workaround); it must run to
// the end and exit 0.

using Neo.Linux.App;

var seconds = args.Length > 0 && int.TryParse(args[0], out var s) ? s : 60;
var release = args.Length > 1 && args[1] == "release";
var app = Gtk.Application.New("org.thenets.NeoClosureRace", Gio.ApplicationFlags.NonUnique);
var turns = 0;
var made = 0L;
app.OnActivate += (_, _) =>
{
    app.Hold();
    var box = Gtk.Box.New(Gtk.Orientation.Vertical, 0);
    var end = DateTime.UtcNow.AddSeconds(seconds);
    GLib.Functions.IdleAdd(GLib.Constants.PRIORITY_DEFAULT_IDLE, () =>
    {
        var buttons = new List<Gtk.Button>();
        for (var i = 0; i < 300; i++)
        {
            var b = Gtk.Button.NewWithLabel($"b{i}");
            var n = i;
            b.OnClicked += (_, _) => Console.WriteLine(n);
            var g = Gtk.GestureClick.New();
            g.OnPressed += (_, _) => Console.WriteLine(n);
            b.AddController(g);
            box.Append(b);
            buttons.Add(b);
        }
        foreach (var b in buttons)
        {
            box.Remove(b);
            if (release) GirLifetime.Release(b);
        }
        made += buttons.Count;
        if (++turns % 5 == 0) GC.Collect(); // finalizers run on their own thread, beside the main loop
        if (DateTime.UtcNow < end) return true;
        Console.WriteLine($"done: {turns} turns, {made} buttons, mode {(release ? "release" : "plain")}");
        app.Release();
        return false;
    });
};
return app.RunWithSynchronizationContext(null);
