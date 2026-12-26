import assert from "node:assert/strict";
import test from "node:test";
import { projectSlug, reloadLead } from "../../extensions/leader-key/reload-lead.ts";
import { buildEntries } from "../../extensions/leader-key/main.ts";

const HOME = "/Users/me";

function harness(cwd, result = { code: 0, stdout: "", stderr: "" }) {
	const calls = [];
	const notices = [];
	const pi = { exec: async (cmd, args) => { calls.push([cmd, args]); return result; } };
	const ctx = { cwd, ui: { notify: (message, level) => notices.push({ message, level }) } };
	return { pi, ctx, calls, notices };
}

test("slug resolves only for a direct ~/.projects/<slug> cwd", () => {
	assert.equal(projectSlug(`${HOME}/.projects/agent-infra`, HOME), "agent-infra");
	assert.equal(projectSlug(`${HOME}/.projects/agent-infra/`, HOME), "agent-infra");
	assert.equal(projectSlug(`${HOME}/.projects/agent-infra/artifacts`, HOME), undefined);
	assert.equal(projectSlug(`${HOME}/.projects`, HOME), undefined);
	assert.equal(projectSlug(`${HOME}/dev/worktrees/proj/feature`, HOME), undefined);
	assert.equal(projectSlug("/tmp/random", HOME), undefined);
	assert.equal(projectSlug(`${HOME}/.projects-old/x`, HOME), undefined);
});

test("non-project cwd notifies and never runs nexus", async () => {
	const h = harness(`${HOME}/dev/worktrees/pi-extensions/main`);
	await reloadLead(h.pi, h.ctx, HOME);
	assert.deepEqual(h.calls, []);
	assert.deepEqual(h.notices, [{ message: "Not a project Lead", level: "warning" }]);
});

test("project Lead runs nexus lead <slug> --reload --focus", async () => {
	const h = harness(`${HOME}/.projects/agent-infra`);
	await reloadLead(h.pi, h.ctx, HOME);
	assert.deepEqual(h.calls, [["nexus", ["lead", "agent-infra", "--reload", "--focus"]]]);
	assert.deepEqual(h.notices, []);
});

test("non-zero exit surfaces nexus's message as an error", async () => {
	const h = harness(`${HOME}/.projects/agent-infra`, { code: 1, stdout: "", stderr: "  lead is working\n" });
	await reloadLead(h.pi, h.ctx, HOME);
	assert.deepEqual(h.notices, [{ message: "lead is working", level: "error" }]);

	const quiet = harness(`${HOME}/.projects/agent-infra`, { code: 2, stdout: "  ", stderr: "" });
	await reloadLead(quiet.pi, quiet.ctx, HOME);
	assert.deepEqual(quiet.notices, [{ message: "Reload lead failed", level: "error" }]);
});

test("home menu key n is Reload lead", () => {
	const pi = { getCommands: () => [], exec: async () => ({ code: 0, stdout: "", stderr: "" }) };
	const entries = buildEntries(pi, {}, async () => {});
	const n = entries.filter((e) => e.type === "action" && e.key === "n");
	assert.equal(n.length, 1);
	assert.equal(n[0].label, "Reload lead");
});
