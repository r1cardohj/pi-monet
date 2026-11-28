import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import fs from "node:fs";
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

interface Feedback {
	path: string;
	selector: string;
	tag: string;
	text: string;
	html: string;
	comment: string;
	ts: number;
}

interface CanvasError {
	path: string;
	message: string;
	stack: string;
	count: number;
	ts: number;
}

function formatFeedback(items: Feedback[]): string {
	return items
		.map((f) =>
			[
				`📝 Monet comment (${f.path})`,
				`Element: ${f.selector}`,
				f.text ? `Text: "${f.text}"` : "",
				f.html ? `Code: ${f.html}` : "",
				`Comment: ${f.comment}`,
			]
				.filter(Boolean)
				.join("\n"),
		)
		.join("\n\n");
}

function formatErrors(items: CanvasError[]): string {
	return (
		"⚠️ Monet runtime errors:\n\n" +
		items
			.map(
				(e) =>
					`${e.path}: ${e.message}${e.count > 1 ? ` (×${e.count})` : ""}${e.stack ? `\n${e.stack}` : ""}`,
			)
			.join("\n\n")
	);
}

export default function (pi: ExtensionAPI) {
	let controller: AbortController | null = null;
	let daemon: { port: number; token: string } | null = null;
	let jobActive = false;
	let agentBusy = false;
	let textBuf = "";
	let textTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingErrors: CanvasError[] = [];
	let errorPushTimer: ReturnType<typeof setTimeout> | null = null;
	let lastJobFile = "";
	let monetDir = "";

	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

	function post(event: Record<string, unknown>) {
		if (!daemon) return;
		fetch(`http://127.0.0.1:${daemon.port}/api/agent-event`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-monet-token": daemon.token },
			body: JSON.stringify(event),
		}).catch(() => {});
	}

	function flushText() {
		if (textTimer) {
			clearTimeout(textTimer);
			textTimer = null;
		}
		if (textBuf) post({ kind: "text", tail: textBuf.slice(-400) });
	}

	function pushErrors() {
		if (!pendingErrors.length) return;
		const items = pendingErrors;
		pendingErrors = [];
		pi.sendMessage(
			{
				customType: "monet-errors",
				content:
					formatErrors(items) +
					`\n\nFix the artifact(s) under ${monetDir}/ and save; the page hot-reloads automatically.`,
				display: true,
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}

	function scheduleErrorPush() {
		if (errorPushTimer) clearTimeout(errorPushTimer);
		errorPushTimer = setTimeout(() => {
			errorPushTimer = null;
			if (!agentBusy) pushErrors();
		}, 1500);
	}

	async function autoScreenshot(file: string) {
		try {
			const out = await new Promise<string>((resolve, reject) => {
				const child = spawn(
					process.execPath,
					[CLI, "screenshot", "--dir", monetDir, "--path", file],
					{ stdio: ["ignore", "pipe", "pipe"] },
				);
				let o = "";
				child.stdout.on("data", (d) => (o += d));
				child.on("error", reject);
				child.on("close", () => resolve(o));
			});
			const parsed = JSON.parse(out.trim()) as { path?: string };
			if (!parsed.path) return;
			const data = fs.readFileSync(parsed.path).toString("base64");
			pi.sendUserMessage(
				[
					{ type: "text", text: `Visual check of ${file} after your changes — review the rendering:` },
					{ type: "image", data, mimeType: "image/png" },
				],
				{ deliverAs: "followUp" },
			);
		} catch {}
	}

	pi.on("agent_start", async () => {
		agentBusy = true;
	});

	pi.on("tool_execution_start", async (event) => {
		if (!jobActive) return;
		const a = (event.args ?? {}) as Record<string, unknown>;
		post({
			kind: "tool",
			id: event.toolCallId,
			name: event.toolName,
			summary: String(a.path ?? a.command ?? a.query ?? "").slice(0, 100),
			state: "start",
		});
	});

	pi.on("tool_execution_end", async (event) => {
		if (!jobActive) return;
		post({ kind: "tool", id: event.toolCallId, name: event.toolName, state: "end", isError: !!event.isError });
	});

	pi.on("message_start", async (event) => {
		if (jobActive && event.message.role === "assistant") textBuf = "";
	});

	pi.on("message_update", async (event) => {
		if (!jobActive) return;
		const e = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
		if (e?.type !== "text_delta" || typeof e.delta !== "string") return;
		textBuf += e.delta;
		if (!textTimer) {
			textTimer = setTimeout(() => {
				textTimer = null;
				post({ kind: "text", tail: textBuf.slice(-400) });
			}, 250);
		}
	});

	pi.on("message_end", async (event) => {
		if (jobActive && event.message.role === "assistant") flushText();
	});

	pi.on("agent_settled", async (event) => {
		agentBusy = false;
		if (jobActive) {
			jobActive = false;
			flushText();
			post({ kind: "job_end", aborted: !!event.aborted });
			if (!event.aborted && lastJobFile) void autoScreenshot(lastJobFile);
		}
		if (errorPushTimer) {
			clearTimeout(errorPushTimer);
			errorPushTimer = null;
		}
		pushErrors();
	});

	pi.on("session_start", async (_event, ctx) => {
		controller?.abort();
		controller = new AbortController();
		const signal = controller.signal;
		const cwd = ctx.cwd;
		// Custom session ids (--session-id / SDK) may contain path separators.
		const sessionId = ctx.sessionManager.getSessionId().replace(/[^a-zA-Z0-9_-]/g, "-");
		monetDir = path.join(cwd, ".pi", "monet", sessionId);

		(async () => {
			while (!signal.aborted) {
				let state: { port: number; token: string } | null = null;
				try {
					state = JSON.parse(
						fs.readFileSync(path.join(monetDir, ".monet.json"), "utf8"),
					);
				} catch {}
				if (!state) {
					daemon = null;
					await sleep(2000);
					continue;
				}
				daemon = state;
				try {
					const res = await fetch(`http://127.0.0.1:${state.port}/api/feedback?wait=25000`, {
						headers: { "x-monet-token": state.token },
						signal,
					});
					const data = (await res.json()) as { feedback?: Feedback[] };
					if (data.feedback?.length) {
						lastJobFile = data.feedback[0].path;
						if (!jobActive) {
							jobActive = true;
							textBuf = "";
							post({ kind: "job_start" });
						}
						pi.sendMessage(
							{
								customType: "monet-feedback",
								content:
									formatFeedback(data.feedback) +
									`\n\nApply the comments above to the matching files under ${monetDir}/ (locate elements by selector / code snippet).`,
								display: true,
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					}
				} catch {
					if (signal.aborted) break;
					await sleep(2000);
				}
			}
		})();

		(async () => {
			while (!signal.aborted) {
				if (!daemon) {
					await sleep(2000);
					continue;
				}
				try {
					const res = await fetch(`http://127.0.0.1:${daemon.port}/api/errors?wait=25000`, {
						headers: { "x-monet-token": daemon.token },
						signal,
					});
					const data = (await res.json()) as { errors?: CanvasError[] };
					if (data.errors?.length) {
						pendingErrors.push(...data.errors);
						if (!agentBusy) scheduleErrorPush();
					}
				} catch {
					if (signal.aborted) break;
					await sleep(2000);
				}
			}
		})();
	});

	pi.on("session_shutdown", async () => {
		controller?.abort();
		controller = null;
	});
}