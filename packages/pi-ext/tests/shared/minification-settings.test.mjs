import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { COMPACTION_PROMPT_PRESETS, findPromptPreset } from "../../extensions/compaction-model/presets.ts";
import { modelItems, openMinificationSettings } from "../../extensions/shared/minification-settings.ts";

const UP = "\x1b[A", DOWN = "\x1b[B", RIGHT = "\x1b[C", LEFT = "\x1b[D", ESC = "\x1b", ENTER = "\r";
const theme = { fg: (_color, text) => text, bold: (text) => text };
const profile = { models: [{ model: "p/one", thinking: "low" }], backgroundThresholdPercent: 55, hardThresholdPercent: 70, compactOnExitMinTokens: 100_000 };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function open(t, { tab = "compaction", settings = profile, project, catalog, rows = 60 } = {}) {
	const root = mkdtempSync(join(tmpdir(), "minification-"));
	const saved = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_COMPACTION_MODEL_CONFIG", "PI_HANDOFF_CONFIG", "HERDR_PANE_ID"].map((key) => [key, process.env[key]]));
	for (const key of Object.keys(saved)) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
		rmSync(root, { recursive: true, force: true });
	});
	writeFileSync(join(root, "settings.json"), JSON.stringify({ compactionModel: settings }));
	if (catalog) writeFileSync(join(root, "model-catalog.json"), JSON.stringify({ entries: catalog }));
	if (project) {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(join(root, ".pi"));
		writeFileSync(join(root, ".pi", "settings.json"), JSON.stringify({ compactionModel: project }));
	}

	const events = [], answers = [], hidden = [], stack = [];
	const model = (provider, id) => ({ provider, id, name: id });
	const ctx = {
		cwd: root, hasUI: true, mode: "tui", isProjectTrusted: () => true, scopedModels: [{ model: model("p", "two") }],
		modelRegistry: { getAvailable: () => [model("p", "one"), model("p", "two"), model("q", "three")] },
		ui: {
			notify: (message) => answers.push({ notified: message }),
			input: async (title) => { answers.push({ title }); return ctx.answer; },
			editor: async (_title, prefill) => { answers.push({ prefill }); return ctx.answer; },
			custom: (factory, options) => new Promise((resolve) => {
				const component = factory({ requestRender() {}, terminal: { rows } }, theme, {}, (value) => { stack.pop(); resolve(value); });
				stack.push(component);
				options.onHandle?.({ setHidden: (value) => hidden.push(value) });
			}),
		},
	};
	let closed = false;
	const finished = openMinificationSettings({ events: { emit: (name) => events.push(name) } }, ctx, tab).then(() => { closed = true; });
	const press = async (...keys) => { for (const key of keys) { stack.at(-1).handleInput(key); await tick(); } };
	const screen = (width = 84) => stack.at(-1).render(width).join("\n");
	const read = (name) => (existsSync(join(root, name)) ? JSON.parse(readFileSync(join(root, name), "utf8")) : undefined);
	return {
		ctx, events, answers, hidden, press, screen, finished, closed: () => closed, depth: () => stack.length,
		value: (label) => screen(200).split("\n").find((line) => line.includes(` ${label} `))?.split("│").slice(-2)[0].trim(),
		row: async (label) => { for (let i = 0; i < 12; i++) await press(UP); for (let i = 0; i < 12 && !screen().includes(`› ${label} `); i++) await press(DOWN); assert.ok(screen().includes(`› ${label} `), label); },
		// In a picker: type the search, then Enter.
		pick: async (text) => press(...text, ENTER),
		compaction: () => read("pi-compaction-model.json"), handoff: () => read("pi-handoff.json"), settings: () => read("settings.json"),
	};
}

test("both tabs show their rows inside the frame", async (t) => {
	const s = await open(t);
	assert.match(s.screen(), /\[ Compaction \]\s+Handoff/);
	for (const [label, value] of [["Custom model", "on"], ["Primary model", "p/one"], ["Primary thinking", "low"], ["Fallback models", "none"], ["Background summary", "55%"],
		["Hard threshold", "70%"], ["Compact on exit", "100k tokens"], ["Reasons", "manual, threshold, overflow"], ["Attempt timeout", "90s"], ["Summary prompt", "Pi default"],
		["Reset overrides", "(using profile defaults)"]]) assert.equal(s.value(label), value, label);
	assert.match(s.screen(), /Saved in /);
	await s.press(RIGHT);
	assert.match(s.screen(), /Compaction\s+\[ Handoff \]/);
	for (const [label, value] of [["Default placement", "split"], ["Model selection", "ask"], ["Fixed model", "not set"], ["Include git state", "on"], ["Include working files", "on"],
		["Max working files", "5"], ["Include tasks", "on"], ["Save handoff artifact", "on"], ["Reset to defaults", "(using defaults)"]]) assert.equal(s.value(label), value, label);
	await s.press(LEFT, "\t", "\t");
	assert.match(s.screen(), /\[ Compaction \]/);
	for (const width of [84, 60, 40]) {
		const widths = new Set(s.screen(width).split("\n").map(visibleWidth));
		assert.ok(widths.size === 1 && Math.max(...widths) <= width, `${width}: ${[...widths]}`);
	}
	await s.press(ESC);
	await s.finished;
	assert.equal(s.closed(), true);
});

test("j, k, Ctrl+J and Ctrl+K move, and Ctrl+C and Ctrl+H close", async (t) => {
	const s = await open(t);
	await s.press("j", "\n");
	assert.match(s.screen(), /› Primary thinking/);
	await s.press("k", "\v", "\v");
	assert.match(s.screen(), /› Custom model/);
	assert.equal(s.compaction(), undefined);
	await s.press("\b");
	await s.finished;
	const other = await open(t);
	await other.press("\x03");
	await other.finished;
});

test("a short terminal scrolls instead of cutting the frame", async (t) => {
	const s = await open(t, { rows: 18 });
	await s.row("Reset overrides");
	const lines = s.screen().split("\n");
	assert.ok(lines.length <= 16, String(lines.length));
	assert.match(lines.at(-1), /[╯┘]/);
});

test("cycling saves to the override file only, and tells the session", async (t) => {
	const s = await open(t);
	await s.press(ENTER);
	assert.equal(s.value("Custom model"), "off");
	assert.equal(s.value("Primary model"), "p/one");
	await s.press(" ");
	assert.equal(s.value("Custom model"), "on");
	await s.row("Primary thinking");
	await s.press(ENTER);
	assert.equal(s.value("Primary thinking"), "medium");
	await s.row("Reasons");
	await s.press(ENTER);
	assert.deepEqual(s.compaction(), { enabled: true, models: [{ model: "p/one", thinking: "medium" }], reasons: ["threshold", "overflow"] });
	assert.deepEqual(s.settings(), { compactionModel: profile });
	assert.deepEqual(s.events, Array(4).fill("compaction-model:settings-changed"));
	await s.row("Reset overrides");
	assert.equal(s.value("Reset overrides"), "3 changed");
	await s.press(ENTER);
	assert.equal(s.compaction(), undefined);
	assert.equal(s.value("Primary thinking"), "low");
	assert.equal(s.events.length, 5);
});

test("a picker hides the settings and returns to them", async (t) => {
	const s = await open(t);
	await s.row("Primary model");
	await s.press(ENTER);
	assert.equal(s.depth(), 2);
	assert.deepEqual(s.hidden, [true]);
	await s.pick("three");
	assert.deepEqual(s.hidden, [true, false]);
	assert.equal(s.depth(), 1);
	assert.equal(s.value("Primary model"), "q/three");
	await s.press(ENTER, ESC);
	assert.equal(s.value("Primary model"), "q/three");
	assert.equal(s.events.length, 1);
});

test("fallback models can be added, removed and cleared", async (t) => {
	const s = await open(t);
	await s.row("Fallback models");
	await s.press(ENTER); await s.pick("add"); await s.pick("two");
	await s.press(ENTER); await s.pick("add"); await s.pick("three");
	assert.equal(s.value("Fallback models"), "2: p/two, q/three");
	await s.press(ENTER); await s.pick("add"); await s.pick("two");
	assert.match(s.screen(), /already in the list/);
	await s.press(ENTER); await s.pick("remove two");
	assert.deepEqual(s.compaction().models.map((entry) => entry.model), ["p/one", "q/three"]);
	await s.press(ENTER); await s.pick("clear");
	assert.deepEqual(s.compaction().models, profile.models);
});

test("thresholds must stay in order and in range", async (t) => {
	const s = await open(t);
	await s.row("Background summary");
	s.ctx.answer = "70";
	await s.press(ENTER); await s.pick("Custom");
	assert.match(s.screen(), /must start below the hard threshold \(70%\)/);
	for (const bad of ["5", "abc"]) {
		s.ctx.answer = bad;
		await s.press(ENTER); await s.pick("Custom");
		assert.match(s.screen(), /from 10 to 99/);
	}
	assert.equal(s.compaction(), undefined);
	s.ctx.answer = "66%";
	await s.press(ENTER); await s.pick("Custom");
	assert.equal(s.value("Background summary"), "66%");
	await s.row("Hard threshold");
	await s.press(ENTER); await s.pick("65%");
	assert.match(s.screen(), /must be above the background summary \(66%\)/);
	await s.press(ENTER); await s.pick("default");
	assert.equal(s.value("Hard threshold"), "Pi default");
	await s.row("Background summary");
	await s.press(ENTER); await s.pick("off");
	assert.deepEqual(s.compaction(), { backgroundThresholdPercent: null, hardThresholdPercent: null });
});

test("exit size, timeout and prompt accept text and refuse nonsense", async (t) => {
	const s = await open(t);
	await s.row("Compact on exit");
	s.ctx.answer = "lots";
	await s.press(ENTER); await s.pick("Custom");
	assert.match(s.screen(), /positive number of tokens/);
	s.ctx.answer = "120k";
	await s.press(ENTER); await s.pick("Custom");
	assert.equal(s.value("Compact on exit"), "120k tokens");
	await s.press(ENTER); await s.pick("off");
	assert.equal(s.value("Compact on exit"), "off");
	await s.row("Attempt timeout");
	s.ctx.answer = "0";
	await s.press(ENTER);
	assert.match(s.screen(), /positive number of seconds/);
	s.ctx.answer = "45";
	await s.press(ENTER);
	assert.equal(s.value("Attempt timeout"), "45s");
	await s.row("Summary prompt");
	s.ctx.answer = "MY PROMPT";
	await s.press(ENTER); await s.pick("Edit");
	assert.equal(s.value("Summary prompt"), "custom inline");
	s.ctx.answer = "/no/such/prompt.md";
	await s.press(ENTER); await s.pick("Set prompt");
	assert.equal(s.value("Summary prompt"), "file: /no/such/prompt.md");
	assert.match(s.screen(), /Saved, but: Could not read/);
	await s.press(ENTER); await s.pick("Pi default");
	assert.equal(s.value("Summary prompt"), "Pi default");
	assert.deepEqual(s.compaction(), { compactOnExitMinTokens: null, attemptTimeoutSeconds: 45, prompt: null, promptFile: null, promptPreset: null });
});

test("a prompt preset can be chosen, forked and cleared", async (t) => {
	const s = await open(t, { settings: { ...profile, promptFile: "p.md" } });
	const preset = findPromptPreset("factory-anchored");
	await s.row("Summary prompt");
	assert.equal(s.value("Summary prompt"), "file: p.md");
	await s.press(ENTER);
	for (const { label } of COMPACTION_PROMPT_PRESETS) assert.ok(s.screen().includes(label), label);
	assert.match(s.screen(), /Pi's built-in summary \+ Hermes extras/);
	assert.match(s.screen(), /Edit custom prompt…/);
	assert.match(s.screen(), /Set prompt file path…/);
	await s.pick("Factory anchored");
	assert.deepEqual(s.compaction(), { promptPreset: "factory-anchored" });
	assert.equal(s.value("Summary prompt"), "Factory anchored");

	// A cancelled edit keeps the preset; a saved one replaces it.
	s.ctx.answer = undefined;
	await s.press(ENTER);
	assert.match(s.screen(), /> Factory anchored/);
	await s.pick("Edit custom");
	assert.deepEqual(s.answers.at(-1), { prefill: preset.prompt });
	assert.deepEqual(s.compaction(), { promptPreset: "factory-anchored" });
	s.ctx.answer = "FORKED";
	await s.press(ENTER); await s.pick("Edit custom");
	assert.deepEqual(s.compaction(), { prompt: "FORKED" });
	assert.equal(s.value("Summary prompt"), "custom inline");
	await s.press(ENTER); await s.pick("Edit custom");
	assert.deepEqual(s.answers.at(-1), { prefill: "FORKED" });

	await s.press(ENTER); await s.pick("Lean");
	assert.deepEqual(s.compaction(), { promptPreset: "lean-fast" });
	await s.press(ENTER); await s.pick("Pi default");
	assert.deepEqual(s.compaction(), { prompt: null, promptFile: null, promptPreset: null });
	assert.equal(s.value("Summary prompt"), "Pi default");
});

test("without a primary model, the rows that need one say so", async (t) => {
	const s = await open(t, { settings: null });
	assert.equal(s.value("Custom model"), "off");
	await s.press(ENTER);
	assert.match(s.screen(), /Pick a primary model first/);
	assert.equal(s.compaction(), undefined);
	await s.row("Primary model");
	await s.press(ENTER); await s.pick("one");
	assert.equal(s.value("Custom model"), "on");
});

test("a project override is pointed out", async (t) => {
	const s = await open(t, { project: { hardThresholdPercent: 90 } });
	assert.match(s.screen(), /This project's \.pi\/settings\.json overrides compactionModel/);
	assert.equal(s.value("Hard threshold"), "70%");
});

test("handoff rows cycle, pick a fixed model and reset", async (t) => {
	const s = await open(t, { tab: "handoff" });
	await s.press(ENTER);
	await s.row("Model selection");
	await s.press(ENTER, ENTER);
	assert.match(s.screen(), /Pick a fixed model below/);
	await s.row("Fixed model");
	await s.press(ENTER); await s.pick("three"); await s.pick("xhigh");
	assert.equal(s.value("Fixed model"), "q/three (xhigh)");
	for (const label of ["Include git state", "Max working files", "Include tasks", "Save handoff artifact"]) { await s.row(label); await s.press(ENTER); }
	assert.deepEqual(s.handoff(), {
		defaultPlacement: "tab", modelSelection: "fixed", fixedModel: { provider: "q", model: "three", thinking: "xhigh" },
		includeGitState: false, maxWorkingFiles: 10, includeTasks: false, saveArtifact: false,
	});
	assert.deepEqual(s.events, []);
	await s.row("Reset to defaults");
	await s.press(ENTER);
	assert.equal(s.handoff(), undefined);
	assert.equal(s.value("Default placement"), "split");
});

test("models are grouped as catalog, scoped and the rest", async (t) => {
	const s = await open(t, { catalog: [{ nickname: "n", provider: "q", model: "three", thinking: "low" }] });
	assert.deepEqual(modelItems(s.ctx).map((item) => [item.value, item.category.id]), [["p/one", "available"], ["p/two", "scoped"], ["q/three", "catalog"]]);
});

test("nothing opens without a UI, and RPC clients get a message", async () => {
	const notes = [];
	const ui = { notify: (message) => notes.push(message), custom: () => assert.fail("opened") };
	await openMinificationSettings({}, { hasUI: false, ui }, "handoff");
	assert.deepEqual(notes, []);
	await openMinificationSettings({}, { hasUI: true, mode: "rpc", ui }, "handoff");
	assert.match(notes[0], /interactive terminal/);
});
