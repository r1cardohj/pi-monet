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
				`📝 Canvas 评论（${f.path}）`,
				`元素: ${f.selector}`,
				f.text ? `文本: "${f.text}"` : "",
				f.html ? `代码: ${f.html}` : "",
				`评论: ${f.comment}`,
			]
				.filter(Boolean)
				.join("\n"),
		)
		.join("\n\n");
}

export default function (pi: ExtensionAPI) {
	let controller: AbortController | null = null;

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
					await new Promise((r) => setTimeout(r, 2000));
					continue;
				}
				try {
					const res = await fetch(`http://127.0.0.1:${state.port}/api/feedback?wait=25000`, {
						headers: { "x-canvas-token": state.token },
						signal,
					});
					const data = (await res.json()) as { feedback?: Feedback[] };
					if (data.feedback?.length) {
						pi.sendMessage(
							{
								customType: "canvas-feedback",
								content:
									format(data.feedback) +
									"\n\n请根据以上评论修改 .pi/canvas/ 下对应文件，用元素的 selector/代码片段定位，改完跑 canvas errors 检查。",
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