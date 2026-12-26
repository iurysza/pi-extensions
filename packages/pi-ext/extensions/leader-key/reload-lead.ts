import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActionItem } from "./types.js";

/** Slug when `cwd` is exactly `<home>/.projects/<slug>`, else undefined. */
export function projectSlug(cwd: string, home: string = os.homedir()): string | undefined {
	const rel = path.relative(path.join(home, ".projects"), path.resolve(cwd));
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) return undefined;
	return rel;
}

/** Replace this Lead via `nexus`; `nexus` guards and self-detaches, so errors return synchronously. */
export async function reloadLead(
	pi: Pick<ExtensionAPI, "exec">,
	ctx: Pick<ExtensionContext, "cwd" | "ui">,
	home?: string,
): Promise<void> {
	const slug = projectSlug(ctx.cwd, home);
	if (!slug) {
		ctx.ui.notify("Not a project Lead", "warning");
		return;
	}
	const res = await pi.exec("nexus", ["lead", slug, "--reload", "--focus"]);
	if (res.code !== 0) {
		ctx.ui.notify((res.stderr || res.stdout).trim() || "Reload lead failed", "error");
	}
}

export function reloadLeadEntry(pi: Pick<ExtensionAPI, "exec">): ActionItem & { type: "action" } {
	return {
		type: "action",
		key: "n",
		label: "Reload lead",
		description: "replace this project Lead with a fresh session",
		action: (ctx) => reloadLead(pi, ctx),
	};
}
