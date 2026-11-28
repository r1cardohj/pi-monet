---
name: monet
description: Open a browser as a live canvas for HTML artifacts. Use when the user asks for a canvas, artifact preview, interactive demo, visualization, prototype, or small web app they can see and interact with while you build it, or wants to design a UI / mockup in the canvas before implementing it in their project.
---

# Monet

A browser canvas backed by files. You write self-contained HTML files into the canvas directory; the page hot-reloads on every save; runtime errors are pushed back to you so you can fix them until the page is clean.

All commands below are `node <skill-dir>/scripts/cli.js ...` (resolve `<skill-dir>` to this skill's directory). Output is JSON.

## Workflow

1. Start once (idempotent, opens the browser on the user's desktop):
   ```bash
   node <skill-dir>/scripts/cli.js start
   ```
   The output's `dir` field is your canvas directory — session-scoped (`<cwd>/.pi/monet/<session-id>/`), never commit it. Use that exact `dir` for all artifact paths below. Override with `--dir DIR` only if the user asks.
2. Create or update artifacts with the normal `write`/`edit` tools: `<dir>/<name>.html`.
   - One self-contained file per artifact: inline CSS and JS. CDN libraries (unpkg, esm.sh, jsdelivr) are allowed.
   - The page reloads automatically on save; do not ask the user to refresh.
3. Runtime errors arrive automatically as `monet-errors` messages (pi bridge) once the page throws after a change and you go idle. Fix the file and save; no manual check needed. Without the bridge, drain them with `cli.js errors --wait 3000` and repeat until `[]`.
4. Verify visually: `node <skill-dir>/scripts/cli.js screenshot [--path FILE] [--full]` returns a PNG path — `read` it to see the rendered artifact. After an annotation job the bridge auto-sends you a screenshot; review it and fix any visual issues.
5. Multiple artifacts: `list` shows them, `open <file>` switches the visible one. Newest file is shown by default.

## Commands

| Command | Purpose |
|---|---|
| `start [--no-open]` | Start daemon + open browser; reuses a running one |
| `stop` | Stop daemon |
| `status` | Running state, URL, files, active artifact |
| `list` | Artifact files + active |
| `open <file>` | Show a specific artifact |
| `errors [--wait MS] [--path FILE]` | Drain captured console errors / uncaught exceptions (in pi the bridge pushes them automatically); `--wait` blocks until new errors arrive or timeout |
| `feedback [--wait MS]` | Drain user element annotations (in pi the bridge delivers them automatically) |
| `screenshot [--path FILE] [--full] [--selector CSS] [--pad N] [--width N] [--height N]` | Render the artifact in headless Chrome and save a PNG; returns its path to `read`. `--selector` clips to the element's bounding box (default padding 8px, tune with `--pad`); `--full` ignores `--selector` |
| `history [file]` | List versions (id / time / size / note); defaults to the active artifact |
| `undo [file]` | Roll back to the previous version |
| `restore <file> <id>` | Jump to a specific version |
| `note <file> <text>` | Label the latest version with a short note |

## User annotations (element picker)

The user can annotate elements two ways: **Alt+click** an element directly (Alt+hover highlights), or click **🎯 Annotate** in the viewer toolbar to enter picker mode and click elements. A comment popover opens; **Enter** sends (Shift+Enter for newline), Esc cancels.

- In pi, annotations arrive automatically as `monet-feedback` messages and trigger a turn: locate the element in the artifact file via the selector / code snippet and apply the change with `edit`. Runtime errors, if any, follow automatically.
- The picker shows the captured element and lets the user walk to a parent/child, so the selector is intentional. Apply visual changes (color / size / spacing) to the captured element itself; if a container is captured, style the container — do not guess a child element.
- Without the pi bridge, drain them manually: `cli.js feedback --wait 5000`.

## Design → implement workflow

The canvas doubles as an interactive design prototype: design the UI visually first, then implement it in the user's real project.

1. Build the UI as a canvas artifact and iterate with the user (comments, screenshots) until the design is right. Buildless and fast — ideal for design exploration.
2. When the user asks to implement it ("按这个实现" / "implement this"), treat the canvas artifact as the design spec:
   - `read` the artifact source for structure, styles, and behavior
   - `screenshot` it for the visual reference
   - reimplement it in the user's project using their framework (Vue/React/etc.) and design system
3. This is translation, not sync: reinterpret the design into the target stack rather than copying inline styles / vanilla JS verbatim. Production code goes in the user's repo; the canvas artifact stays session-private.

`/design <request>` activates this skill for a design task. `/monet [open|stop|status|shot]` is a user shortcut for direct canvas control without an agent turn.

## Version history & undo

Every save snapshots a version (30 per file, disk-backed in `.history/`). Versions carry a short note: comment-driven changes auto-use the comment text; undo/restore versions are labeled accordingly.

- Roll back with `cli.js undo [file]` (previous version) or `cli.js restore <file> <id>` (any version); `cli.js history [file]` lists them. The viewer also has undo + history buttons.
- When the user asks to revert ("恢复上一版" / "undo that"), run `undo`.
- After a manual (non-comment) edit, optionally label it: `cli.js note <file> "<short reason>"`.

## Rules

- Never start your own HTTP server or open the browser yourself; the daemon does both.
- Never write outside the canvas directory for artifacts (the `dir` returned by `start`; other sessions' subdirectories are off-limits too), and never read `.monet.json` / `.monet.log` (daemon internals).
- Keep artifacts self-contained; no build step, no local imports between artifact files.
- If `start` fails, read the `error` field and report it; do not retry in a loop.