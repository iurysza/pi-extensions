import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import { AssistantMessageComponent, initTheme, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Text, TuiAltScreen, TuiMainScreen, VStack } from "@earendil-works/pi-tui";
import { chillRenderers, ChillState } from "../../../extensions/tool-presentation/tidy/chill.js";
import { ToolTimeline } from "../../../extensions/tool-presentation/tidy/timeline.js";
import { createThinkingCollapse, groupThinking, HIDDEN_THINKING } from "../../../extensions/tool-presentation/tidy/thinking-collapse.js";
import { rendererHarness } from "./renderer-harness.js";

initTheme("dark");
const proto = AssistantMessageComponent.prototype as any;
const native = { updateContent: proto.updateContent, render: proto.render };
let live: ReturnType<typeof createThinkingCollapse>[] = [];
const create = () => { const view = createThinkingCollapse(proto); live.push(view); return view; };
afterEach(() => { for (const view of live) view.dispose(); live = []; });
after(() => { Object.assign(proto, native); });

const think = (thinking = "pondering") => ({ type: "thinking", thinking });
const call = (id = "t") => ({ type: "toolCall", id, name: "read", arguments: {} });
const text = (value: string) => ({ type: "text", text: value });
const message = (content: any[], extra: any = {}) => ({ role: "assistant", content, stopReason: "toolUse", ...extra }) as any;
const assistant = (content: any[], hide = true, extra: any = {}) => new AssistantMessageComponent(message(content, extra), hide);
const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "").trimEnd();
const rows = (component: any, width = 60): string[] => component.render(width).map(strip);
const shown = (component: any, width = 60) => rows(component, width).filter(Boolean).map((line) => line.trim());

/** Pi's component tree: tui > document > [header, resources, chat]. */
function screen(...children: any[]) {
	const chat = new Container();
	for (const child of children) chat.addChild(child);
	const document = new Container();
	for (const child of [new Container(), new Container(), chat]) document.addChild(child);
	const tui = new Container();
	tui.addChild(document);
	return { tui, chat };
}
function click(chat: any, label: string | RegExp, width = 60) {
	const lines = rows(chat, width);
	const y = lines.findIndex((line) => typeof label === "string" ? line.trim() === label : label.test(line));
	assert.notEqual(y, -1, `no row ${label} in\n${lines.join("\n")}`);
	return chat.handleMouse({ type: "click", button: "left", x: 2, y, screenX: 2, screenY: y, width, height: lines.length });
}
const folded = () => ({ render: () => [], invalidate() {} });
const block = (label: string) => ({ clicks: 0, render: () => ["", label], invalidate() {}, handleMouse() { this.clicks++; return { handled: true }; } });

test("groupThinking moves tool calls behind thinking and stops at text", () => {
	const a = think("a"), b = think("b"), c = think("c"), t = call(), prose = text("hi");
	const content = [a, t, think("  "), b, prose, text(" "), c];
	const before = structuredClone(content);
	const grouped = groupThinking(content);
	assert.deepEqual(grouped.counts, [2, 1]);
	assert.deepEqual(grouped.content.filter((x: any) => x.thinking?.trim() || x.text?.trim()), [a, b, prose, c]);
	assert.equal(grouped.content.length, content.length);
	assert.deepEqual(content, before);
});

test("one message: tool calls between hidden thinking collapse to one counted line", () => {
	create().attach(undefined);
	const source = message([think("one"), call("1"), think("two"), call("2"), think("three")]);
	const before = structuredClone(source);
	const component = new AssistantMessageComponent(source, true);
	assert.deepEqual(rows(component), ["", " Thinking... ×3"]);
	const plainPi = assistant([]);
	native.updateContent.call(plainPi, message([think(), call()]));
	assert.deepEqual(component.render(60).map((line) => line.replace(" ×3", "").trimEnd()), plainPi.render(60).map((line) => line.trimEnd()), "keeps Pi's own styling and padding");
	assert.deepEqual(source, before);
	assert.equal((component as any).lastMessage, source);
	assert.deepEqual(shown(assistant([think()])), ["Thinking..."]);

	component.setHideThinkingBlock(false);
	assert.deepEqual(shown(component), ["one", "two", "three"]);
	component.setHideThinkingBlock(true);
	assert.deepEqual(shown(component), ["Thinking... ×3"]);
	component.setHiddenThinkingLabel("Costs $& …");
	assert.deepEqual(shown(component), ["Costs $& … ×3"]);
	component.setHiddenThinkingLabel("");
	assert.deepEqual(rows(component), []);
});

test("one message: text keeps thinking runs apart, each with its own click", () => {
	create().attach(undefined);
	const component = assistant([think("one"), call(), think("two"), text("prose"), think("three")]);
	assert.deepEqual(shown(component), ["Thinking... ×2", "prose", "Thinking..."]);
	assert.equal((component as any)[HIDDEN_THINKING], undefined);
	click(component, "Thinking... ×2");
	assert.deepEqual(shown(component), ["one", "two", "prose", "Thinking..."]);
	click(component, "one");
	assert.deepEqual(shown(component), ["Thinking... ×2", "prose", "Thinking..."]);
});

test("metadata marks only messages that show nothing but hidden thinking", () => {
	create().attach(undefined);
	const state = (component: any) => component[HIDDEN_THINKING];
	const pure = assistant([think(), call(), think()]);
	assert.equal(state(pure).pure, true);
	assert.equal(state(pure).count, 2);
	click(pure, "Thinking... ×2");
	assert.equal(state(pure).pure, false, "expanded");
	for (const component of [
		assistant([think()], false),
		assistant([think(), text("hi")]),
		assistant([call()]),
		assistant([think()], true, { stopReason: "length" }),
		assistant([think()], true, { stopReason: "error", errorMessage: "boom" }),
		assistant([think()], true, { stopReason: "aborted" }),
	]) assert.equal(state(component), undefined);
});

test("seven turns with chill-folded tool cards collapse to one line above the summary", () => {
	const chill = new ChillState(true, new ToolTimeline(), 0);
	const definition = {
		name: "read", renderShell: "self",
		...chillRenderers({ renderCall: () => new Text("", 0, 0), renderResult: () => new Text("card", 0, 0) } as any, chill),
	} as any;
	const ui = { requestRender() {} } as any;
	const children = Array.from({ length: 7 }, (_, i) => {
		const tool = new ToolExecutionComponent("read", `${i}`, {}, {}, definition, ui, process.cwd());
		tool.updateResult({ content: [], isError: false } as any);
		chill.finish(`${i}`, "read", {});
		return [assistant([think(`thought ${i}`), call(`${i}`)]), tool];
	}).flat();
	const { tui, chat } = screen(...children);
	// Drawn before the hook exists, like a restored session.
	assert.equal(shown(chat).filter((line) => line === "Thinking...").length, 7);
	assert.equal(create().attach(tui), true);
	const lines = shown(chat);
	assert.equal(lines.length, 2, lines.join("\n"));
	assert.equal(lines[0], "Thinking... ×7");
	assert.match(lines[1]!, /read 7/);
	assert.equal(chat.render(60), chat.render(60), "unchanged frames keep Pi's shared line array");

	click(chat, /read 7/);
	assert.equal(shown(chat).filter((line) => line === "Thinking...").length, 7, "open tool cards separate the thinking again");
	click(chat, /read 7/);
	assert.equal(shown(chat)[0], "Thinking... ×7");
});

test("visible output between messages breaks the run", () => {
	const breakers: [any, string][] = [
		[block("card"), "card"],
		[new UserMessageComponent("hello"), "hello"],
		[assistant([text("prose")]), "prose"],
	];
	for (const [breaker, label] of breakers) {
		const { tui, chat } = screen(assistant([think()]), folded(), assistant([think()]), breaker, assistant([think()]));
		create().attach(tui);
		assert.deepEqual(shown(chat), ["Thinking... ×2", label, "Thinking..."]);
	}
});

test("a plain container between messages breaks the run only when it draws something", () => {
	const between = new Container();
	const { tui, chat } = screen(assistant([think()]), between, assistant([think()]));
	create().attach(tui);
	assert.deepEqual(shown(chat), ["Thinking... ×2"]);
	between.addChild(block("card"));
	assert.deepEqual(shown(chat), ["Thinking...", "card", "Thinking..."]);
	between.clear();
	assert.deepEqual(shown(chat), ["Thinking... ×2"]);
});

test("folds with the child record of Pi 1.10 and of Pi 1.11", () => {
	const recorders: ((parts: string[][]) => object)[] = [
		(parts) => ({ parts }),
		(parts) => ({ entries: parts.map((lines) => ({ kind: "lines", lines })) }),
	];
	for (const record of recorders) {
		const { tui, chat } = screen(assistant([think()]), folded(), assistant([think()]), block("card"), assistant([think()]));
		(chat as any).render = function (width: number) {
			const parts = this.children.map((child: any) => child.render(width));
			this.childLines = { children: [...this.children], ...record(parts) };
			return parts.flat();
		};
		create().attach(tui);
		assert.deepEqual(shown(chat), ["Thinking... ×2", "card", "Thinking..."]);
	}
});

test("a click expands the whole run, a second click folds it, and rows below stay aligned", () => {
	const below = block("below");
	const { tui, chat } = screen(assistant([think("a"), call(), think("b")]), folded(), assistant([think("c")]), folded(), assistant([think("d")]), below);
	create().attach(tui);
	assert.deepEqual(shown(chat), ["Thinking... ×4", "below"]);
	click(chat, "below");
	assert.equal(below.clicks, 1);
	click(chat, "Thinking... ×4");
	assert.deepEqual(shown(chat), ["a", "b", "c", "d", "below"]);
	click(chat, "below");
	assert.equal(below.clicks, 2);
	click(chat, "c");
	assert.deepEqual(shown(chat), ["Thinking... ×4", "below"]);
	click(chat, "below");
	assert.equal(below.clicks, 3);
});

test("streaming updates grow the run, and text takes the message out of it", () => {
	const { tui, chat } = screen(assistant([think()]));
	create().attach(tui);
	const streaming = new AssistantMessageComponent(undefined, true);
	chat.addChild(streaming);
	assert.deepEqual(shown(chat), ["Thinking..."]);
	streaming.updateContent(message([think("x")]), true);
	assert.deepEqual(shown(chat), ["Thinking... ×2"]);
	streaming.updateContent(message([think("x"), call(), think("y")]), true);
	assert.deepEqual(shown(chat), ["Thinking... ×3"]);
	chat.invalidate();
	assert.deepEqual(shown(chat), ["Thinking... ×3"]);
	streaming.updateContent(message([think("x"), call(), think("y"), text("done")]), false);
	assert.deepEqual(shown(chat), ["Thinking...", "Thinking... ×2", "done"]);
	for (const child of chat.children as any[]) child.setHideThinkingBlock(false);
	assert.deepEqual(shown(chat), ["pondering", "x", "y", "done"]);
});

test("reload wraps once, a stale owner cannot switch it off, and dispose restores Pi's drawing", () => {
	const { tui, chat } = screen(assistant([think(), call(), think()]), folded(), assistant([think()]));
	const nativeRows = shown(chat);
	const first = create();
	first.attach(tui);
	const wrapped = [proto.updateContent, proto.render, chat.render];
	first.attach(tui);
	const second = create();
	const headless = create();
	headless.dispose();
	assert.deepEqual(shown(chat), ["Thinking... ×3"], "a session that never attached changes nothing");
	second.attach(tui);
	assert.deepEqual([proto.updateContent, proto.render, chat.render], wrapped);
	first.dispose();
	assert.deepEqual(shown(chat), ["Thinking... ×3"]);
	second.dispose();
	assert.deepEqual(shown(chat), nativeRows);
	second.attach(tui);
	assert.deepEqual(shown(chat), ["Thinking... ×3"]);
});

test("unknown Pi shapes fall back to native drawing", () => {
	assert.equal(createThinkingCollapse(undefined).attach({}), false);
	assert.equal(createThinkingCollapse({}).attach({}), false);
	const view = create();
	for (const tui of [undefined, {}, { children: [] }, { children: [new Container()] }]) assert.equal(view.attach(tui), false);

	const { tui, chat } = screen(assistant([think("a")]), assistant([think("b")]));
	view.attach(tui);
	assert.deepEqual(shown(chat), ["Thinking... ×2"]);
	(chat.children[0] as any)[HIDDEN_THINKING].show = () => { throw new Error("changed"); };
	chat.addChild(assistant([think("c")]));
	assert.equal(shown(chat).length, 3, "every message is visible again");

	const odd = assistant([]) as any;
	const get = odd.thinkingVisibilityOverrides.get;
	let calls = 0;
	// Pi reads the override once per run; the second read is ours.
	odd.thinkingVisibilityOverrides.get = function (key: number) { if (++calls === 2) throw new Error("changed"); return get.call(this, key); };
	odd.updateContent(message([think("a"), call(), think("b")]));
	assert.deepEqual(shown(odd), ["Thinking...", "Thinking..."]);
});

test("both Pi renderers draw one line, and a real fullscreen mouse click expands it", async () => {
	for (const Renderer of [TuiMainScreen, TuiAltScreen]) {
		let output = "";
		let input: (data: string) => void = () => {};
		const terminal = new Proxy({ columns: 60, rows: 20, kittyProtocolActive: false } as any, {
			get: (target, key) => key === "write" ? (data: string) => { output += data; }
				: key === "start" ? (onInput: typeof input) => { input = onInput; }
				: key in target ? target[key] : () => undefined,
		});
		const { tui: tree } = screen(assistant([think("alpha"), call(), think("beta")]), folded(), assistant([think("gamma")]), block("below"));
		const document = tree.children[0] as Container;
		const tui = new Renderer(terminal) as any;
		tui.addChild(document);
		tui.setLayoutRoot?.(new VStack([{ component: new ScrollView(document, { follow: "end", primary: true }), basis: 0, grow: 1, shrink: 1, minSize: 1 }]));
		assert.equal(create().attach(tui), true);
		const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
		tui.start();
		try {
			await settle();
			const drawn = strip(output);
			assert.equal(drawn.match(/Thinking\.\.\./g)?.length, 1, `${Renderer.name}: ${JSON.stringify(drawn)}`);
			assert.match(drawn, /Thinking\.\.\. ×3/);
			if (Renderer !== TuiAltScreen) continue;
			output = "";
			// Row 2, column 3: the line below Pi's leading spacer.
			input("\x1b[<0;3;2M");
			input("\x1b[<0;3;2m");
			await settle();
			for (const thought of ["alpha", "beta", "gamma"]) assert.ok(output.includes(thought), `${thought} in ${JSON.stringify(output)}`);
		} finally {
			tui.stop();
		}
	}
});

test("tidy attaches through the live TUI on session_start and lets go on shutdown", async () => {
	const { tui, chat } = screen(assistant([think()]), assistant([think()]));
	const harness = await rendererHarness({ chill: true });
	const widgets: unknown[] = [];
	const ctx = { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { setWidget(_key: string, content: any) { widgets.push(typeof content === "function" ? content(tui) : content); } } };
	await harness.emit("session_start", {}, { ...ctx, hasUI: false });
	assert.deepEqual(shown(chat), ["Thinking...", "Thinking..."]);
	await harness.emit("session_start", {}, ctx);
	assert.equal(widgets.at(-1), undefined, "the probe widget is removed");
	assert.deepEqual(shown(chat), ["Thinking... ×2"]);
	await harness.emit("session_shutdown", {}, ctx);
	assert.deepEqual(shown(chat), ["Thinking...", "Thinking..."]);
});
