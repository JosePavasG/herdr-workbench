# herdr-workbench

A sidebar, tab bar and themes for the [Herdr](https://herdr.dev) desktop app, built
for running several coding agents (Claude Code, Antigravity) across more than one
computer from one window.

- **Spaces** with one-click launchers (Terminal, Claude, Antigravity) and pixel
  mascots that show each space's live agent status.
- **Sessions**: every running agent chat on every computer, with rename, pin, search
  and filters by AI account and computer.
- **Usage**: what is left of your Claude and Antigravity plans, per window.
- **Tabs** that follow each agent's chat name.
- **Serial** (`workbench-serial`): a serial monitor for electronics with auto-reconnect,
  hex, filters and optional recording.
- **Files** (`workbench-files`): Herdr's file tree for the focused terminal's folder,
  hiding system and version-control clutter like VS Code (`.git`, `.DS_Store`,
  `Thumbs.db`, `.localized`…).
- **Drawings**: a panel that follows a
  [technical-drawings](https://github.com/JosePavasG/technical-drawings) run live.
- **Go to** (`workbench-picker`): a quick switcher with the same logos, chat names and
  computers as the sidebar.
- The `workbench` layout (built-in `graphite` in dark mode, `workbench-light` in light mode), plus an optional neutral `workbench-dark` theme.

![Mascot states in the dark and light themes](mods/workbench-spaces/preview.svg)

The image is a static reference generated from the actual SVGs; movement runs inside
Herdr. Nothing personal is bundled: your spaces, machines and accounts go in a
settings file outside the repository (see [Settings](#settings)).

## Install

Requires the Herdr desktop app (validated on 0.1.18) and Python 3.10 or newer. Open
Herdr once so it writes its default mods. On Windows use `python` instead of `python3`.

```sh
git clone https://github.com/JosePavasG/herdr-workbench
cd herdr-workbench
python3 scripts/install.py --dry-run
python3 scripts/install.py --activate
```

The installer adds the two themes, `layouts/workbench.json` and the seven mods
(`workbench-spaces`, `workbench-sessions`, `workbench-tabs`, `workbench-usage`,
`workbench-new-menu`, `workbench-picker`, `workbench-chrome`), runs `herdr-app check`, and selects the layout
only with `--activate`. Settings, shortcuts, machines, spaces, terminals and your previous
layout stay as they are. The header search opens it; to open it with Cmd+P too, set
`"cmd-p": "mod.open:workbench-picker"` in `keys.json`.

For another app home, use `--home /path/to/herdr-app` or `HERDR_APP_HOME`. If a package
path already has different content, installation stops before writing anything. To
update with a timestamped backup:

```sh
python3 scripts/install.py --replace --activate
```

Backups go to `<app-home>/backups/workbench-<timestamp>/`. If validation fails, the
installer restores the previous files. To go back to Herdr's own layout:

```sh
herdr-app do layout.switch --name main
```

## Settings

Personal settings live in `<app-home>/workbench.json` (`~/.config/herdr-app/workbench.json`
by default). The file is optional; every key is too. The mods re-read it every 30 seconds.

```json
{
  "startupSpace": "my-mac",
  "pinnedSpaces": [
    { "name": "my-mac", "machine": null, "folder": "~", "tabs": [{ "name": "Terminal" }] },
    { "name": "my-pc", "machine": "office-pc", "folder": "C:\\Users\\me", "tabs": [{ "name": "PowerShell" }] }
  ],
  "parsecPeers": { "office-pc": "<parsec-peer-id>" },
  "antigravityAccounts": ["work", "home"],
  "agentFolders": { "local": "~/Documents", "office-pc": "C:\\Users\\me\\Documents" }
}
```

| Key | What it does |
| --- | --- |
| `startupSpace` | The local space shown when Herdr opens (it otherwise reopens the last one, which may be remote). |
| `pinnedSpaces` | Spaces that come back by themselves, with their tabs, when they are closed (Herdr deletes a space with its last tab). `machine` is a Herdr machine name, or `null` for this computer; a remote one is restored only while it is connected. Keep agents out of these tabs: one would start a new chat each time the space comes back. |
| `parsecPeers` | Herdr machine name → Parsec peer ID (Parsec > Computers, hover the card). Remote spaces get a screen button that opens Parsec on that machine; without a peer it just opens Parsec. |
| `antigravityAccounts` | One Antigravity launcher, usage row and filter per account (see [Antigravity accounts](#antigravity-accounts)). Empty or missing: a single plain `agy`. |
| `agentFolders` | The folder AI launchers (space row buttons and the New menu) start in, by Herdr machine name, `"local"` for this computer: `{ "local": "~/Documents", "office-pc": "C:\\Users\\me\\Documents" }`. `~` works only for this computer; give a remote Windows machine its full path. Missing: Herdr's usual folder. |

## Spaces

Hover a space (or look at the selected one): its launchers replace the git details on
the right. Each opens a new tab in that space, on the space's machine, and runs:

| Button | Command |
| --- | --- |
| Terminal | your default shell |
| Claude | `claude --dangerously-skip-permissions` |
| Antigravity | `agy --dangerously-skip-permissions`, or `agy-<account>` per account |

Agents start in **YOLO mode**: they run commands and edit files without asking. Use the
**+** menu in the tab bar for the normal permission prompts. The CLI must be installed on
the space's machine. On a Windows computer running Herdr, each agent is looked up on
`PATH` only and started as its `.exe`, or its npm `.cmd` through `cmd /d /c`, so
PowerShell's execution policy cannot block a `.ps1` shim. Remote Windows machines start
the bare name in their shell.

Spaces is as tall as its rows. Each logo says which computer a space is on (an apple for
this Mac, a window for Windows) and whether that computer is offline. The **+** in the
header makes a new space on this computer.

| Space state | What the mascot does |
| --- | --- |
| Working | Small bob; shrimp sways sideways |
| Needs you | Attentive eyes, a small hop and `!` |
| Done | Happy eyes and a check |
| Idle | Closed eyes, quiet and slightly faded |
| No active agent | Neutral expression, still |
| Offline machine | Still and faded; ignores stale agent status |

The state comes from Herdr's aggregate space status. Mascots are stable by space ID;
reordering does not shuffle them. Right-click a space for its menu, drag to reorder. See
the [recipe](mods/workbench-spaces/RECIPE.md) for details and file/command access.

## Sessions

Every agent chat, grouped by space. A row shows the chat's own name (Claude's title, or
the name you gave it), its computer, its Antigravity account and how long ago it changed.

- **Closing.** Closing an agent's tab (its × or End session) asks first, then ends the
  chat; it leaves Sessions. Find it again with the agent's own resume list
  (`claude --resume`, `agy --resume`).
- **Menu.** Right-click or double-click a session: Open, Rename, Pin to the top, End session.
- **Rename.** For Claude and Antigravity, renaming sends `/rename` to the agent, so the
  tab, Sessions and the agent's own resume list show the same name. The agent must be
  between turns. A double-click or right-click on an agent's tab does the same.
- **Search and filter.** Search by name, space or computer; the funnel filters by AI
  account and by computer.
- **Fold.** Click the title to fold Sessions, Spaces or Usage to their header.

The chat ids come from the agents' own records while they run:
`~/.claude/sessions/<pid>.json` for Claude and
`~/.gemini/antigravity-cli/cache/last_conversations.json` for Antigravity, read on the
chat's computer. A chat closed before it reports its status (a few seconds) has nothing to
resume and is not listed.

## Usage

**Usage** shows what is left of each plan:

- **Collapsed:** each provider's icon and what is left. Claude shows its 5-hour session
  and its week (`67 · 24%`), each colored by what is left; the color moves from green
  through yellow to red. Hover for the details.
- **Expanded:** every window with a bar, the percentage and the reset time. Click a
  provider to fold it. The header shows when it last updated and a refresh button.
- **Folded sidebar:** one number, the tightest limit of all providers.

| Provider | Limits | Source |
| --- | --- | --- |
| Claude | 5-hour session, weekly, weekly per model | Claude Code's sign-in → `api.anthropic.com/api/oauth/usage` |
| Codex | 5-hour and weekly windows, free reset credits | `codex app-server` (`account/rateLimits/read`) |
| Antigravity | Gemini and Claude & GPT 5-hour/weekly, Argon weekly | `agy -p /usage --output-format json` |

It refreshes every 3 minutes while Herdr is in front and every 10 minutes otherwise,
through `mods/workbench-usage/usage.py` (Python 3, standard library only). It reads the
sign-ins the CLIs already have and never refreshes, stores or prints tokens; the Claude
request refuses redirects so the token only reaches `api.anthropic.com`. A provider that
is not installed or not signed in shows a short reason instead of numbers.

Anthropic rate limits the usage endpoint, so the panel asks at most every two minutes,
keeps the last good reading in `~/.cache/workbench-usage/claude.json`
(`%LOCALAPPDATA%\workbench-usage\claude.json` on Windows; numbers only, no token) and
backs off after a 429 or server error. Antigravity opens a browser sign-in when its token
can no longer be refreshed; the panel stops `agy` at the first sign of one, shows
**Sign in: run agy**, and waits until you sign in yourself.

On Windows the panel runs `python -X utf8`, then `py -3`, so install Python 3 from
python.org or winget (not the Microsoft Store stub). Usage is read on the computer
running Herdr.

## Antigravity accounts

`agy` keeps one signed-in account at a time. `scripts/agy-profiles/` parks each account's
session in its own keychain item (macOS Keychain, Windows Credential Manager) and swaps it
in before `agy` starts; only one account can run at a time per computer. The usage panel
reads the active account live and shows the last reading for the others.

- **macOS:** copy `agy-profile` to `~/.local/bin`, and copy `agy-account` there once per
  account as `agy-<account>` (for example `agy-work`).
- **Windows:** copy `agy-profile.ps1` to `%LOCALAPPDATA%\agy\bin`, and `agy-account.cmd`
  there once per account as `agy-<account>.cmd`.
- List the accounts in `antigravityAccounts` and run each launcher once to sign in.

## Serial

Click **Serial** beside **Files**, or **+ → Serial Terminal**: a serial monitor for
electronics in its own tab (`workbench-serial`), in Herdr's colors. It needs PySerial for
the system Python: `/usr/bin/python3 -m pip install --user pyserial`.

- **Port, Baud, 8N1** open floating pickers. Ports show their chip and USB VID:PID and
  refresh when you plug a board in; the saved port is picked again when it's back.
- **Connect** opens the port with DTR and RTS on, like the Arduino IDE (boards with
  native USB, such as the RP2040 or ESP32-S3, only send while DTR is on). **DTR**,
  **RTS** and **Reset board** (an RTS pulse for the ESP32/Arduino auto-reset circuit)
  are in the second row.
- **Auto-reconnect:** a board that resets or is unplugged is reopened when it's back.
- **The log:** time of each line (ms), **Hex** view, **Pause** (data keeps arriving and
  recording), **Clear**, **Filter**, errors in red and warnings in amber. It keeps the
  last 1,500 lines.
- **Send:** Enter sends, Up/Down walk the history, line ending LF, CR, CRLF or none,
  and **Hex** to send raw bytes (`01 03 00 00 00 0A`).
- **Record** is off by default: nothing goes to disk until you press it. It saves
  every line with its date and time to `~/Documents/Herdr Serial Logs/<port>_<date>.log`
  and shows the file size. Stopping asks where to keep it (the macOS Save panel) and
  moves it there; cancel keeps it in the log folder, with **Delete** to free the
  space. A recording keeps going if you close the tab or the window; opening Serial
  again offers to reopen that session.
- **Commands** for `keys.json` or `herdr-app do`: `workbench-serial.connect`,
  `.disconnect`, `.toggle`, `.record`, `.clear`, `.pause`, `.reset`.

`serial_bridge.py` holds the port in its own process and talks to the tab through
files in `~/.config/herdr-app/data/workbench-serial/`; a session without a tab ends
after 30 seconds unless it records. Ports are opened on the computer running Herdr.
On Windows, Serial still opens the terminal console (`serial_console.py`, with
`requirements-windows.txt`).

## Drawings

A panel beside the chat for the
[technical-drawings](https://github.com/JosePavasG/technical-drawings) skill: what each
Claude chat using the skill is doing, live, with its sheets as they render.

- **Only chats that use the skill.** A chat counts once it has used the skill (the
  Skill tool, a file read from `skills/technical-drawings/`, or one of its scripts run).
  Other chats never appear.
- **The chat you're looking at.** Switching to a chat that doesn't use the skill hides
  the panel, and going back to one that does reopens it. Opened by hand there, it lists
  the chats that use the skill; a chip opens one (click it again to follow focus). From a
  plain terminal, it shows the chat that acted last.
- **What it's doing:** its latest step on top and the recent ones below (commands,
  files written, sheets checked, its messages), with working or idle.
- **Its run:** the skill keeps a `progress.json` beside the PDFs (stage, progress, the
  previews and review notes) and lists the folder in
  `~/.cache/technical-drawings/runs.json`; the panel takes the run the chat named
  lately. A script that doesn't report still shows its latest `preview/<lang>/page_N.png`
  set. A run quiet for 10 minutes shows as **Last run**.
- **Sheets:** a thumbnail per sheet and the selected one at the panel's width. It
  follows the newest render unless you just picked a sheet. **EN / ES** switches language.
  **Left / Right** change sheet; a click or **Enter** opens it in the default viewer.
- **Review:** Claude's notes for each sheet (ok, issue, fixed), with a mark on the thumbnail.
- **Opens by itself** when a new run starts, under **Drawings** beside Files and Changes.

The panel reads the chats on this computer (`~/.claude`), with the system
`/usr/bin/python3` (`mods/workbench-drawings/activity.py`). Previews are copied to
`~/.config/herdr-app/data/workbench-drawings`, because Herdr only shows images from its
own folder.

## Use parts in your own layout

Install without `--activate`, then reference the mods from a personal layout (clone a
shipped one with `layout.clone` first):

```json
{ "id": "spaces", "type": "block", "content": { "mod": "workbench-spaces" } },
{ "id": "usage", "type": "block", "content": { "mod": "workbench-usage" }, "size": { "px": 34 }, "min": 34, "max": 320 },
{ "id": "agents", "type": "block", "content": { "mod": "workbench-sessions" }, "size": { "weight": 1 }, "min": 34 }
```

Keep these block IDs (`spaces`, `usage`, `agents`) and the `sidebar` column ID: the mods
resize and fold each other by ID. For the tab bar, use `"mod": "workbench-tabs"` in the
tabs block and keep it out of the window drag region.

Themes only:

```sh
python3 scripts/install.py --themes-only
herdr-app do app.theme '{"name":"workbench-light"}'
herdr-app do app.theme '{"name":"workbench-dark"}'
```

## Status line for Codex CLI

Copy the two settings from the [Codex status line preset](examples/codex-status-line.toml)
into the `[tui]` section of `~/.codex/config.toml`.

## Develop

```sh
python3 scripts/generate_themes.py
python3 scripts/generate_critters.py
python3 scripts/generate_preview.py
python3 -m unittest discover -s tests -p 'test_*.py' -v
node tests/mascot-motion.cjs
```

Colors live in `scripts/generate_themes.py`; it prints any text color under 4.5:1 or
accent under 3:1 against a background (WCAG 2.2 AA). The installer tests use disposable
app homes and a mocked Herdr command; the usage tests feed recorded responses to the
parsers. GitHub Actions runs these checks on Linux and Windows and confirms the generated
assets are reproducible. `herdr-app check` loads each mod but does not open its popups or
dialogs, so check those in Herdr. The [agent workflow](docs/agents.md) explains how to
keep delegated helpers nested under their parent agent.

## Remove

Switch to another layout first, then remove `layouts/workbench.json` and the
`mods/workbench-*` folders from your app home; keep the themes if another layout uses
them. To restore a replaced file, copy it back from the printed backup folder.

## Credits and license

The sidebar, tab bar, menu, file tree and layout derive from Herdr's shipped mods and `main`
layout. The pixel SVGs are original. Visual inspiration came from
[Pixelherd](https://github.com/jzetterman/herdr-pixelherd),
[Herdr Critters](https://github.com/izerozlu/herdr-critters) and
[Sit & Watch](https://github.com/funny-it-worked-last-time-gsv/herdr-sit-and-watch);
their code, fonts and art are not bundled. See [NOTICE](NOTICE) and
[LICENSE](LICENSE) (Apache-2.0).
