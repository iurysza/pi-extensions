// Compact Pi's system prompt before forwarding it to blank-slate `agy acp`.
//
// `pi-agy-acp` launches `agy acp` with a blank-slate `--gemini-dir` (no global
// `~/.gemini/config` AGENTS.md, SOUL.md, skills, or MCPs) so Pi is the single
// source of truth for global context, SOUL.md, skills, and MCPs.
//
// `agy acp` STILL discovers workspace `<cwd>/AGENTS.md` (walking up to `.git`)
// and injects `<cwd>` in `<user_information>`, and runs its own native
// file/shell tools when `nativeTools` is true. This helper strips only those
// narrow overlaps plus Pi's internal `<docs>` block.

import fs from "node:fs";
import path from "node:path";

export interface CompactSystemPromptOptions {
	/** Workspace directory; `<cwd>/AGENTS.md` (and ancestor AGENTS.md up to the git root) is loaded natively by agy. */
	cwd?: string;
	/** True when agy runs its own native file/shell tools instead of bridging Pi's 7 builtins. */
	nativeTools?: boolean;
}

/** True when `filePath` is `<cwd>/AGENTS.md` or an ancestor `AGENTS.md` up to
 *  the git root, which agy acp loads natively from the workspace. */
function isWorkspaceAgentsMd(filePath: string, cwd: string): boolean {
	if (path.basename(filePath) !== "AGENTS.md") return false;
	const target = path.resolve(filePath);
	let dir = path.resolve(cwd);
	for (;;) {
		if (path.join(dir, "AGENTS.md") === target) return true;
		const parent = path.dirname(dir);
		if (parent === dir || fs.existsSync(path.join(dir, ".git"))) return false;
		dir = parent;
	}
}

/** Strip only the narrow sections that blank-slate `agy acp` already supplies
 *  natively (workspace AGENTS.md, `<cwd>`, Pi internal `<docs>`, and Pi's 7
 *  builtin tool lines when `nativeTools` is true). Keeps Pi's global
 *  AGENTS.md, `<soul>`, `<skills>`, `<addendum>`, `<mcp_servers>`, and OptMem
 *  intact as the single source of truth. */
export function compactSystemPromptForAgy(
	systemPrompt: string,
	opts: CompactSystemPromptOptions = {},
): string {
	if (!systemPrompt) return systemPrompt;
	const nativeTools = opts.nativeTools !== false;

	let out = systemPrompt;

	// 1. Pi harness documentation paths: irrelevant unless editing Pi itself.
	out = out.replace(/^<docs>\r?\n\s*Pi documentation[\s\S]*?^<\/docs>\r?\n?/gm, "");

	// 2. Deduplicate workspace AGENTS.md blocks that agy acp discovers natively
	//    from `cwd` up to `.git`. Global Pi AGENTS.md and external-dir AGENTS.md
	//    are preserved because blank-slate agy acp does not load ~/.gemini/config.
	if (opts.cwd) {
		const cwd = opts.cwd;
		out = out.replace(/^<project_context>([\s\S]*?)^<\/project_context>/gm, (_full, inner: string) => {
			const stripped = inner.replace(
				/<project_instructions\s+path="([^"]+)"\s*>([\s\S]*?)<\/project_instructions>\s*/g,
				(block, rawPath: string) => (isWorkspaceAgentsMd(path.resolve(rawPath), cwd) ? "" : block),
			);
			if (!/<project_instructions\b/.test(stripped)) return "";
			return `<project_context>${stripped}</project_context>`;
		});
	}

	// 3. Strip <cwd>: agy acp already includes Active Workspaces and Command
	//    Working Directory in <user_information> from session/new.cwd.
	out = out.replace(/^<cwd>\r?\n[\s\S]*?^<\/cwd>\r?\n?/gm, "");

	// 4. When agy uses its own native file/shell tools, remove Pi builtin-tool
	//    entries and reasoning-phrase rules that would otherwise contradict them.
	if (nativeTools) {
		out = out.replace(/<tools>([\s\S]*?)<\/tools>/g, (_full, inner: string) => {
			const filtered = inner.replace(/^- (?:read|bash|edit|write|grep|find|ls):.*\r?\n?/gm, "");
			return `<tools>${filtered}</tools>`;
		});
		out = out.replace(/<rules>([\s\S]*?)<\/rules>/g, (_full, inner: string) => {
			const filtered = inner.replace(
				/^- Always pass a "reasoning" phrase to (?:read|bash|edit|write|grep|find|ls):.*\r?\n?/gm,
				"",
			);
			return `<rules>${filtered}</rules>`;
		});
	}

	return out.replace(/\n{3,}/g, "\n\n").trim();
}
