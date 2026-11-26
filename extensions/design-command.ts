import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("design", {
		description: "Design a UI in the canvas, then implement it in your project",
		handler: async (args, ctx) => {
			const request = args.trim();
			const message = request ? `/skill:pi-canvas ${request}` : "/skill:pi-canvas";
			pi.sendUserMessage(message, {
				expandPromptTemplates: true,
				...(ctx.isIdle() ? {} : { deliverAs: "followUp" }),
			});
		},
	});
}