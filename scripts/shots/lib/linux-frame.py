#!/usr/bin/env python3
"""Part of scripts/shots/linux.mjs (docs/screenshots.md): runs in the Linux
VM, where GdkPixbuf is (GNOME's own stack, nothing to install).

  python3 - <in.png> <out.png> [radius] [darken] < linux-frame.py

The app's `shot` (WindowShot.cs) renders the window's widget tree only: the
rounded corners come out transparent, but the squares outside them keep a
trace of the CSD shadow GTK clipped there (alpha 15-40), and the window has
no edge (GNOME draws it as part of the shadow, outside the window). This
makes the corners clean (antialiased, transparent outside the curve, the
colour inside taken from the window just inside it) and draws a 1 px frame
along the outline: the window's own colour, `darken` (default 0.16) darker,
as GNOME's light windows look on a light background.

`radius` is libadwaita's window corner radius in pixels (15 for GNOME 48 at
scale 1).
"""
import sys

import gi

gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GdkPixbuf, GLib  # noqa: E402


def coverage(x, y, inset, w, h, r):
    """How much of pixel (x, y) lies inside the w x h rectangle inset by
    `inset`, with corners of radius r (4x4 supersampled)."""
    n = 0
    left, top, right, bottom = inset, inset, w - inset, h - inset
    for sy in range(4):
        for sx in range(4):
            px, py = x + (sx + 0.5) / 4, y + (sy + 0.5) / 4
            if px < left or px > right or py < top or py > bottom:
                continue
            ox = left + r if px < left + r else right - r if px > right - r else px
            oy = top + r if py < top + r else bottom - r if py > bottom - r else py
            if (px - ox) ** 2 + (py - oy) ** 2 <= r * r:
                n += 1
    return n / 16.0


def main():
    src_path, out_path = sys.argv[1], sys.argv[2]
    radius = int(sys.argv[3]) if len(sys.argv) > 3 else 15
    darken = float(sys.argv[4]) if len(sys.argv) > 4 else 0.16
    pb = GdkPixbuf.Pixbuf.new_from_file(src_path)
    if not pb.get_has_alpha():
        pb = pb.add_alpha(False, 0, 0, 0)
    w, h, stride, nc = pb.get_width(), pb.get_height(), pb.get_rowstride(), pb.get_n_channels()
    src = pb.get_pixels()
    px = bytearray(src)
    m = radius + 1  # the band where the corners and the frame live

    def edge_pixels():
        for y in range(h):
            if y < m or y >= h - m:
                yield from ((x, y) for x in range(w))
            else:
                yield from ((x, y) for x in list(range(m)) + list(range(w - m, w)))

    for x, y in edge_pixels():
        outer = coverage(x, y, 0, w, h, radius)
        inner = coverage(x, y, 1, w, h, radius - 1)
        if outer >= 1 and inner >= 1:
            continue
        i = y * stride + x * nc
        if outer <= 0:
            px[i:i + 4] = b"\0\0\0\0"
            continue
        # The colour: the window's just inside the curve (the pixel itself on a
        # straight edge; a point a bit further in at a corner).
        sx, sy = x, y
        in_corner_x = x < radius or x >= w - radius
        in_corner_y = y < radius or y >= h - radius
        if in_corner_x and in_corner_y:
            sx = min(max(x, 1 + radius // 2), w - 2 - radius // 2)
            sy = min(max(y, 1 + radius // 2), h - 2 - radius // 2)
        j = sy * stride + sx * nc
        edge = (outer - inner) / outer
        for k in range(3):
            px[i + k] = round(src[j + k] * (1 - darken * edge))
        px[i + 3] = round(255 * outer)

    out = GdkPixbuf.Pixbuf.new_from_bytes(GLib.Bytes.new(bytes(px)), GdkPixbuf.Colorspace.RGB, True, 8, w, h, stride)
    out.savev(out_path, "png", [], [])
    print(f"framed w={w} h={h} radius={radius}")


main()
