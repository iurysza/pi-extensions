import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Markdown, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clampLines } from "../../extensions/width-guard/index.ts";
import {
	alreadyNamed,
	buildLabelMap,
	cleanLabel,
	renderAgent,
	rewriteText,
	splitAddresses,
} from "../../extensions/agent-links/core.ts";
import agentLinks, {
	createRefresher,
	getLabels,
	installMarkdownPatch,
	rewriteTokens,
	setLabels,
} from "../../extensions/agent-links/index.ts";

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]8;;[^\x07]*\x07/g, "").trimEnd();
const identity = (t) => t;
const theme = {
	heading: identity, link: identity, linkUrl: identity, code: (t) => `\x1b[33m${t}\x1b[39m`,
	codeBlock: identity, codeBlockBorder: identity, quote: identity, quoteBorder: identity, hr: identity,
	listBullet: identity, bold: (t) => `\x1b[1m${t}\x1b[22m`, italic: (t) => `\x1b[3m${t}\x1b[23m`,
	strikethrough: identity, underline: identity,
};

const HC = {
	terminals: [
		{ address: "t22n", agent: "pi", state: "live", where: "Personal Assistant / 👑 Project Layer Lead" },
		{ address: "t28n", agent: "pi", parent: "t22n", name: "herdr-inbox-v2", state: "live", where: "Personal Assistant / 👑 Project Layer Lead" },
		{ address: "t242", agent: "env", parent: "t22n", state: "live", where: "Personal Assistant / 👑 Project Layer Lead" },
		{ address: "t1zw", agent: "pi", state: "live", where: "Finance / Sync & Portfolio" },
		{ address: "t1zy", agent: "pi", state: "live", where: "Finance / Sync & Portfolio" },
		{ address: "t1yf", agent: "zsh", state: "live", where: "dev / 1" },
		{ address: "t1v9", agent: "zsh", name: "zsh", state: "live" },
		{ address: "t99", agent: "pi", state: "finished", name: "old-worker" },
		{ address: "jetson/t7", agent: "pi", name: "sentinel", state: "live" },
	],
};
const LABELS = buildLabelMap(HC);

describe("label map", () => {
	it("strips leading emoji", () => {
		assert.equal(cleanLabel("👑 Project Layer Lead"), "Project Layer Lead");
		assert.equal(cleanLabel("  🤝  x  y "), "x y");
		assert.equal(cleanLabel(undefined), "");
	});

	it("prefers the name label, then the tab of a lone top-level terminal", () => {
		assert.equal(LABELS.get("t22n"), "Project Layer Lead");
		assert.equal(LABELS.get("t28n"), "herdr-inbox-v2");
		assert.equal(LABELS.get("jetson/t7"), "sentinel");
	});

	it("skips sub-agents without a name, shared tabs, numbered tabs, programs and dead terminals", () => {
		for (const a of ["t242", "t1zw", "t1zy", "t1yf", "t1v9", "t99"]) assert.equal(LABELS.has(a), false, a);
	});

	it("tolerates junk", () => {
		assert.equal(buildLabelMap(null).size, 0);
		assert.equal(buildLabelMap({ terminals: [null, { address: 3 }] }).size, 0);
	});
});

describe("address matching", () => {
	const r = (t) => strip(rewriteText(t, LABELS));

	it("rewrites live addresses", () => {
		assert.equal(r("asked t22n to rebase"), "asked Project Layer Lead·t22n to rebase");
		assert.equal(r("t22n."), "Project Layer Lead·t22n.");
		assert.equal(r("(t28n)"), "(herdr-inbox-v2·t28n)");
		assert.equal(r("ping jetson/t7 now"), "ping sentinel·jetson/t7 now");
	});

	it("dims only the separator and address", () => {
		assert.equal(renderAgent("Lead", "t22n"), "Lead\x1b[2m·t22n\x1b[22m");
		assert.equal(rewriteText("x t22n", LABELS, "\x1b[36m"), "x Project Layer Lead\x1b[2m·t22n\x1b[22m\x1b[36m");
	});

	it("leaves unknown, dead and glued addresses alone", () => {
		for (const t of ["herdr-t3", "herdr-t22n", "/t22n", "src/t22n", "t22nx_", "t22n-x", "x.t22n", "t99", "t3 t1zw", "#t22n", "at22n", "t22n/x"]) {
			assert.equal(rewriteText(t, LABELS), t, t);
		}
	});

	it("does not double-name", () => {
		for (const t of [
			"Project Layer Lead (t22n)",
			"Project Layer Lead [t22n]",
			"Project Layer Lead·t22n",
			"Project Layer Lead: t22n",
			"project layer lead t22n",
			"t22n (Project Layer Lead)",
		]) assert.equal(rewriteText(t, LABELS), t, t);
		assert.equal(alreadyNamed("hi ", " there", "Project Layer Lead"), false);
	});

	it("returns null when nothing is live", () => {
		assert.equal(splitAddresses("t22n", new Map()), null);
		assert.equal(splitAddresses("no address", LABELS), null);
	});
});

describe("markdown rendering", () => {
	setLabels(LABELS);
	installMarkdownPatch();
	const render = (text, width = 120) => new Markdown(text, 0, 0, theme).render(width).map(strip).join("\n");

	it("rewrites prose, lists, bold and headings", () => {
		assert.equal(render("asked t22n to rebase"), "asked Project Layer Lead·t22n to rebase");
		assert.match(render("- t28n done\n- other"), /herdr-inbox-v2·t28n done/);
		assert.match(render("**t22n** ok"), /Project Layer Lead·t22n ok/);
		assert.match(render("## Ask t22n"), /Ask Project Layer Lead·t22n/);
	});

	it("restores bold after the dimmed suffix", () => {
		const raw = new Markdown("**see t22n now**", 0, 0, theme).render(80)[0];
		assert.match(raw, /\x1b\[22m\x1b\[1m now/);
	});

	it("skips code spans, code blocks and links", () => {
		assert.equal(render("`t22n`"), "t22n");
		assert.match(render("```\nt22n\n```"), /^```\nt22n\n```$|t22n/);
		assert.doesNotMatch(render("```\nt22n\n```"), /Lead/);
		assert.doesNotMatch(render("[t22n](https://x.test)"), /Lead/);
		assert.doesNotMatch(render("see [ask t22n](https://x.test) ok"), /Lead/);
		assert.match(render("[x](https://x.test) and t22n"), /and Project Layer Lead·t22n/);
	});

	it("does not touch the source text or cached tokens", () => {
		const md = new Markdown("hi t22n", 0, 0, theme);
		md.render(80);
		assert.equal(md.text, "hi t22n");
		setLabels(new Map());
		md.invalidate();
		assert.equal(strip(md.render(80)[0]), "hi t22n");
		setLabels(LABELS);
		md.invalidate();
		assert.equal(strip(md.render(80)[0]), "hi Project Layer Lead·t22n");
	});

	it("is idempotent to install", () => {
		assert.equal(installMarkdownPatch(), true);
		assert.equal(render("t22n"), "Project Layer Lead·t22n");
	});

	it("keeps widths exact when wrapping and truncating", () => {
		const line = new Markdown("asked t22n to rebase quickly", 0, 0, theme).render(200)[0];
		const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
		assert.equal(visibleWidth(line), plain.length);
		assert.equal(visibleWidth("·"), 1);
		for (const w of [5, 12, 20, 25]) {
			for (const l of wrapTextWithAnsi(line, w)) assert.ok(visibleWidth(l) <= w, `${w}: ${JSON.stringify(l)}`);
			assert.ok(visibleWidth(truncateToWidth(line, w, "")) <= w);
			for (const l of new Markdown("asked t22n to rebase quickly", 1, 0, theme).render(w)) assert.ok(visibleWidth(l) <= w);
		}
		assert.ok(clampLines([line], 10).every((l) => visibleWidth(l) <= 10));
	});
});

describe("rewriteTokens", () => {
	it("returns the same array when nothing changes and never mutates", () => {
		const tokens = [{ type: "text", text: "t22n" }, { type: "codespan", text: "t22n" }];
		assert.equal(rewriteTokens(tokens, new Map(), ""), tokens);
		const out = rewriteTokens(tokens, LABELS, "");
		assert.notEqual(out, tokens);
		assert.equal(tokens[0].text, "t22n");
		assert.equal(out[1], tokens[1]);
		assert.equal(rewriteTokens(out, LABELS, ""), out);
	});
});

describe("refresher", () => {
	it("throttles, coalesces and reports only real changes", async () => {
		setLabels(new Map());
		let t = 0;
		let calls = 0;
		let changes = 0;
		const r = createRefresher({
			now: () => t,
			minIntervalMs: 10_000,
			run: async () => (calls++, JSON.stringify(HC)),
			onChange: () => changes++,
		});
		const [a, b] = [r.refresh(true), r.refresh(true)];
		assert.equal(await a, true);
		assert.equal(await b, true);
		assert.equal(calls, 1);
		assert.equal(getLabels().get("t22n"), "Project Layer Lead");
		t = 5_000;
		assert.equal(await r.refresh(), false);
		assert.equal(calls, 1);
		t = 20_000;
		assert.equal(await r.refresh(), false); // same map: no change event
		assert.equal(calls, 2);
		assert.equal(changes, 1);
	});

	it("keeps the last map when hc fails", async () => {
		setLabels(LABELS);
		const r = createRefresher({ run: async () => { throw new Error("no hc"); } });
		assert.equal(await r.refresh(true), false);
		assert.equal(getLabels(), LABELS);
		const bad = createRefresher({ run: async () => "not json" });
		assert.equal(await bad.refresh(true), false);
	});
});

describe("extension", () => {
	function fakePi() {
		const handlers = {};
		return { handlers, on: (name, fn) => { handlers[name] = fn; } };
	}

	it("does nothing outside Herdr", () => {
		const pi = fakePi();
		agentLinks(pi, {});
		assert.deepEqual(Object.keys(pi.handlers), []);
	});

	it("refreshes on session start without blocking and invalidates the TUI on change", async () => {
		setLabels(new Map());
		const pi = fakePi();
		let release;
		const gate = new Promise((res) => { release = res; });
		agentLinks(pi, { HC_TERMINAL_ID: "t1" }, async () => (await gate, JSON.stringify(HC)));
		assert.deepEqual(Object.keys(pi.handlers).sort(), ["message_start", "session_start", "turn_start"]);
		const tui = { invalidated: 0, renders: 0, invalidate() { this.invalidated++; }, requestRender() { this.renders++; } };
		const ctx = { hasUI: true, ui: { setWidget(_k, content) { if (typeof content === "function") content(tui, {}); } } };
		const result = pi.handlers.session_start({}, ctx);
		assert.equal(result, undefined); // returned synchronously
		assert.equal(getLabels().size, 0);
		release();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(getLabels().get("t22n"), "Project Layer Lead");
		assert.equal(tui.invalidated, 1);
		assert.equal(tui.renders, 1);
	});
});
