// Test mode's screenshots (the Windows WindowShot.cs): the main window drawn
// by GTK itself, no compositor involved. The window's widget tree is
// snapshotted (GtkWidgetPaintable: the render nodes it draws now), rendered
// by the window's own GSK renderer into a texture (GskRenderer.RenderTexture),
// and saved as a PNG (GdkTexture.SaveToPng). AdwDialogs are drawn inside the
// window, so they are in it.
//
// Popovers (menus) are surfaces of their own (xdg_popup), outside the
// window's render nodes: "with popovers" draws each open one over the window
// at its place, from its GdkPopup position (relative to the parent surface)
// and the two surfaces' transforms (the window's CSD shadow margin).

namespace Neo.Linux.App;

public static class WindowShot
{
    /// <summary>The error when the window has no render nodes yet (rebuilt, not drawn since): worth a retry.</summary>
    public const string NothingDrawn = "nothing drawn";

    /// <summary>The PNG of the window (and its open popovers, if asked): (width, height, bytes, layers) or an error.</summary>
    public static (int Width, int Height, long Bytes, int Layers, string? Error) Save(Gtk.Window window, string path, bool withPopovers)
    {
        var width = window.GetWidth();
        var height = window.GetHeight();
        if (width <= 0 || height <= 0 || !window.GetMapped()) return (0, 0, 0, 0, "the window is not on screen");
        // Each GObject wrapper disposed here: one left to the GC while GTK still
        // holds the object makes Gir.Core warn (and leaks a toggle reference).
        using var snap = Gtk.Snapshot.New();
        using var windowPaint = Gtk.WidgetPaintable.New(window);
        windowPaint.Snapshot(snap, width, height);
        var layers = 0;
        if (withPopovers)
        {
            window.GetSurfaceTransform(out var wx, out var wy);
            foreach (var p in OpenPopovers(window))
            {
                if (p.GetSurface() is not Gdk.Popup popup) continue;
                p.GetSurfaceTransform(out var px, out var py);
                var x = popup.GetPositionX() + px - wx;
                var y = popup.GetPositionY() + py - wy;
                // A popover's own paintable comes out empty (it is a native:
                // its render node is its surface's, not kept on the widget), so
                // its children are drawn instead: the "contents" box (the
                // background and the menu) and the arrow, each at its place in it.
                var drawn = false;
                for (var c = p.GetFirstChild(); c is not null; c = c.GetNextSibling())
                {
                    if (!c.GetMapped() || !c.ComputeBounds(p, out var b)) continue;
                    using var part = Gtk.Snapshot.New();
                    using var paint = Gtk.WidgetPaintable.New(c);
                    paint.Snapshot(part, c.GetWidth(), c.GetHeight());
                    if (part.ToNode() is not { } partNode) continue;
                    snap.Save();
                    snap.Translate(new Graphene.Point { X = (float)(x + b.GetX()), Y = (float)(y + b.GetY()) });
                    snap.AppendNode(partNode);
                    snap.Restore();
                    drawn = true;
                }
                if (drawn) layers++;
            }
        }
        if (snap.ToNode() is not { } node) return (0, 0, 0, 0, NothingDrawn);
        var renderer = window.GetRenderer();
        if (renderer is null) return (0, 0, 0, 0, "no renderer");
        using var texture = renderer.RenderTexture(node, Graphene.Rect.Alloc().Init(0, 0, width, height));
        var dir = Path.GetDirectoryName(Path.GetFullPath(path));
        if (dir is not null) Directory.CreateDirectory(dir);
        if (!texture.SaveToPng(path)) return (0, 0, 0, 0, $"cannot write {path}");
        return (texture.GetWidth(), texture.GetHeight(), new FileInfo(path).Length, layers, null);
    }

    /// <summary>The PNG of one widget as drawn now (the camera grid): (width, height, bytes) or an error.</summary>
    public static (int Width, int Height, long Bytes, string? Error) SaveWidget(Gtk.Widget widget, string path)
    {
        var width = widget.GetWidth();
        var height = widget.GetHeight();
        if (width <= 0 || height <= 0 || !widget.GetMapped()) return (0, 0, 0, "the widget is not on screen");
        using var snap = Gtk.Snapshot.New();
        using var paint = Gtk.WidgetPaintable.New(widget);
        paint.Snapshot(snap, width, height);
        if (snap.ToNode() is not { } node) return (0, 0, 0, NothingDrawn);
        if (widget.GetRoot() is not Gtk.Window window || window.GetRenderer() is not { } renderer) return (0, 0, 0, "no renderer");
        using var texture = renderer.RenderTexture(node, Graphene.Rect.Alloc().Init(0, 0, width, height));
        var dir = Path.GetDirectoryName(Path.GetFullPath(path));
        if (dir is not null) Directory.CreateDirectory(dir);
        if (!texture.SaveToPng(path)) return (0, 0, 0, $"cannot write {path}");
        return (texture.GetWidth(), texture.GetHeight(), new FileInfo(path).Length, null);
    }

    /// <summary>The popovers shown now, anywhere in the window's widget tree (depth first, so a nested one comes after its parent).</summary>
    public static List<Gtk.Popover> OpenPopovers(Gtk.Widget root)
    {
        var found = new List<Gtk.Popover>();
        foreach (var w in Tree(root))
        {
            if (w is Gtk.Popover p && p.GetMapped()) found.Add(p);
        }
        return found;
    }

    /// <summary>Every widget under root (root first), popovers and dialogs included: they are children in the tree.</summary>
    public static IEnumerable<Gtk.Widget> Tree(Gtk.Widget root)
    {
        var stack = new Stack<Gtk.Widget>();
        stack.Push(root);
        while (stack.Count > 0)
        {
            var w = stack.Pop();
            yield return w;
            var kids = new List<Gtk.Widget>();
            for (var c = w.GetFirstChild(); c is not null; c = c.GetNextSibling()) kids.Add(c);
            for (var i = kids.Count - 1; i >= 0; i--) stack.Push(kids[i]);
        }
    }

    /// <summary>The texts a widget shows (labels, button labels), in tree order.</summary>
    public static IEnumerable<string> Texts(Gtk.Widget root)
    {
        foreach (var w in Tree(root))
        {
            switch (w)
            {
                case Gtk.Label l when l.GetText() is { Length: > 0 } t: yield return t; break;
                case Gtk.Button b when b.GetLabel() is { Length: > 0 } t: yield return t; break;
                case Adw.ButtonContent bc when bc.GetLabel() is { Length: > 0 } t: yield return t; break;
            }
        }
    }
}
