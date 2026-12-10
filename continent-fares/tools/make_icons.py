"""Draws the toolbar icon (a white paper plane on a blue rounded square).

Writes icons/icon16.png, icon32.png, icon48.png and icon128.png using only
the Python standard library.

Run:  python make_icons.py
"""

import pathlib
import struct
import zlib

OUT = pathlib.Path(__file__).parent.parent / "icons"
BLUE = (37, 99, 235)
WHITE = (255, 255, 255)
CORNER = 0.22
PLANE = [(0.16, 0.47), (0.84, 0.18), (0.60, 0.84), (0.46, 0.58)]
SAMPLES = 4  # sub-pixel samples per axis, for smooth edges


def in_rounded_square(x, y):
    dx = max(CORNER - x, 0, x - (1 - CORNER))
    dy = max(CORNER - y, 0, y - (1 - CORNER))
    return dx * dx + dy * dy <= CORNER * CORNER


def in_polygon(x, y, points):
    inside = False
    for (x1, y1), (x2, y2) in zip(points, points[1:] + points[:1]):
        if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
            inside = not inside
    return inside


def pixel(size, px, py):
    covered = 0
    white = 0
    for sy in range(SAMPLES):
        for sx in range(SAMPLES):
            x = (px + (sx + 0.5) / SAMPLES) / size
            y = (py + (sy + 0.5) / SAMPLES) / size
            if in_rounded_square(x, y):
                covered += 1
                if in_polygon(x, y, PLANE):
                    white += 1
    if not covered:
        return (0, 0, 0, 0)
    mix = white / covered
    rgb = tuple(round(b + (w - b) * mix) for b, w in zip(BLUE, WHITE))
    return (*rgb, round(255 * covered / SAMPLES**2))


def chunk(kind, data):
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))


def png(size):
    rows = b"".join(
        b"\x00" + bytes(v for px in range(size) for v in pixel(size, px, py)) for py in range(size)
    )
    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for size in (16, 32, 48, 128):
        path = OUT / f"icon{size}.png"
        path.write_bytes(png(size))
        print(path.name, path.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
