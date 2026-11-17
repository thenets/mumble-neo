// A workaround for a race in Gir.Core 0.8.1 (and 0.9.0-preview.1) that
// aborts the app: "GLib-GObject:ERROR:gsignal.c: invalid_closure_notify:
// assertion failed: (handler != NULL)", from the .NET finalizer thread.
//
// Gir.Core keeps a widget's signal closures in its ObjectHandle. When a
// widget GTK no longer holds (a removed list row, a closed menu's buttons, a
// gesture controller) is garbage collected, the finalizer thread releases the
// ObjectHandle, which posts the last unref to the main loop
// (ToggleRegistration.RemoveToggleRef through g_main_context_invoke): the
// main thread then disposes the widget and destroys its signal handlers. At
// the same time the finalizer thread releases each closure's handle with
// g_closure_invalidate, whose notifier looks its handler up and asserts it is
// still there. When the main thread removed it in between, GLib aborts. The
// threads overlap more under load: the full gate hit it, solo runs did not.
// linux/tools/NeoClosureRace reproduces it in seconds.
//
// Release disposes the wrappers of a widget that is being dropped, of every
// widget under it and of their event controllers, on the main thread. The
// last unref then runs at once, here (g_main_context_invoke calls straight
// through on the thread that owns the context): GTK destroys the handlers
// and their invalidate notifiers now, and when the GC later releases the
// closures, g_closure_invalidate has nothing left to race with.
//
// Only for widgets nothing will use again: a disposed wrapper throws when
// touched.

namespace Neo.Linux.App;

public static class GirLifetime
{
    /// <summary>Dispose the wrappers of a dropped widget, its subtree and their controllers (on the main thread).</summary>
    public static void Release(Gtk.Widget root)
    {
        var all = new List<GObject.Object>();
        try
        {
            Collect(root, all);
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"mumble-neo: releasing widgets: {e.Message}");
        }
        foreach (var o in all)
        {
            try
            {
                o.Dispose();
            }
            catch (Exception e) when (e is ObjectDisposedException or InvalidOperationException)
            {
            }
        }
    }

    /// <summary>Remove every child of a box and release them.</summary>
    public static void Clear(Gtk.Box box)
    {
        while (box.GetFirstChild() is { } c)
        {
            box.Remove(c);
            Release(c);
        }
    }

    /// <summary>Remove a list's rows (only its rows: popovers are children too) and release them.</summary>
    public static void RemoveRows(Gtk.ListBox list)
    {
        while (list.GetRowAtIndex(0) is { } row)
        {
            list.Remove(row);
            Release(row);
        }
    }

    private static void Collect(Gtk.Widget w, List<GObject.Object> all)
    {
        all.Add(w);
        var controllers = w.ObserveControllers();
        var n = controllers.GetNItems();
        for (uint i = 0; i < n; i++)
        {
            if (controllers.GetObject(i) is { } c) all.Add(c);
        }
        if (controllers is GObject.Object model) all.Add(model);
        for (var c = w.GetFirstChild(); c is not null; c = c.GetNextSibling()) Collect(c, all);
    }
}
