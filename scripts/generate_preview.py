#!/usr/bin/env python3
"""Create a portable, synthetic SVG reference using the actual mascot assets."""
from copy import deepcopy
import json
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "mods/workbench-spaces/critters"
NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", NS)


def element(parent, tag, attributes=None, text=None):
    child = ET.SubElement(parent, f"{{{NS}}}{tag}", attributes or {})
    child.text = text
    return child


def sprite(parent, name, x, y, color, scale=2, opacity=1):
    group = element(parent, "g", {"transform": f"translate({x} {y}) scale({scale})",
                                  "fill": color, "opacity": str(opacity)})
    for item in ET.parse(ART / f"{name}.svg").getroot():
        group.append(deepcopy(item))


def main():
    root = ET.Element(f"{{{NS}}}svg", {
        "viewBox": "0 0 640 652", "width": "640", "height": "652",
        "role": "img", "aria-labelledby": "title description",
        "font-family": "Arial, sans-serif", "shape-rendering": "crispEdges",
    })
    element(root, "title", {"id": "title"}, "Workbench mascot states")
    element(root, "desc", {"id": "description"},
            "Original chick, piglet, shrimp and lamb sprites in Ready, Working, Needs you, Done, Idle and Offline states, in the workbench dark and light themes.")
    states = ("neutral", "working", "blocked", "done", "idle", "offline")
    titles = ("Ready", "Working", "Needs you", "Done", "Idle", "Offline")
    creatures = (("chick", "Chick", 3), ("pig", "Piglet", 5),
                 ("shrimp", "Shrimp", 1), ("sheep", "Lamb", None))
    for index, appearance in enumerate(("dark", "light")):
        theme = json.loads((ROOT / f"themes/workbench-{appearance}.json").read_text())
        colors = theme["colors"]
        panel = element(root, "g", {"transform": f"translate(0 {index * 334})"})
        element(panel, "rect", {"x": "0", "y": "0", "width": "640", "height": "318",
                                 "rx": "10", "fill": colors["chrome"]})
        element(panel, "text", {"x": "24", "y": "34", "font-size": "18",
                                 "fill": theme["foreground"]}, f"Workbench · {appearance.title()}")
        for column, title in enumerate(titles):
            element(panel, "text", {"x": str(130 + column * 80), "y": "72", "font-size": "11",
                                     "text-anchor": "middle", "fill": colors["muted"]}, title)
        for row, (animal, label, ansi) in enumerate(creatures):
            y = 102 + row * 52
            element(panel, "text", {"x": "24", "y": str(y + 21), "font-size": "13",
                                     "fill": theme["foreground"]}, label)
            color = theme["foreground"] if ansi is None else theme["ansi"][ansi]
            for column, state in enumerate(states):
                x = 114 + column * 80
                sprite(panel, f"{animal}-{state}", x, y, color,
                       opacity=0.4 if state == "offline" else 0.7 if state == "idle" else 1)
                if state in ("blocked", "done"):
                    sprite(panel, "alert" if state == "blocked" else "check", x + 28, y - 3,
                           colors["blocked" if state == "blocked" else "done"], scale=1.4)
    path = ROOT / "mods/workbench-spaces/preview.svg"
    path.write_text(ET.tostring(root, encoding="unicode") + "\n", encoding="utf-8")
    print(path.relative_to(ROOT))


if __name__ == "__main__":
    main()
