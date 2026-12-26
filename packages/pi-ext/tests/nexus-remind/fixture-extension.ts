// Loaded only by live.test.mjs: a dialog, a tool that needs approval, and a log of what happened.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
	const log = (event: string, data = {}) => appendFileSync(process.env.LAB_LOG!, `${JSON.stringify({ event, ...data })}\n`);
	pi.on("session_start", (event, ctx) => log("start", { reason: event.reason, id: ctx.sessionManager.getSessionId(), pid: process.pid }));
	pi.on("agent_settled", (event) => log("settled", { aborted: event.aborted }));
	pi.on("ui_prompt_start", () => log("dialog"));
	pi.registerCommand("ask", {
		description: "Open a dialog",
		handler: async (_args, ctx) => log("answer", { value: await ctx.ui.confirm("LAB DIALOG", "Continue?") }),
	});
	pi.registerTool({
		name: "gate", label: "Gate", description: "Needs approval", parameters: Type.Object({}),
		async execute(_id, _params, _signal, _update, ctx) {
			const value = await ctx.ui.confirm("LAB APPROVAL", "Run it?");
			log("approval", { value });
			return { content: [{ type: "text", text: String(value) }], details: {} };
		},
	});
}
