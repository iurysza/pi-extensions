import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { LeaderKeyOverlay } from "../../extensions/leader-key/main.ts";
import { groupEntries } from "../../extensions/leader-key/layout.ts";
import { withHerdrNavigationPassthrough } from "../../extensions/leader-key/herdr-navigation.ts";
import {
	ALL_THINKING_LEVELS,
	filterSearchableItems,
	getSearchableWindow,
	getThinkingDescription,
	searchableSelect,
} from "../../extensions/leader-key/model-switcher.ts";

const inheritedHerdrPaneId = process.env.HERDR_PANE_ID;
delete process.env.HERDR_PANE_ID;
test.after(() => {
	if (inheritedHerdrPaneId === undefined) delete process.env.HERDR_PANE_ID;
	else process.env.HERDR_PANE_ID = inheritedHerdrPaneId;
});

const CTRL_H = "\b";
const CTRL_J = "\n";
const CTRL_K = "\v";
const CTRL_L = "\f";
const ENTER = "\r";
const SHIFT_ENTER = "\x1b[13;2u";
const UP = "\x1b[A";
const DOWN = "\x1b[B";

const noop = () => {};

function action(key, label) {
	return { key, label, action: noop };
}

function createOverlay(entries) {
	let selected;
	return {
		overlay: new LeaderKeyOverlay(entries, {}, (result) => {
			selected = result;
		}),
		selected: () => selected,
	};
}

function createSearchablePicker({
	alternateAction,
	items = [
		{ value: "first", label: "First", description: "First description" },
		{ value: "second", label: "Second", description: "Second description" },
	],
	theme = {},
} = {}) {
	let component;
	let settled = false;
	let renderRequests = 0;
	const ctx = {
		ui: {
			custom(factory) {
				return new Promise((resolve) => {
					component = factory(
						{ requestRender: () => renderRequests++ },
						theme,
						{},
						(value) => {
							settled = true;
							resolve(value);
						},
					);
				});
			},
		},
	};
	const result = searchableSelect(ctx, "Test picker", items, undefined, undefined, alternateAction);
	assert.ok(component, "picker component should be created synchronously");
	return {
		component,
		result,
		settled: () => settled,
		renderRequests: () => renderRequests,
	};
}

test("Herdr passthrough metadata follows the overlay lifetime", async (t) => {
	const tempDir = mkdtempSync(join(tmpdir(), "leader-key-navigation-"));
	const fakeHerdr = join(tempDir, "herdr");
	const logPath = join(tempDir, "calls.log");
	const previousBinPath = process.env.HERDR_BIN_PATH;
	const previousHc = process.env.HC_TERMINAL_ID;
	const previousHerdr = process.env.HERDR_ENV;
	delete process.env.HC_TERMINAL_ID;
	process.env.HERDR_ENV = "1";

	writeFileSync(fakeHerdr, `#!/bin/sh
if [ "$1 $2" = "pane current" ]; then
  printf '%s\\n' '{"result":{"pane":{"pane_id":"test:pane","workspace_id":"test"}}}'
  exit 0
fi
printf '%s\\n' "$*" >> "$HERDR_TEST_LOG"
`);
	chmodSync(fakeHerdr, 0o755);
	process.env.HERDR_PANE_ID = "test:pane";
	process.env.HERDR_BIN_PATH = fakeHerdr;
	process.env.HERDR_TEST_LOG = logPath;

	t.after(() => {
		delete process.env.HERDR_PANE_ID;
		delete process.env.HERDR_TEST_LOG;
		if (previousHc === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = previousHc;
		if (previousHerdr === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = previousHerdr;
		if (previousBinPath === undefined) delete process.env.HERDR_BIN_PATH;
		else process.env.HERDR_BIN_PATH = previousBinPath;
		rmSync(tempDir, { recursive: true, force: true });
	});

	let closeOverlay;
	const result = withHerdrNavigationPassthrough(() => new Promise((resolve) => {
		closeOverlay = resolve;
	}));

	const opened = readFileSync(logPath, "utf8").trim().split("\n");
	assert.deepEqual(opened, [
		`pane report-metadata test:pane --source pi-leader-key --token pi_leader_key_navigation=${process.pid}`,
	]);

	closeOverlay("closed");
	assert.equal(await result, "closed");

	const closed = readFileSync(logPath, "utf8").trim().split("\n");
	assert.deepEqual(closed, [
		`pane report-metadata test:pane --source pi-leader-key --token pi_leader_key_navigation=${process.pid}`,
		"pane report-metadata test:pane --source pi-leader-key --clear-token pi_leader_key_navigation",
	]);
});

test("Ctrl+J/K/H/L navigate groups and expanded palette entries", () => {
	const groupAction = action("a", "Group action");
	const firstChild = action("f", "First child");
	const secondChild = action("s", "Second child");
	const { overlay, selected } = createOverlay([
		{ type: "group", group: { key: "g", label: "Group", items: [groupAction] } },
		{
			type: "action",
			key: "e",
			label: "Expandable",
			action: noop,
			expandableItems: [firstChild, secondChild],
		},
	]);

	overlay.handleInput(CTRL_L);
	overlay.handleInput(CTRL_H);
	overlay.handleInput(CTRL_J);
	overlay.handleInput(CTRL_L);
	overlay.handleInput(CTRL_J);
	overlay.handleInput(CTRL_K);
	overlay.handleInput(CTRL_H);
	overlay.handleInput(CTRL_L);
	overlay.handleInput(CTRL_J);
	overlay.handleInput(CTRL_L);

	assert.equal(selected(), secondChild);
});

test("Ctrl+L runs plain palette actions and Ctrl+H closes the root", () => {
	const plain = action("p", "Plain");
	const selectedAction = createOverlay([{ type: "action", ...plain }]);
	selectedAction.overlay.handleInput(CTRL_L);
	assert.equal(selectedAction.selected()?.label, "Plain");
	assert.equal(selectedAction.selected()?.action, noop);

	const cancelled = createOverlay([{ type: "action", ...plain }]);
	cancelled.overlay.handleInput(CTRL_H);
	assert.equal(cancelled.selected(), null);
});

test("arrow, Tab, Enter, and Escape palette controls still work", () => {
	const firstChild = action("f", "First child");
	const secondChild = action("s", "Second child");
	const expanded = createOverlay([
		{
			type: "action",
			key: "e",
			label: "Expandable",
			action: noop,
			expandableItems: [firstChild, secondChild],
		},
	]);
	expanded.overlay.handleInput("\t");
	expanded.overlay.handleInput(DOWN);
	expanded.overlay.handleInput(UP);
	expanded.overlay.handleInput(ENTER);
	assert.equal(expanded.selected(), firstChild);

	const cancelled = createOverlay([{ type: "action", ...action("p", "Plain") }]);
	cancelled.overlay.handleInput("\x1b");
	assert.equal(cancelled.selected(), null);
});

test("home entries can be grouped twice without moving their actions", () => {
	const review = { type: "action", ...action("r", "Review") };
	const spec = { type: "group", group: { key: "c", label: "Spec", items: [action("s", "Spec action")] } };
	const home = [{ type: "action", ...action("e", "Extensions") }, review, spec];
	const build = groupEntries(home, { key: "b", label: "Build", children: ["c", "r"] });
	const nested = groupEntries(build, { key: "o", label: "More", children: ["b"] });
	assert.deepEqual(nested.map((entry) => entry.type === "group" ? entry.group.key : entry.key), ["e", "o"]);
	assert.deepEqual(nested[1].group.items[0].group.items, [spec, review]);
	assert.equal(home.length, 3);
	assert.throws(() => groupEntries(home, { key: "e", label: "Conflict", children: ["r"] }), /duplicate menu key e/);
	assert.throws(() => groupEntries(home, { key: "b", label: "Bad", children: ["r", "r"] }), /duplicate menu key b/);

	// Optional entries (e.g. "t" Writing style when --no-skills omits writing-style skills) are skipped cleanly.
	const withMissing = groupEntries(home, { key: "o", label: "More", children: ["t", "r"] });
	assert.deepEqual(withMissing.map((entry) => entry.type === "group" ? entry.group.key : entry.key), ["e", "c", "o"]);
	assert.deepEqual(withMissing[2].group.items, [review]);
	const allMissing = groupEntries(home, { key: "o", label: "More", children: ["t"] });
	assert.equal(allMissing.length, 3);

	const { overlay, selected } = createOverlay(nested);
	overlay.handleInput("o");
	overlay.handleInput("b");
	overlay.handleInput("c");
	overlay.handleInput(CTRL_H); // Build
	overlay.handleInput("r");
	assert.equal(selected()?.action, noop);
	assert.equal(selected()?.label, "Review");
});

test("nested Back restores the prior selection and nested expandable actions still work", () => {
	const first = action("f", "First");
	const second = action("s", "Second");
	const nested = [{ type: "group", group: { key: "o", label: "More", items: [
		{ type: "group", group: { key: "z", label: "Tools", items: [
			{ type: "action", key: "e", label: "Expandable", action: noop, expandableItems: [first, second] },
		] } },
	] } }];
	const { overlay, selected } = createOverlay(nested);
	overlay.handleInput("o");
	overlay.handleInput("z");
	overlay.handleInput(CTRL_H); // More
	overlay.handleInput(CTRL_H); // Root
	overlay.handleInput("o");
	overlay.handleInput("z");
	const theme = { fg: (_role, text) => text, bold: (text) => text };
	const rendered = new LeaderKeyOverlay(nested, theme, () => {});
	rendered.handleInput("o");
	rendered.handleInput("z");
	assert.match(rendered.render(80).join("\n"), /More › Tools/);
	overlay.handleInput("e");
	assert.equal(selected()?.label, "Expandable");

	const expanded = createOverlay(nested);
	expanded.overlay.handleInput("o");
	expanded.overlay.handleInput("z");
	expanded.overlay.handleInput("\t");
	expanded.overlay.handleInput(CTRL_J);
	expanded.overlay.handleInput(ENTER);
	assert.equal(expanded.selected(), second);
});

test("search ranks by relevance while empty search preserves grouped order", () => {
	const writing = { id: "writing-style", label: "Writing & voice", order: 0 };
	const planning = { id: "planning-architecture", label: "Planning & architecture", order: 1 };
	const browser = { id: "browser-automation", label: "Browser & automation", order: 5 };
	const items = [
		{ value: "skill:adr", label: "ADR", description: "Architecture decisions", category: planning },
		{ value: "skill:gpt-bridge", label: "gpt-bridge", description: "Review ChatGPT conversations", category: browser },
		{ value: "skill:technical-writing", label: "Technical writing", description: "Bridge ideas clearly", category: writing },
	];

	assert.deepEqual(
		filterSearchableItems(items, "bridge").map((item) => item.value),
		["skill:gpt-bridge", "skill:technical-writing"],
	);
	assert.deepEqual(
		filterSearchableItems(items, "").map((item) => item.value),
		["skill:technical-writing", "skill:adr", "skill:gpt-bridge"],
	);
});

test("picker groups browsing results and shows inline categories during search", async () => {
	const writing = { id: "writing-style", label: "Writing & voice", order: 0 };
	const planning = { id: "planning-architecture", label: "Planning & architecture", order: 1 };
	const picker = createSearchablePicker({
		items: [
			{ value: "adr", label: "ADR", category: planning },
			{ value: "bro", label: "Bro", category: writing },
		],
		theme: {
			fg: (_role, text) => text,
			bold: (text) => text,
		},
	});

	assert.match(picker.component.render(80).join("\n"), /── Writing & voice/);
	assert.match(picker.component.render(80).join("\n"), /── Planning & architecture/);
	for (const character of "planning") picker.component.handleInput(character);
	const filtered = picker.component.render(80).join("\n");
	assert.doesNotMatch(filtered, /Writing & voice/);
	assert.doesNotMatch(filtered, /── Planning & architecture/);
	assert.match(filtered, /> ADR  Planning & architecture/);
	picker.component.handleInput("\x1b");
	assert.equal(await picker.result, null);
});

test("only visible category dividers count toward the row budget", () => {
	const writing = { id: "writing-style", label: "Writing & voice", order: 0 };
	const planning = { id: "planning-architecture", label: "Planning & architecture", order: 1 };
	const items = [
		{ value: "bro", label: "Bro", category: writing },
		{ value: "rephrase", label: "Rephrase", category: writing },
		{ value: "adr", label: "ADR", category: planning },
	];

	const groupedWindow = getSearchableWindow(items, 0, 3);
	assert.deepEqual(groupedWindow.items.map((item) => item.value), ["bro", "rephrase"]);
	assert.equal(groupedWindow.endIndex, 2);

	const searchWindow = getSearchableWindow(items, 0, 3, false);
	assert.deepEqual(searchWindow.items.map((item) => item.value), ["bro", "rephrase", "adr"]);
	assert.equal(searchWindow.endIndex, 3);
});

test("Ctrl+J/K move and Ctrl+L expands then selects searchable items", async () => {
	const picker = createSearchablePicker();
	picker.component.handleInput(CTRL_J);
	picker.component.handleInput(CTRL_K);
	picker.component.handleInput(CTRL_J);
	picker.component.handleInput(CTRL_L);
	assert.equal(picker.settled(), false);
	assert.ok(picker.renderRequests() > 0);
	picker.component.handleInput(CTRL_L);

	assert.equal(await picker.result, "second");
});

test("Ctrl+H collapses a searchable item then goes back", async () => {
	const picker = createSearchablePicker();
	picker.component.handleInput(CTRL_L);
	picker.component.handleInput(CTRL_H);
	assert.equal(picker.settled(), false);
	picker.component.handleInput(CTRL_H);

	assert.equal(await picker.result, null);
});

test("searchable picker arrows, Backspace, Enter, Tab, and Shift+Enter still work", async () => {
	const selected = createSearchablePicker();
	selected.component.handleInput(DOWN);
	selected.component.handleInput(UP);
	selected.component.handleInput("z");
	selected.component.handleInput("\x7f");
	selected.component.handleInput(ENTER);
	assert.equal(await selected.result, "first");

	let alternateValue;
	const alternate = createSearchablePicker({
		alternateAction: {
			label: "open",
			run: (value) => {
				alternateValue = value;
			},
		},
	});
	alternate.component.handleInput("\t");
	assert.equal(alternate.settled(), false);
	alternate.component.handleInput(SHIFT_ENTER);
	assert.equal(await alternate.result, null);
	assert.equal(alternateValue, "first");
});

test("scoped-model thinking cycle includes max after xhigh", () => {
	assert.deepEqual(ALL_THINKING_LEVELS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	const xhigh = ALL_THINKING_LEVELS.indexOf("xhigh");
	assert.equal(ALL_THINKING_LEVELS[(xhigh + 1) % ALL_THINKING_LEVELS.length], "max");
	assert.equal(ALL_THINKING_LEVELS.indexOf("max") >= 0, true);
	assert.equal(getThinkingDescription("xhigh"), "Extra-high reasoning effort");
	assert.equal(getThinkingDescription("max"), "Maximum reasoning effort");
});

test("app or stale caller context never reports metadata to legacy Herdr", async (t) => {
	const { fixture } = await import("../../../herdr-ui/tests/fixtures.mjs");
	const saved = { ...process.env };
	t.after(() => {
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, saved);
	});
	const app = fixture(t, {}, { HC_TERMINAL_ID: "t1", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" });
	for (const key of Object.keys(process.env)) delete process.env[key];
	for (const [key, value] of Object.entries(app.env)) if (value !== undefined) process.env[key] = value;
	assert.equal(await withHerdrNavigationPassthrough(async () => "closed"), "closed");
	assert.deepEqual(app.calls().map(call => call.command), ["herdr-app"]);
	delete process.env.HC_TERMINAL_ID;
	process.env.HERDR_PANE_ID = "stale";
	assert.equal(await withHerdrNavigationPassthrough(async () => "closed"), "closed");
	assert.deepEqual(app.calls().at(-1).args, ["pane", "current"]);
	assert.equal(app.calls().some(call => call.args.includes("report-metadata")), false);
});
