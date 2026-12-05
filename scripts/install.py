#!/usr/bin/env python3
"""Install this repository's Herdr assets with collision checks and rollback."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import os
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PAYLOAD = (
    Path("themes/workbench-light.json"),
    Path("themes/workbench-dark.json"),
    Path("mods/workbench-spaces"),
    Path("mods/workbench-tabs"),
    Path("mods/workbench-sessions"),
    Path("mods/workbench-new-menu"),
    Path("mods/workbench-usage"),
    Path("mods/workbench-picker"),
    Path("mods/workbench-drawings"),
    Path("mods/workbench-files"),
    Path("mods/workbench-serial"),
    Path("mods/workbench-chrome"),
    Path("layouts/workbench.json"),
)
GENERATED = {"gpui-kit.d.ts", "herdr.d.ts", "jsconfig.json"}
# Bytecode Python writes beside a mod's helpers is never part of the package.
CACHES = ("__pycache__", "*.pyc")
DEPENDENCIES = ("workspace-chrome", "agents", "tabs", "pane", "files", "changes", "workspace-status")
MODS = ("workbench-sessions", "workbench-spaces", "workbench-tabs", "workbench-new-menu", "workbench-usage", "workbench-picker", "workbench-chrome", "workbench-drawings", "workbench-files", "workbench-serial")


def fingerprint(path: Path) -> dict[str, bytes]:
    if path.is_symlink():
        raise ValueError(f"Refusing symlink: {path}")
    if path.is_file():
        return {"": path.read_bytes()}
    result = {}
    for item in sorted(path.rglob("*")):
        if item.is_symlink():
            raise ValueError(f"Refusing symlink: {item}")
        if "__pycache__" in item.relative_to(path).parts or item.suffix.lower() == ".pyc":
            continue
        if item.is_file() and item.name not in GENERATED:
            result[item.relative_to(path).as_posix()] = item.read_bytes()
    return result


def remove(path: Path) -> None:
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    elif path.exists() or path.is_symlink():
        path.unlink()


def install(home: Path, *, replace: bool = False, activate: bool = False,
            dry_run: bool = False, themes_only: bool = False) -> None:
    home = home.expanduser().resolve()
    payload = PAYLOAD[:2] if themes_only else PAYLOAD
    if activate and themes_only:
        raise ValueError("--activate selects the full layout; omit --themes-only.")
    missing = [] if themes_only else [name for name in DEPENDENCIES
                                     if not (home / "mods" / name / "main.js").is_file()]
    if missing:
        raise ValueError("Open Herdr once in this home first; missing shipped mods: " + ", ".join(missing))
    if not themes_only and not dry_run and not shutil.which("herdr-app"):
        raise ValueError("herdr-app is not on PATH. Open/install the Herdr desktop app first.")
    changes = []
    for relative in payload:
        source, target = ROOT / relative, home / relative
        if not source.exists():
            raise ValueError(f"Missing packaged asset: {source}")
        source_files = fingerprint(source)
        if target.exists() or target.is_symlink():
            if source.is_dir() == target.is_dir() and source_files == fingerprint(target):
                print(f"Unchanged: {relative.as_posix()}")
                continue
            if not replace:
                raise ValueError(f"Already exists with different content: {target}. Use --replace to back it up first.")
        changes.append(relative)
    for relative in changes:
        print(f"{'Would install' if dry_run else 'Install'}: {relative.as_posix()}")
    if dry_run:
        if not themes_only:
            print("Would validate the workbench mods with herdr-app check.")
        if activate:
            print("Would select layout workbench.")
        return

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:8]
    backup = home / "backups" / ("workbench-" + stamp)
    staging = home / (".workbench-install-" + stamp)
    installed: list[Path] = []
    saved: list[Path] = []
    env = dict(os.environ, HERDR_APP_HOME=str(home))
    try:
        # Stage the complete payload before touching any installed asset.
        for relative in changes:
            source, staged = ROOT / relative, staging / relative
            staged.parent.mkdir(parents=True, exist_ok=True)
            if source.is_dir():
                shutil.copytree(source, staged, ignore=shutil.ignore_patterns(*GENERATED, *CACHES))
            else:
                shutil.copy2(source, staged)
        for relative in changes:
            target = home / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists():
                saved_path = backup / relative
                saved_path.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(target), str(saved_path))
                saved.append(relative)
            shutil.move(str(staging / relative), str(target))
            installed.append(relative)
        if not themes_only:
            for mod in MODS:
                subprocess.run(["herdr-app", "check", str(home / "mods" / mod)],
                               env=env, check=True)
        if activate:
            subprocess.run(["herdr-app", "do", "layout.switch", "--name", "workbench"],
                           env=env, check=True)
    except BaseException:
        for relative in reversed(installed):
            remove(home / relative)
        for relative in reversed(saved):
            shutil.move(str(backup / relative), str(home / relative))
        print("Installation failed; previous files restored.", file=sys.stderr)
        raise
    finally:
        remove(staging)
    if saved:
        print(f"Previous files saved in: {backup}")
    print("Installed. Personal settings, keys, spaces and terminals were left in place.")
    if not activate and not themes_only:
        print('Select it with: herdr-app do layout.switch --name workbench')


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, default=Path(os.environ.get(
        "HERDR_APP_HOME", str(Path.home() / ".config/herdr-app"))), help="Target Herdr app home")
    parser.add_argument("--replace", action="store_true", help="Back up and replace conflicting package assets")
    parser.add_argument("--activate", action="store_true", help="Select workbench after validation")
    parser.add_argument("--dry-run", action="store_true", help="Print the plan without writing or running commands")
    parser.add_argument("--themes-only", action="store_true", help="Install only the two theme files")
    args = parser.parse_args()
    try:
        install(args.home, replace=args.replace, activate=args.activate,
                dry_run=args.dry_run, themes_only=args.themes_only)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
