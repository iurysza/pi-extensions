import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LeaderKeyOverlay } from "../../extensions/leader-key/main.ts";
import { buildSessionEntries } from "../../extensions/leader-key/session-actions.ts";

const dir = mkdtempSync(join(tmpdir(), "leader-session-"));
const savedPath = process.env.PI_HANDOFF_CONFIG;
process.env.PI_HANDOFF_CONFIG = join(dir, "pi-handoff.json");
test.after(() => {
	if (savedPath === undefined) delete process.env.PI_HANDOFF_CONFIG;
	else process.env.PI_HANDOFF_CONFIG = savedPath;
	rmSync(dir, { recursive: true, force: true });
});

const ALL = ["compact-model", "handoff", "pi-vcc"];

function menu({ commands = ALL, placement } = {}) {
	if (placement) writeFileSync(process.env.PI_HANDOFF_CONFIG, JSON.stringify({ defaultPlacement: placement }));
	else rmSync(process.env.PI_HANDOFF_CONFIG, { force: true });
	const sent = [];
	const notes = [];
	let draft = "my draft";
	const pi = {
		getCommands: () => commands.map((name) => ({ name })),
		sendUserMessage: (text, options) => sent.push({ text, options }),
	};
	const ctx = { hasUI: true, ui: { setEditorText: (text) => { draft = text; }, notify: (message) => notes.push(message) } };
	const session = buildSessionEntries(pi);
	const compaction = session.group.items.find((item) => item.group?.key === "c").group;
	return { session, compaction, ctx, sent, notes, draft: () => draft };
}

/** Types keys into the real overlay and runs what it selects. */
async function type(m, keys) {
	let selected;
	const overlay = new LeaderKeyOverlay([m.session], {}, (result) => { selected = result; });
	for (const key of keys) overlay.handleInput(key);
	assert.ok(selected, `${keys} selects an action`);
	await selected.action(m.ctx);
}

test("Session stays short, and Compaction holds the rest", () => {
	const m = menu();
	assert.deepEqual(m.session.group.items.map((item) => item.key ?? item.group.key), ["n", "s", "t", "f", "c"]);
	assert.deepEqual(m.compaction.items.map(({ key, label, description }) => [key, label, description]), [
		["c", "Compact now", "LLM summary; ⇧ with focus"],
		["h", "Handoff", "split; ⇧ tab"],
		["v", "Compact with VCC", "algorithmic summary"],
		["p", "Prepare summary", "warm background summary now"],
		["s", "Status", "models, thresholds & background state"],
		["o", "Compaction settings", "model, thresholds, exit & prompt"],
		["d", "Handoff settings", "placement, model & context"],
	]);
});

test("VCC is listed only when its command exists", () => {
	assert.deepEqual(menu({ commands: ["handoff"] }).compaction.items.map((item) => item.key), ["c", "h", "p", "s", "o", "d"]);
});

test("s c c compacts at once, and s c C waits for a focus", async (t) => {
	const m = menu();
	const typed = [];
	const emit = process.stdin.emit;
	process.stdin.emit = (event, data) => typed.push([event, data]);
	t.after(() => { process.stdin.emit = emit; });
	await type(m, "scc");
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(m.draft(), "/compact");
	assert.deepEqual(typed, [["data", "\r"]]);
	await type(m, "scC");
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(m.draft(), "/compact ");
	assert.equal(typed.length, 1);
	await type(m, "scv");
	assert.equal(m.draft(), "/pi-vcc");
	await new Promise((resolve) => setTimeout(resolve, 5));
});

test("s c h follows the default placement, and Shift picks the other", async () => {
	for (const [placement, other] of [["split", "tab"], ["tab", "split"]]) {
		const m = menu({ placement });
		assert.equal(m.compaction.items[1].description, `${placement}; ⇧ ${other}`);
		await type(m, "sch");
		assert.equal(m.draft(), "/handoff ");
		await type(m, "scH");
		assert.equal(m.draft(), `/handoff --${other} `);
	}
});

test("s c p, s, o and d run commands and keep the draft", async () => {
	const m = menu();
	for (const key of ["p", "s", "o", "d"]) await type(m, `sc${key}`);
	const options = { expandPromptTemplates: true };
	assert.deepEqual(m.sent, ["/compact-model prepare", "/compact-model", "/compact-model settings", "/handoff settings"].map((text) => ({ text, options })));
	assert.equal(m.draft(), "my draft");
});

test("without the commands, prepare and status warn and settings open directly", async () => {
	const m = menu({ commands: [] });
	await type(m, "scp");
	await type(m, "scs");
	assert.deepEqual(m.notes, Array(2).fill("Leader Key: /compact-model is not available"));
	let opened = 0;
	m.ctx.ui.custom = async () => { opened++; };
	await type(m, "sco");
	await type(m, "scd");
	assert.equal(opened, 2);
	assert.deepEqual(m.sent, []);
});
