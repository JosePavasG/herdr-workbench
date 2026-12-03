#!/usr/bin/env python3
"""Regenerate the original pixel mascot SVGs; Python standard library only."""
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "mods/workbench-spaces/critters"
STATES = ("neutral", "working", "blocked", "done", "idle", "offline")
GRIDS = {'chick': ['................',
           '.......XX.......',
           '......XXXX......',
           '.....XXXXXX.....',
           '....XXXXXXXX....',
           '...XXXXXX.XXX...',
           '...XXXXXXXXXXX..',
           '..XXXXXXXXXXXXX.',
           '..XXXX..XXXX....',
           '...XXX..XXXX....',
           '...XXXXXXXXX....',
           '....XXXXXXX.....',
           '.....XXXXX......',
           '.....X..X.......',
           '....XX..XX......',
           '................'],
 'pig': ['................',
         '...XX......XX...',
         '...XXX....XXX...',
         '...XXXXXXXXXX...',
         '..XXXXXXXXXXXX..',
         '..XX.XXXXXX.XX..',
         '..XXXXXXXXXXXX..',
         '.XXXXXXXXXXXXXX.',
         '.XXXXXX..XXXXXX.',
         '.XXXXX.XX.XXXXX.',
         '.XXXXXXXXXXXXXX.',
         '..XXXXXXXXXXXX..',
         '...XXXXXXXXXX...',
         '...XX......XX...',
         '...XX......XX...',
         '................'],
 'shrimp': ['.........XX..X..',
            '.......XX..XX...',
            '......XX..XXX...',
            '.....XXXXXX.X...',
            '....XXXX.XXX....',
            '...XXXX..XXXX...',
            '..XXXX....XX....',
            '..XXX...........',
            '..XXX...........',
            '...XXX..........',
            '....XXXX........',
            '.....XXXXXX.....',
            '....XXXXXXXX....',
            '...XXX..XXXX....',
            '..XX....XX......',
            '................'],
 'sheep': ['................',
           '.....XX..XX.....',
           '...XXXXXXXXXX...',
           '..XXXXXXXXXXXX..',
           '.XXXXXXXXXXXXXX.',
           '.XX..XXXXXX..XX.',
           '..XXXXXXXXXXXX..',
           '..XXX.XXXX.XXX..',
           '..XXXXXXXXXXXX..',
           '...XXXXXXXXXX...',
           '....XXXXXXXX....',
           '.....XXXXXX.....',
           '....XX....XX....',
           '....XX....XX....',
           '...XXX....XXX...',
           '................'],
 'apple': ['................',
           '.........XX.....',
           '........XX......',
           '...XXXX.X.XXX...',
           '..XXXXXXXXXXXX..',
           '.XXXXXXXXXXXX...',
           '.XXXXXXXXXXX....',
           '.XXXXXXXXXXX....',
           '.XXXXXXXXXXX....',
           '.XXXXXXXXXXXX...',
           '.XXXXXXXXXXXXX..',
           '..XXXXXXXXXXXX..',
           '..XXXXXXXXXXXX..',
           '...XXXX..XXXX...',
           '....XX....XX....',
           '................'],
 'windows': ['................',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '................',
           '................',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '.XXXXXX..XXXXXX.',
           '................']}
EYES = {'chick': [(9, 5)], 'pig': [(4, 5), (11, 5)], 'shrimp': [(8, 4)], 'sheep': [(5, 7), (10, 7)]}


# Logos keep their own colors and have no face, so every state is the same art;
# the sidebar shows the state with motion and the alert/check badge.
LOGOS = {
    "apple": lambda x, y: ("#61BB46" if y <= 5 else "#FDB827" if y <= 7 else "#F5821F" if y <= 9
                           else "#E03A3E" if y <= 11 else "#963D97" if y <= 13 else "#009DDC"),
    "windows": lambda x, y: ("#F25022" if x < 8 and y < 8 else "#7FBA00" if y < 8
                             else "#00A4EF" if x < 8 else "#FFB900"),
}


LOGO_OUTLINE = "#0B141B"  # 1 px dark edge so the logo reads crisp on the sidebar


def logo_svg(grid, color):
    rects = []
    filled = {(x, y) for y, row in enumerate(grid) for x, cell in enumerate(row) if cell == "X"}
    for y in range(16):
        for x in range(16):
            if (x, y) not in filled and any((x + dx, y + dy) in filled
                                            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1))):
                rects.append(f'<rect x="{x}" y="{y}" width="1" height="1" fill="{LOGO_OUTLINE}"/>')
    for y, row in enumerate(grid):
        x = 0
        while x < 16:
            if row[x] != "X":
                x += 1
                continue
            end = x + 1
            while end < 16 and row[end] == "X" and color(end, y) == color(x, y):
                end += 1
            rects.append(f'<rect x="{x}" y="{y}" width="{end-x}" height="1" fill="{color(x, y)}"/>')
            x = end
    return ('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" '
            'shape-rendering="crispEdges">' + ''.join(rects) + '</svg>\n')


def svg_for(grid):
    rects = []
    for y, row in enumerate(grid):
        x = 0
        while x < 16:
            if not row[x]:
                x += 1
                continue
            end = x + 1
            while end < 16 and row[end]:
                end += 1
            rects.append(f'<rect x="{x}" y="{y}" width="{end-x}" height="1"/>')
            x = end
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" '
            'fill="currentColor" shape-rendering="crispEdges">' + ''.join(rects) + '</svg>\n')


def main():
    ART.mkdir(parents=True, exist_ok=True)
    for animal, rows in GRIDS.items():
        assert len(rows) == 16 and all(len(row) == 16 for row in rows)
        if animal in LOGOS:
            data = logo_svg(rows, LOGOS[animal])
            ET.fromstring(data)
            for name in [animal] + [f"{animal}-{state}" for state in STATES]:
                (ART / f"{name}.svg").write_text(data, encoding="utf-8")
            continue
        base = [[cell == "X" for cell in row] for row in rows]
        (ART / f"{animal}.svg").write_text(svg_for(base), encoding="utf-8")
        for state in STATES:
            grid = [row[:] for row in base]
            if state in ("idle", "done", "blocked"):
                for x, y in EYES[animal]:
                    grid[y][x] = True
                    if state == "idle":
                        holes = [(x, y), (x + 1, y)]
                    elif state == "done":
                        holes = [(x - 1, y), (x, y - 1), (x + 1, y)]
                    else:
                        holes = [(x, y - 1), (x + 1, y - 1), (x, y), (x + 1, y)]
                    for a, b in holes:
                        if 0 <= a < 16 and 0 <= b < 16:
                            grid[b][a] = False
            data = svg_for(grid)
            ET.fromstring(data)
            (ART / f"{animal}-{state}.svg").write_text(data, encoding="utf-8")
    (ART / "alert.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 7 9" fill="currentColor" shape-rendering="crispEdges"><path d="M2 0h3v5H2zM2 7h3v2H2z"/></svg>\n', encoding="utf-8")
    (ART / "check.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" fill="currentColor" shape-rendering="crispEdges"><path d="M0 3h2v2h2v2H2V5H0zM4 3h2v2H4zM6 1h2v2H6z"/></svg>\n', encoding="utf-8")
    print("Generated six mascots, six states each, and two status marks.")


if __name__ == "__main__":
    main()
