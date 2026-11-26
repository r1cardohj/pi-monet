---
name: pi-canvas
description: Open a browser as a live canvas for HTML artifacts. Use when the user asks for a canvas, artifact preview, interactive demo, visualization, prototype, or small web app they can see and interact with while you build it.
---

# Pi Canvas

A browser canvas backed by files. You write self-contained HTML files into the canvas directory; the page hot-reloads on every save; you pull runtime errors back and fix them until the page is clean.

All commands below are `node <skill-dir>/scripts/cli.js ...` (resolve `<skill-dir>` to this skill's directory). Output is JSON.

## Workflow

1. Start once (idempotent, opens the browser on the user's desktop):
   ```bash
   node <skill-dir>/scripts/cli.js start
   ```
   Artifacts live in `<cwd>/.pi/canvas/` — session-private, never commit them. Override with `--dir DIR` only if the user asks.
2. Create or update artifacts with the normal `write`/`edit` tools: `<cwd>/.pi/canvas/<name>.html`.
   - One self-contained file per artifact: inline CSS and JS. CDN libraries (unpkg, esm.sh, jsdelivr) are allowed.
   - The page reloads automatically on save; do not ask the user to refresh.
3. After EVERY write/edit, check for runtime errors:
   ```bash
   node <skill-dir>/scripts/cli.js errors --wait 3000
   ```
   If `errors` is non-empty, fix the file and repeat until it returns `[]`. An empty result after a change means the page loaded and ran clean.
4. Multiple artifacts: `list` shows them, `open <file>` switches the visible one. Newest file is shown by default.

## Commands

| Command | Purpose |
|---|---|
| `start [--no-open]` | Start daemon + open browser; reuses a running one |
| `stop` | Stop daemon |
| `status` | Running state, URL, files, active artifact |
| `list` | Artifact files + active |
| `open <file>` | Show a specific artifact |
| `errors [--wait MS] [--path FILE]` | Drain captured console errors / uncaught exceptions; `--wait` blocks until new errors arrive or timeout |
| `feedback [--wait MS]` | Drain user element annotations (in pi the bridge delivers them automatically) |

## User annotations (element picker)

The user can annotate elements two ways: **Alt+click** an element directly (Alt+hover highlights), or click **🎯 Annotate** in the viewer toolbar to enter picker mode and click elements. A comment popover opens; **Enter** sends (Shift+Enter for newline), Esc cancels.

- In pi, annotations arrive automatically as `canvas-feedback` messages and trigger a turn: locate the element in the artifact file via the selector / code snippet, apply the change with `edit`, then run `errors --wait 3000`.
- Without the pi bridge, drain them manually: `cli.js feedback --wait 5000`.

## Rules

- Never start your own HTTP server or open the browser yourself; the daemon does both.
- Never write outside the canvas directory for artifacts, and never read `.canvas.json` / `.canvas.log` (daemon internals).
- Keep artifacts self-contained; no build step, no local imports between artifact files.
- If `start` fails, read the `error` field and report it; do not retry in a loop.