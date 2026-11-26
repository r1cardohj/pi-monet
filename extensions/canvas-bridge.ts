import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import path from "node:path";

interface Feedback {
	path: string;
	selector: string;
	tag: string;
	text: string;
	html: string;
	comment: string;
	ts: number;
}

function format(items: Feedback[]): string {
	return items
		.map((f) =>
			[
				`📝 Canvas comment (${f.path})`,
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

export default function (pi: ExtensionAPI) {
	let controller: AbortController | null = null;
	let daemon: { port: number; token: string } | null = null;
	let jobActive = false;
	let textBuf = "";
	let textTimer: ReturnType<typeof setTimeout> | null = null;

	function post(event: Record<string, unknown>) {
		if (!daemon) return;
		fetch(`http://127.0.0.1:${daemon.port}/api/agent-event`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-canvas-token": daemon.token },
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
		if (!jobActive) return;
		jobActive = false;
		flushText();
		post({ kind: "job_end", aborted: !!event.aborted });
	});

	pi.on("session_start", async (_event, ctx) => {
		controller?.abort();
		controller = new AbortController();
		const signal = controller.signal;
		const cwd = ctx.cwd;

		(async () => {
			while (!signal.aborted) {
				let state: { port: number; token: string } | null = null;
				try {
					state = JSON.parse(
						fs.readFileSync(path.join(cwd, ".pi", "canvas", ".canvas.json"), "utf8"),
					);
				} catch {}
				if (!state) {
					daemon = null;
					await new Promise((r) => setTimeout(r, 2000));
					continue;
				}
				daemon = state;
				try {
					const res = await fetch(`http://127.0.0.1:${state.port}/api/feedback?wait=25000`, {
						headers: { "x-canvas-token": state.token },
						signal,
					});
					const data = (await res.json()) as { feedback?: Feedback[] };
					if (data.feedback?.length) {
						if (!jobActive) {
							jobActive = true;
							textBuf = "";
							post({ kind: "job_start" });
						}
						pi.sendMessage(
							{
								customType: "canvas-feedback",
								content:
									format(data.feedback) +
									"\n\nApply the comments above to the matching files under .pi/canvas/ (locate elements by selector / code snippet), then verify with canvas errors.",
								display: true,
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					}
				} catch {
					if (signal.aborted) break;
					await new Promise((r) => setTimeout(r, 2000));
				}
			}
		})();
	});

	pi.on("session_shutdown", async () => {
		controller?.abort();
		controller = null;
	});
}