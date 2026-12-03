"""Generate the workbench light and dark themes for the Herdr desktop app.

A neutral palette: cool grays with a blue accent. The script writes
themes/workbench-light.json and themes/workbench-dark.json and prints the WCAG
contrast ratio of every text color against its background.
"""
import json
import pathlib

THEMES = {
    "workbench-light": {
        "background": "#fbfbfc",
        "foreground": "#2b3038",
        "selection": "#d6e4fb",
        "cursor": "#1a5fb4",
        "ansi": [
            "#2b3038", "#b3261e", "#2f6f32", "#7a5300",
            "#1a5fb4", "#8e3fa8", "#00686f", "#565d68",
            "#565d68", "#b3261e", "#2f6f32", "#7a5300",
            "#1a5fb4", "#8e3fa8", "#00686f", "#2b3038",
        ],
        "colors": {
            "canvas": "#fbfbfc",
            "chrome": "#f2f3f5",
            "surface": "#ffffff",
            "raised": "#ffffff",
            "popover": "#ffffff",
            "hover": "#eceef1",
            "selected": "#e6e9ee",
            "border": "#dcdfe4",
            "input": "#c3c8d0",
            "muted": "#565d68",
            "dim": "#565d68",
            "accent": "#1a5fb4",
            "accent_foreground": "#ffffff",
            "solid": "#2b3038",
            "solid_foreground": "#ffffff",
            "working": "#1a5fb4",
            "blocked": "#7a4300",
            "done": "#2f6f32",
            "idle": "#565d68",
        },
    },
    "workbench-dark": {
        "background": "#15171c",
        "foreground": "#e1e4ea",
        "selection": "#34415a",
        "cursor": "#8ab4f8",
        "ansi": [
            "#7f8794", "#f28b82", "#81c995", "#fdd663",
            "#8ab4f8", "#c58af9", "#78d9ec", "#e1e4ea",
            "#a3aab5", "#f6aea9", "#a8dab5", "#fde293",
            "#aecbfa", "#d7aefb", "#a1e4f2", "#ffffff",
        ],
        "colors": {
            "canvas": "#15171c",
            "chrome": "#1c1f26",
            "surface": "#1c1f26",
            "raised": "#262a33",
            "popover": "#262a33",
            "hover": "#262a33",
            "selected": "#2c313b",
            "border": "#303540",
            "input": "#454b57",
            "muted": "#a3aab5",
            "dim": "#a3aab5",
            "accent": "#8ab4f8",
            "accent_foreground": "#15171c",
            "solid": "#2c313b",
            "solid_foreground": "#ffffff",
            "working": "#8ab4f8",
            "blocked": "#fdd663",
            "done": "#81c995",
            "idle": "#a3aab5",
        },
    },
}

# Text roles need 4.5:1 (WCAG 1.4.3); accent marks state and needs 3:1 (WCAG 1.4.11).
TEXT_ROLES = ("muted", "dim", "working", "blocked", "done", "idle")
BACKGROUND_ROLES = ("canvas", "chrome", "surface", "raised", "hover", "selected")


def relative_luminance(hex_color: str) -> float:
    """Return the WCAG relative luminance of a #rrggbb color."""
    channels = [int(hex_color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    linear = [
        c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
        for c in channels
    ]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def contrast(first: str, second: str) -> float:
    """Return the WCAG contrast ratio between two colors."""
    high, low = sorted(
        (relative_luminance(first), relative_luminance(second)), reverse=True
    )
    return (high + 0.05) / (low + 0.05)


def main() -> None:
    """Write both theme files and print their contrast report."""
    out_dir = pathlib.Path(__file__).resolve().parent.parent / "themes"
    out_dir.mkdir(exist_ok=True)
    for name, theme in THEMES.items():
        colors = theme["colors"]
        backgrounds = {k: colors[k] for k in BACKGROUND_ROLES}
        backgrounds["background"] = theme["background"]
        texts = {k: colors[k] for k in TEXT_ROLES}
        texts["foreground"] = theme["foreground"]
        print(name)
        for text_role, text in texts.items():
            for bg_role, bg in backgrounds.items():
                ratio = contrast(text, bg)
                if ratio < 4.5:
                    print(f"  FAIL {text_role} on {bg_role}: {ratio:.2f}")
        for bg_role, bg in backgrounds.items():
            ratio = contrast(colors["accent"], bg)
            if ratio < 3:
                print(f"  FAIL accent on {bg_role}: {ratio:.2f}")
        ansi = [round(contrast(c, theme["background"]), 1) for c in theme["ansi"]]
        print("  ansi on background", ansi)
        for fill, text in (("accent", "accent_foreground"), ("solid", "solid_foreground")):
            print(f"  {text} on {fill}: {contrast(colors[text], colors[fill]):.2f}")
        path = out_dir / f"{name}.json"
        path.write_text(json.dumps(theme, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
