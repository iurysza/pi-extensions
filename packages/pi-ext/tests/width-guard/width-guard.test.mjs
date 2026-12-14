import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Markdown, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import widthGuard, { MIN_RENDER_WIDTH, clampLines, installWidthGuard, narrowFrame } from "../../extensions/width-guard/index.ts";

const identity = (text) => text;
const theme = new Proxy({}, { get: () => identity });

function fakeTerminal(columns) {
	const writes = [];
	return {
		writes,
		columns,
		rows: 20,
		kittyProtocolActive: false,
		start() {}, stop() {}, async drainInput() {}, write(data) { writes.push(data); },
		moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {},
		clearScreen() {}, setTitle() {}, setProgress() {},
	};
}

// Reproduces the 13 Dec 2026 crash: Pi's italic thinking Markdown (paddingX=1) at width 2 renders
// "␠R␠" (3 columns), and the differential render throws "exceeds terminal width (3 > 2)".
function crashScenario(tui) {
	tui.addChild(new Markdown("Reading module files.", 1, 0, theme, { color: identity, italic: true }));
	tui.doRender();
	tui.addChild(new Markdown("All tests pass.", 1, 0, theme, { color: identity, italic: true }));
	tui.doRender();
}

describe("width guard", () => {
	it("reproduces the crash without the guard", () => {
		const tui = new TuiMainScreen(fakeTerminal(2), false, "/tmp");
		assert.throws(() => crashScenario(tui), /exceeds terminal width \(3 > 2\)/);
	});

	for (const columns of [1, 2, 3]) {
		it(`keeps rendering at width ${columns} with the guard`, () => {
			const terminal = fakeTerminal(columns);
			const tui = new TuiMainScreen(terminal, false, "/tmp");
			assert.equal(installWidthGuard(tui), true);
			assert.doesNotThrow(() => crashScenario(tui));
			assert.ok(terminal.writes.length > 0);
		});
	}

	it("is idempotent and ignores non-TUI values", () => {
		const tui = new TuiMainScreen(fakeTerminal(2), false, "/tmp");
		installWidthGuard(tui);
		const wrapped = tui.applyLineResets;
		installWidthGuard(tui);
		assert.equal(tui.applyLineResets, wrapped);
		assert.equal(installWidthGuard(undefined), false);
		assert.equal(installWidthGuard({}), false);
	});

	it("clamps only lines that overflow, and leaves images alone", () => {
		const image = "\x1b_Ga=T,f=100;AAAA\x1b\\";
		const lines = clampLines(["ok", "\x1b[3m abc \x1b[0m", image], 2);
		assert.equal(lines[0], "ok");
		assert.equal(visibleWidth(lines[1]), 2);
		assert.equal(lines[2], image);
	});

	it("installs through a widget factory on session start", () => {
		const handlers = new Map();
		widthGuard({ on: (event, handler) => handlers.set(event, handler) });
		const tui = new TuiMainScreen(fakeTerminal(2), false, "/tmp");
		const calls = [];
		const ui = {
			setWidget(key, content) {
				calls.push([key, typeof content]);
				if (typeof content === "function") assert.deepEqual(content(tui, theme).render(2), []);
			},
		};
		handlers.get("session_start")({}, { hasUI: true, ui });
		assert.deepEqual(calls, [["width-guard", "function"], ["width-guard", "undefined"]]);
		assert.doesNotThrow(() => crashScenario(tui));
	});

	it("skips the transcript below the minimum width and resumes when widened", () => {
		const terminal = fakeTerminal(2);
		const tui = new TuiMainScreen(terminal, false, "/tmp");
		let childRenders = 0;
		const long = "word ".repeat(2_000);
		tui.addChild({ render(width) { childRenders++; return [long.slice(0, width)]; }, invalidate() {} });
		installWidthGuard(tui);
		for (const width of [0, 1, 2, MIN_RENDER_WIDTH - 1]) {
			assert.deepEqual(tui.render(width), narrowFrame(width));
			for (const line of tui.render(width)) assert.ok(visibleWidth(line) <= width);
		}
		assert.doesNotThrow(() => tui.doRender());
		assert.equal(childRenders, 0, "children never render on a squeezed pane");
		assert.deepEqual(tui.render(MIN_RENDER_WIDTH), [long.slice(0, MIN_RENDER_WIDTH)]);
		assert.equal(childRenders, 1);
		terminal.columns = 80;
		assert.doesNotThrow(() => tui.doRender());
		assert.equal(childRenders, 2);
	});
});
