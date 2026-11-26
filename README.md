# pi-canvas

Browser canvas for [pi](https://github.com/earendil-works/pi), delivered as an Agent Skills package (works with any agent that has bash).

The agent writes self-contained HTML files into `.pi/canvas/`; a local daemon watches the directory and hot-reloads a browser viewer over WebSocket. Runtime errors from the artifact page are captured and drained by the agent via `cli.js errors`, closing the self-correction loop.

## Install (pi)

Add the repo to `~/.pi/agent/settings.json`:

```json
{ "packages": ["../../project/pi-canvas"] }
```

Then `npm install` in this directory and `/reload` in pi.

## Manual use

```bash
node skills/pi-canvas/scripts/cli.js start          # daemon + browser
node skills/pi-canvas/scripts/cli.js status
node skills/pi-canvas/scripts/cli.js errors --wait 3000
node skills/pi-canvas/scripts/cli.js stop
```

## Design

- Files are the source of truth; the agent uses its native `write`/`edit` tools, so iterations are cheap targeted edits instead of full-content re-pushes.
- Daemon binds `127.0.0.1` only, random port, per-run token on every HTTP/WS request.
- Artifacts render in an iframe sandboxed without `allow-same-origin`.
- Daemon self-exits after 30 idle minutes with no browser connected.