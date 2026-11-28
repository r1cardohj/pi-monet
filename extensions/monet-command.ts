import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"skills",
	"monet",
	"scripts",
	"cli.js",
);

function runCli(args: string[], cwd: string, dir: string): Promise<{ data: any; raw: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [CLI, ...args, "--dir", dir], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		child.on("error", () => resolve({ data: null, raw: err || "spawn failed" }));
		child.on("close", () => {
			const raw = (out || err).trim();
			try {
				resolve({ data: JSON.parse(raw), raw });
			} catch {
				resolve({ data: null, raw });
			}
		});
	});
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("monet", {
		description: "Control the browser canvas: open | stop | status | shot | undo | history | restore",
		getArgumentCompletions: (prefix) => {
			const items = ["open", "stop", "status", "shot", "undo", "history", "restore"]
				.filter((s) => s.startsWith(prefix))
				.map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0] || "open";
			const rest = parts.slice(1);
			const cwd = ctx.cwd;
			// Custom session ids (--session-id / SDK) may contain path separators.
			const sessionId = ctx.sessionManager.getSessionId().replace(/[^a-zA-Z0-9_-]/g, "-");
			const dir = path.join(cwd, ".pi", "monet", sessionId);

			if (sub === "open") {
				const r = await runCli(["start"], cwd, dir);
				if (r.data?.running) ctx.ui.notify(`Canvas open: ${r.data.url}`, "info");
				else ctx.ui.notify(r.data?.error || r.raw || "Failed to open canvas", "error");
			} else if (sub === "stop") {
				const r = await runCli(["stop"], cwd, dir);
				ctx.ui.notify(r.data?.stopped ? "Canvas stopped" : "Canvas was not running", "info");
			} else if (sub === "status") {
				const r = await runCli(["status"], cwd, dir);
				if (r.data?.running) {
					ctx.ui.notify(
						`Running · ${r.data.files?.length ?? 0} artifacts · active: ${r.data.active ?? "none"}`,
						"info",
					);
				} else {
					ctx.ui.notify("Canvas not running", "info");
				}
			} else if (sub === "shot" || sub === "screenshot") {
				const r = await runCli(["screenshot", ...rest], cwd, dir);
				if (r.data?.path) ctx.ui.notify(`Screenshot saved: ${r.data.path}`, "info");
				else ctx.ui.notify(r.data?.error || r.raw || "Screenshot failed", "error");
			} else if (sub === "undo") {
				const r = await runCli(["undo", ...rest], cwd, dir);
				if (r.data?.id) ctx.ui.notify(`Undone → version #${r.data.id}`, "info");
				else ctx.ui.notify(r.data?.error || r.raw || "Nothing to undo", "warning");
			} else if (sub === "history") {
				const r = await runCli(["history", ...rest], cwd, dir);
				if (r.data?.versions) ctx.ui.notify(`${r.data.versions.length} versions · current #${r.data.current}`, "info");
				else ctx.ui.notify(r.data?.error || r.raw || "No history", "warning");
			} else if (sub === "restore") {
				const r = await runCli(["restore", ...rest], cwd, dir);
				if (r.data?.id) ctx.ui.notify(`Restored version #${r.data.id}`, "info");
				else ctx.ui.notify(r.data?.error || r.raw || "Restore failed", "error");
			} else {
				ctx.ui.notify("Usage: /monet [open|stop|status|shot|undo|history|restore] [file] [id]", "warning");
			}
		},
	});
}