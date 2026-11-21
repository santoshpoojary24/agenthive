#!/usr/bin/env python3
"""Draws the AgentHive icon (a hexagon on a teal tile) and writes the sizes the installers and the tray need.

Run from the desktop folder:  python3 scripts/make-icons.py      (needs Pillow)
Writes build/icon.png, build/icon.ico, build/icon.icns and resources/icons/tray*.png
"""
import os
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TEAL = (47, 184, 162, 255)
DARK = (10, 22, 30, 255)
WHITE = (255, 255, 255, 255)


def hexagon(cx, cy, r, rot=30):
    import math
    return [(cx + r * math.cos(math.radians(rot + 60 * i)), cy + r * math.sin(math.radians(rot + 60 * i))) for i in range(6)]


def tile(size):
    s = size * 4  # draw large, then shrink for smooth edges
    im = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=int(s * 0.22), fill=TEAL)
    c = s / 2
    d.polygon(hexagon(c, c, s * 0.30), outline=DARK, width=int(s * 0.045))
    d.polygon(hexagon(c, c, s * 0.12), fill=DARK)
    return im.resize((size, size), Image.LANCZOS)


def tray(size, dark_glyph):
    s = size * 4
    im = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    col = (20, 20, 20, 255) if dark_glyph else WHITE
    c = s / 2
    d.polygon(hexagon(c, c, s * 0.42), outline=col, width=int(s * 0.09))
    d.polygon(hexagon(c, c, s * 0.15), fill=col)
    return im.resize((size, size), Image.LANCZOS)


os.makedirs(os.path.join(ROOT, 'build'), exist_ok=True)
os.makedirs(os.path.join(ROOT, 'resources', 'icons'), exist_ok=True)
big = tile(1024)
big.save(os.path.join(ROOT, 'build', 'icon.png'))
big.save(os.path.join(ROOT, 'build', 'icon.ico'), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
big.save(os.path.join(ROOT, 'build', 'icon.icns'))
tile(256).save(os.path.join(ROOT, 'resources', 'icons', 'window.png'))
# Tray: white glyph for dark panels (Windows, most Linux panels), dark glyph for the macOS menu bar template image.
tray(32, False).save(os.path.join(ROOT, 'resources', 'icons', 'tray.png'))
tray(64, False).save(os.path.join(ROOT, 'resources', 'icons', 'tray@2x.png'))
tray(32, True).save(os.path.join(ROOT, 'resources', 'icons', 'trayTemplate.png'))
tray(64, True).save(os.path.join(ROOT, 'resources', 'icons', 'trayTemplate@2x.png'))
print('icons written')
