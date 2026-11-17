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
// linux/tools/NeoClosureRace reproduces it in under a minute.
//
// Release disconnects, on the main thread, every handler Gir.Core connected
// on a dropped widget, on every widget under it and on their event
// controllers (g_signal_handlers_disconnect_matched on each closure the
// wrapper holds). Disconnecting removes the closure's invalidate notifier,
// so when the GC later releases the closures, g_closure_invalidate has no
// handler to look up and nothing to race with; and nothing native can call
// into a collected closure any more. The wrappers themselves are left to
// the GC as usual (disposing them early let GTK, which may still hold the
// widget for a moment, run a closure whose delegate was gone).
//
// It reads Gir.Core's private ObjectHandle.closures; when a Gir.Core version
// renames it, Release says so once and does nothing.

using System.Reflection;
using System.Runtime.InteropServices;

namespace Neo.Linux.App;

public static class GirLifetime
{
    private const int SignalMatchClosure = 1 << 2; // G_SIGNAL_MATCH_CLOSURE

    private static readonly FieldInfo? ClosuresField =
        typeof(GObject.Internal.ObjectHandle).GetField("closures", BindingFlags.NonPublic | BindingFlags.Instance);

    private static bool _warned;

    /// <summary>Disconnect the handlers Gir.Core connected on a dropped widget, its subtree and their controllers (on the main thread).</summary>
    public static void Release(Gtk.Widget root)
    {
        if (ClosuresField is null)
        {
            if (!_warned) Console.Error.WriteLine("mumble-neo: GirLifetime: Gir.Core's ObjectHandle has no closures field; dropped widgets keep their handlers");
            _warned = true;
            return;
        }
        var all = new List<GObject.Object>();
        try
        {
            Collect(root, all);
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"mumble-neo: releasing widgets: {e.Message}");
        }
        foreach (var o in all) Disconnect(o);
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

    private static void Disconnect(GObject.Object o)
    {
        try
        {
            var handle = o.Handle;
            if (handle.IsInvalid || handle.IsClosed || ClosuresField!.GetValue(handle) is not Dictionary<Delegate, GObject.Closure> closures) return;
            var instance = handle.DangerousGetHandle();
            foreach (var c in closures.Values)
            {
                g_signal_handlers_disconnect_matched(instance, SignalMatchClosure, 0, 0, c.Handle.DangerousGetHandle(), 0, 0);
            }
        }
        catch (Exception e) when (e is ObjectDisposedException or InvalidOperationException)
        {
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
        for (var c = w.GetFirstChild(); c is not null; c = c.GetNextSibling()) Collect(c, all);
    }

    [DllImport("libgobject-2.0.so.0")]
    private static extern uint g_signal_handlers_disconnect_matched(nint instance, int mask, uint signalId, uint detail, nint closure, nint func, nint data);
}
