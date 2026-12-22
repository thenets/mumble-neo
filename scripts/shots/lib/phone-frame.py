#!/usr/bin/env python3
"""Joins two simulator recordings into the README's animation (ios-hero.mjs).

    phone-frame.py OUT_DIR HOME.mov CHAT.mov

Writes OUT_DIR/hero.webp (both clips, five seconds each, cross-faded and
looping, in a drawn phone frame on a transparent ground) and
OUT_DIR/hero-still.png (its first frame). Needs ffmpeg and Pillow.
"""
import subprocess
import sys

from PIL import Image, ImageDraw

W, H = 480, 1044  # the screen
PAD, RADIUS = 14, 70  # the frame around it, the screen's corners
FPS, SECONDS, FADE = 12, 5, 5  # FADE in frames


def rounded(size, box, radius, fill):
    k = 4  # drawn larger, then scaled down, for smooth corners
    im = Image.new("RGBA", (size[0] * k, size[1] * k))
    ImageDraw.Draw(im).rounded_rectangle([v * k for v in box], radius * k, fill=fill)
    return im.resize(size, Image.LANCZOS)


def frames(path):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-vf", f"fps={FPS},scale={W}:{H}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        check=True, capture_output=True).stdout
    size = W * H * 3
    out = [Image.frombytes("RGB", (W, H), raw[i:i + size]) for i in range(0, len(raw) - size + 1, size)]
    if len(out) < FPS:
        sys.exit(f"phone-frame: only {len(out)} frames in {path}: nothing moved while it was recorded")
    want = FPS * SECONDS
    return (out + [out[-1]] * want)[:want]


def fade(a, b):
    return [Image.blend(a, b, (i + 1) / (FADE + 1)) for i in range(FADE)]


out_dir, home, chat = sys.argv[1], frames(sys.argv[2]), frames(sys.argv[3])
size = (W + 2 * PAD, H + 2 * PAD)
body = rounded(size, (0, 0, size[0] - 1, size[1] - 1), RADIUS + PAD, (74, 78, 88, 255))
body.alpha_composite(rounded(size, (3, 3, size[0] - 4, size[1] - 4), RADIUS + PAD - 3, (8, 9, 12, 255)))
mask = rounded((W, H), (0, 0, W - 1, H - 1), RADIUS, (255, 255, 255, 255)).getchannel("A")
island = rounded((W, H), (W // 2 - 56, 22, W // 2 + 56, 55), 16, (0, 0, 0, 255))

shots = []
for screen in home + fade(home[-1], chat[0]) + chat + fade(chat[-1], home[0]):
    screen = screen.convert("RGBA")
    screen.alpha_composite(island)
    shot = body.copy()
    shot.paste(screen, (PAD, PAD), mask)
    shots.append(shot)
shots[0].save(f"{out_dir}/hero-still.png", optimize=True)
shots[0].save(f"{out_dir}/hero.webp", save_all=True, append_images=shots[1:], duration=1000 // FPS, loop=0, quality=82, method=4)
