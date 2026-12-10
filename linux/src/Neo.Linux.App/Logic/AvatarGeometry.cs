// The avatar's layout (AvatarView): the square the view takes, the picture
// inside it and the speaking ring around the picture. The picture is a
// Gtk.Picture laid over the ring's drawing area; it must be held inside the
// ring by its margins, or GTK gives it the whole square and it covers the
// ring.

namespace Neo.Linux.App;

public static class AvatarGeometry
{
    /// <summary>The ring's stroke width, and its gap from the picture's edge.</summary>
    public const double RingWidth = 2, RingGap = 2;

    /// <summary>The square the view takes for an avatar of <paramref name="size"/> px: room for the ring.</summary>
    public static int Outer(int size) => size + 6;

    /// <summary>The picture's margin on each side inside that square.</summary>
    public static int PictureMargin(int size) => (Outer(size) - size) / 2;

    /// <summary>The radius of the ring's centre line.</summary>
    public static double RingRadius(int size) => size / 2.0 + RingGap;
}
