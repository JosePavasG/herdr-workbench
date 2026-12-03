# Workbench Spaces

A compact native Herdr sidebar, grouped by machine, with English search and
stable pixel mascots. The chick, piglet, shrimp and lamb use the current theme's
colors and show the real aggregate status of the agents in their space.

![Mascot states in the workbench dark and light themes](preview.svg)

## What you see

- A `Spaces` heading, count and `Search spaces…` field.
- One collapsible group per machine: its name, space count, remote connection
  indicator and a `+` button. Connecting and offline states are written out.
- One-line space rows, 30 logical pixels tall, 8 px list insets and corners,
  13 px regular text, matching Herdr's Agents list. Worktree rows are 26 px.
- An 18 px monochrome pixel animal on each ordinary row. Its color comes from
  the theme: chick `ansi3`, piglet `ansi5`, shrimp `ansi1`, lamb `foreground`.
- Home spaces that nobody named get stable display labels such as `Terminal 1`.
  This changes their display only. A real space name is always respected.
- Full paths and state descriptions are in tooltips. Useful non-home path
  details and unusual git branches/ahead/behind counts can appear on the row.

## How it behaves

| Real status | Expression | Motion / mark |
| --- | --- | --- |
| Working | Open eyes | 1–1.5 px bob; shrimp sways sideways |
| Needs you (`blocked`) | Attentive eyes | 2 px bob and pixel `!` |
| Done | Happy eyes | Pixel check; no looping motion |
| Idle | Closed eyes | Static, 70% opacity |
| No active agent | Neutral eyes | Static |
| Offline machine | Neutral eyes | Static, 40% opacity; overrides stale status |

Herdr supplies the aggregate space status, with its own priority and seen/done
semantics. A done space can become idle when viewed. The mod does not invent
completion events or change agent state.

Click selects a space, right-click opens Herdr's existing space menu, and drag
reorders within the same machine. Worktrees retain their branch nesting.
Machine groups fold, and search temporarily exposes matching rows. A sidebar
under 160 px uses the existing numbered rail with status indicators.

Mascot assignments and fallback numbers are stored by space ID in per-copy
local storage (`spaces.mascots`, `spaces.fallback-labels`), so they survive
reorders, renames and restarts. Existing machine fold and reconnect state is
kept too. Shared `space.colors` is the same registry Herdr's other mods use.

## Built from

- `layouts/workbench.json`: Herdr's `main` layout, with the spaces block
  replaced by `workbench-spaces` and the light and dark workbench themes. Other panels use the
  shipped `workspace-chrome`, `agents`, `tabs`, `pane`, `files`, `changes` and
  `workspace-status` mods. Their assets must already be installed by Herdr.
- `main.js`: modified from Herdr's shipped `spaces` mod (0.1.14).
- `critters/`: original 16×16 SVG grids, six states per animal, plus alert/check
  marks. `scripts/generate_critters.py` is their editable source.
- Live data: `spaces()`, `machines()`, `panes()`, `theme()`, `layout()` and
  `window()`. Native data changes re-render the view automatically.
- Motion uses native `.loop()` on `top` or `left`, only while drawn. No
  JavaScript redraw timer was added for animation. The inherited mod still
  checks for changed git locations and refreshes machine metadata.

The mod preserves these upstream commands and file accesses:

- `git status --porcelain=v2 --branch` with optional locks disabled, and
  `git rev-parse`, in each space's live folder, on that space's machine.
- Watches local git directories; polls remote git state as needed.
- `hc machine ls --json` every 15 seconds for reachable machine metadata.
- `hc machine rm` then `hc machine add` only when the user clicks `Connect`
  for a rebuilt machine with a changed core identity.
- `space.select`, `space.move`, `space.new` and Herdr's existing popup menu.

It makes no independent web requests. Remote commands use the user's existing
Herdr machine connections. Installation copies no personal settings, machine
definitions, sessions, terminal history or shared/local state.

## Watch out

- Read the installed Herdr `AGENTS.md` and `.d.ts` files before adapting APIs.
  This package was validated on Herdr 0.1.15; older versions are unverified.
- Never edit shipped mods or generated API files. Install this personal mod
  alongside them. The supplied installer checks collisions and validates it.
- When renaming the mod, update its `mods/workbench-spaces/` asset paths, layout
  reference and preview path together.
- Search, fold, drag and menu behavior are inherited. Keyboard arrow
  navigation is not added. Mascots represent spaces, not individual agents.
- The preview is a generated static SVG reference. The real movements run
  inside the native app.
- The original card art, fonts and code from the inspiration projects are
  not dependencies and are not bundled. See `NOTICE` for attribution.

## Done when

1. `python3 -m unittest discover -s tests -p 'test_*.py' -v` and
   `node tests/mascot-motion.cjs` pass.
2. Regenerating themes, critters and the preview leaves their tracked files
   unchanged.
3. `herdr-app check <app-home>/mods/workbench-spaces` passes after installation.
4. A screenshot of the running app shows the compact sidebar, theme colors
   and state sprites correctly. Inspect a test preview for all six states
   without changing real agents' status.
5. Switching back to the user's previous layout keeps their terminals alive.
