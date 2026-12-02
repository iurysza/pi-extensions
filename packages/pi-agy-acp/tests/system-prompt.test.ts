import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compactSystemPromptForAgy } from "../src/system-prompt.js";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "agy-sysprompt-compact-"));
}

describe("compactSystemPromptForAgy", () => {
	it("preserves Pi global AGENTS.md, <soul>, <skills>, and <addendum> while stripping workspace AGENTS.md, <docs>, <cwd>, and Pi builtin tool lines", () => {
		const root = tmp();
		try {
			const agentDir = path.join(root, "pi-agent");
			const cwd = path.join(root, "repo");
			const extDir = path.join(root, "external");

			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(cwd, { recursive: true });
			fs.mkdirSync(extDir, { recursive: true });

			const globalRules = "# Global agent instructions\n\nAsk first before pushing.";
			fs.writeFileSync(path.join(agentDir, "AGENTS.md"), globalRules);
			fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Repo guide\nUse Node 20.");

			const raw = [
				"You are a coding assistant running inside pi.",
				"<tools>",
				"- bash: Execute bash commands",
				"- Agent: Launch sub-agents",
				"- web_search: Search the web",
				"</tools>",
				"<rules>",
				'- Always pass a "reasoning" phrase to read: state the GOAL/intent.',
				'- Always pass a "reasoning" phrase to bash: state the GOAL/intent.',
				"- Use Agent for broad exploration.",
				"</rules>",
				"<docs>",
				"Pi documentation (read only when asked):",
				"- Main documentation: /path/to/pi/README.md",
				"</docs>",
				"<addendum>",
				"<!-- vendor-model-context:start -->",
				"- You are running via blank-slate `agy acp` inside Pi.",
				"<!-- vendor-model-context:end -->",
				"</addendum>",
				"<project_context>",
				`<project_instructions path="${path.join(agentDir, "AGENTS.md")}">\n${globalRules}\n</project_instructions>`,
				`<project_instructions path="${path.join(cwd, "AGENTS.md")}">\n# Repo guide\nUse Node 20.\n</project_instructions>`,
				`<project_instructions path="${path.join(extDir, "AGENTS.md")}">\n# External context\nKeep me.\n</project_instructions>`,
				"</project_context>",
				"<skills>",
				"<available_skills><skill><name>adr</name></skill></available_skills>",
				"</skills>",
				"<cwd>",
				cwd,
				"</cwd>",
				"<soul>",
				"# SOUL.md",
				"Be direct.",
				"</soul>",
			].join("\n\n");

			const out = compactSystemPromptForAgy(raw, { cwd, nativeTools: true });

			// Pi owns global AGENTS.md, <soul>, <skills>, <addendum>, external AGENTS.md, and Pi-only tools.
			expect(out).toContain("Global agent instructions");
			expect(out).toContain("External context");
			expect(out).toContain("Keep me.");
			expect(out).toContain("<skills>");
			expect(out).toContain("<name>adr</name>");
			expect(out).toContain("<soul>");
			expect(out).toContain("Be direct.");
			expect(out).toContain("blank-slate `agy acp` inside Pi");
			expect(out).toContain("- Agent:");
			expect(out).toContain("Use Agent for broad exploration.");

			// Only narrow agy-side overlaps and Pi internal docs are stripped.
			expect(out).not.toContain("Repo guide");
			expect(out).not.toContain("<docs>");
			expect(out).not.toContain("<cwd>");
			expect(out).not.toContain("- bash:");
			expect(out).not.toContain('Always pass a "reasoning" phrase to read');
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("drops the entire <project_context> wrapper when only workspace AGENTS.md was present", () => {
		const root = tmp();
		try {
			const cwd = path.join(root, "repo");
			fs.mkdirSync(cwd, { recursive: true });
			fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Repo");

			const raw = `Intro\n\n<project_context>\n<project_instructions path="${path.join(cwd, "AGENTS.md")}">\n# Repo\n</project_instructions>\n</project_context>`;
			const out = compactSystemPromptForAgy(raw, { cwd, nativeTools: true });
			expect(out).toBe("Intro");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps Pi builtin rules when nativeTools is false", () => {
		const raw = [
			"<tools>\n- bash: Execute bash\n</tools>",
			'<rules>\n- Always pass a "reasoning" phrase to bash: goal.\n</rules>',
		].join("\n\n");
		const out = compactSystemPromptForAgy(raw, { nativeTools: false });
		assert.ok(out.includes("- bash: Execute bash"));
		assert.ok(out.includes('Always pass a "reasoning" phrase to bash'));
	});
});
