import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Markdown, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clampLines } from "../../extensions/width-guard/index.ts";
import {
	alreadyNamed,
	buildLabelMap,
	cleanLabel,
	needsDetail,
	renderAgent,
	rewriteText,
	soleAddress,
	splitAddresses,
} from "../../extensions/agent-links/core.ts";
import agentLinks, {
	createRefresher,
	getLabels,
	installMarkdownPatch,
	rewriteTokens,
	setLabels,
} from "../../extensions/agent-links/index.ts";
import { agentName } from "../../extensions/shared/agent-names.ts";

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

	it("skips code blocks, links and code spans that are more than one address", () => {
		for (const t of ["`hc send t22n hi`", "`nexus close agent-infra t22n`", "`src/t22n`", "`herdr-t3`", "`t22n-x`", "`t99`", "`t1zw`"]) {
			assert.doesNotMatch(render(t), /Lead|·/, t);
		}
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

describe("code spans", () => {
	// Mirrors live `hc ls --json`: Leads carry no name label, so the tab names them.
	const LIVE = buildLabelMap({
		terminals: [
			{ address: "t28c", agent: "pi", state: "live", where: "Agent Infra / 👑 Agent Infra Lead" },
			{ address: "t29j", agent: "pi", state: "live", where: "Project Layer / 👑 Project Layer Lead" },
			{ address: "t2g5", agent: "pi", name: "fix-agent-links-codespan", parent: "t28c", state: "live", where: "Agent Infra / 👑 Agent Infra Lead" },
			{ address: "t2bx", agent: "zsh", state: "live", where: "Agent Infra / 2" },
		],
	});
	const render = (text) => {
		setLabels(LIVE);
		try {
			return new Markdown(text, 0, 0, theme).render(200).map(strip).join("\n");
		} finally {
			setLabels(LABELS);
		}
	};
	installMarkdownPatch();

	it("names live terminals the way hc ls does", () => {
		assert.equal(LIVE.get("t28c"), "Agent Infra Lead");
		assert.equal(LIVE.get("t29j"), "Project Layer Lead");
		assert.equal(LIVE.get("t2g5"), "fix-agent-links-codespan");
		assert.equal(LIVE.has("t2bx"), false);
	});

	it("finds a sole address", () => {
		assert.equal(soleAddress("t28c"), "t28c");
		assert.equal(soleAddress(" t28c "), "t28c");
		assert.equal(soleAddress("jetson/t7"), "jetson/t7");
		for (const t of ["hc send t28c hi", "t28c t29j", "foo/t28c/x", "herdr-t3", "t28c's", "T28C", ""]) assert.equal(soleAddress(t), undefined, t);
	});

	it("rewrites a code span that is exactly one live address", () => {
		assert.equal(render("Standing by for `t28c`'s confirmation"), "Standing by for Agent Infra Lead·t28c's confirmation");
		assert.equal(render("Pinged `t29j` about it"), "Pinged Project Layer Lead·t29j about it");
		assert.equal(render("`t28c`"), "Agent Infra Lead·t28c");
		assert.equal(render("worker `t2g5` done"), "worker fix-agent-links-codespan·t2g5 done");
		assert.equal(render("ask `t28c` and `t29j`"), "ask Agent Infra Lead·t28c and Project Layer Lead·t29j");
		assert.equal(render("agent-infra (`t28c`)"), "agent-infra (Agent Infra Lead·t28c)");
	});

	it("emits clean ANSI: plain text, dimmed suffix, no code colour or escapes", () => {
		setLabels(LIVE);
		try {
			const raw = new Markdown("for `t28c`'s ok", 0, 0, theme).render(200)[0];
			assert.equal(raw.trimEnd(), "for Agent Infra Lead\x1b[2m·t28c\x1b[22m's ok");
			assert.doesNotMatch(raw, /\x1b\[33m|&#|&amp;|\\/);
			const bold = new Markdown("**ask `t28c` now**", 0, 0, theme).render(200)[0];
			assert.match(bold, /Agent Infra Lead\x1b\[2m·t28c\x1b\[22m\x1b\[1m now/);
		} finally {
			setLabels(LABELS);
		}
	});

	it("does not double-name across tokens", () => {
		for (const t of ["Agent Infra Lead (`t28c`)", "Agent Infra Lead `t28c`", "Agent Infra Lead: `t28c`", "`t28c` (Agent Infra Lead)", "Project Layer Lead `t29j`"]) {
			assert.equal(render(t), t.replaceAll("`", ""), t);
		}
		// Only the exact name dedups: an informal "proj Lead" is not the label, so the name is added.
		assert.equal(render("proj Lead `t29j`"), "proj Lead Project Layer Lead·t29j");
	});

	it("leaves commands, paths, dead and unknown addresses as code", () => {
		const raw = (t) => {
			setLabels(LIVE);
			try { return new Markdown(t, 0, 0, theme).render(200)[0]; } finally { setLabels(LABELS); }
		};
		for (const t of ["`hc send t28c hi`", "`nexus close agent-infra t2fy`", "`foo/t28c`", "`herdr-t3`", "`t2bx`", "`t9zz`", "`t28c t29j`"]) {
			const code = t.slice(1, -1);
			assert.equal(raw(t).trimEnd(), `\x1b[33m${code}\x1b[39m`, t);
		}
	});
});

describe("rewriteTokens", () => {
	it("returns the same array when nothing changes and never mutates", () => {
		const tokens = [{ type: "text", text: "t22n" }, { type: "codespan", raw: "`t22n`", text: "t22n" }, { type: "codespan", raw: "`hc send t22n`", text: "hc send t22n" }];
		assert.equal(rewriteTokens(tokens, new Map(), ""), tokens);
		const out = rewriteTokens(tokens, LABELS, "");
		assert.notEqual(out, tokens);
		assert.equal(tokens[0].text, "t22n");
		assert.equal(tokens[1].type, "codespan");
		assert.equal(out[1].type, "text");
		assert.equal(strip(out[1].text), "Project Layer Lead·t22n");
		assert.equal(out[2], tokens[2]);
		assert.equal(rewriteTokens(out, LABELS, ""), out);
	});
});

describe("human readable names with hc get details (Herdr sidebar rule)", () => {
	const SHARED = {
		terminals: [
			{ address: "t10", agent: "pi", status: "done", state: "live", where: "Space / 👑 Space Lead" },
			{ address: "t11", agent: "pi", status: "idle", state: "live", where: "Space / 👑 Space Lead" },
			{ address: "t12", agent: "pi", parent: "t10", name: "fix-login", status: "idle", state: "live", where: "Space / 👑 Space Lead" },
			{ address: "t13", agent: "zsh", state: "live", where: "Solo / Solo Tab" },
			{ address: "t14", agent: "pi", status: "idle", state: "live", where: "Solo / Solo Tab" },
		],
	};
	const DETAILS = new Map([
		["t10", { created_ms: 100, labels: {} }],
		["t11", { created_ms: 200, labels: {} }],
		["t12", { created_ms: 300, labels: { "project.title": "Fix Login Bug" } }],
	]);

	it("asks hc get only for sub-agents and agents sharing a tab", () => {
		assert.deepEqual(needsDetail(SHARED).sort(), ["t10", "t11", "t12"]);
		assert.deepEqual(needsDetail(null), []);
	});

	it("names a sub-agent by its project.title, else its name label", () => {
		assert.equal(buildLabelMap(SHARED, DETAILS).get("t12"), "Fix Login Bug");
		assert.equal(buildLabelMap(SHARED).get("t12"), "fix-login");
	});

	it("gives a shared tab's name to its oldest agent only", () => {
		const map = buildLabelMap(SHARED, DETAILS);
		assert.equal(map.get("t10"), "Space Lead");
		assert.equal(map.has("t11"), false);
		const none = buildLabelMap(SHARED); // no creation times: nobody guesses
		assert.equal(none.has("t10"), false);
		assert.equal(none.has("t11"), false);
	});

	it("gives the tab name to the one agent beside a shell", () => {
		const map = buildLabelMap(SHARED);
		assert.equal(map.get("t14"), "Solo Tab");
		assert.equal(map.has("t13"), false);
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

	it("feeds hc get details into the map and shares it with tidy cards", async () => {
		setLabels(new Map());
		const gets = [];
		const r = createRefresher({
			run: async () => JSON.stringify({ terminals: [{ address: "t5", agent: "pi", parent: "t4", name: "slug", state: "live" }] }),
			get: async (a) => (gets.push(a), JSON.stringify({ address: a, created_ms: 1, labels: { "project.title": "Readable Title" } })),
		});
		assert.equal(await r.refresh(true), true);
		assert.equal(getLabels().get("t5"), "Readable Title");
		assert.equal(agentName("t5"), "Readable Title");
		await r.refresh(true);
		assert.deepEqual(gets, ["t5"]); // cached per address
		setLabels(new Map());
	});

	it("falls back to hc ls names when hc get fails", async () => {
		setLabels(new Map());
		const r = createRefresher({
			run: async () => JSON.stringify({ terminals: [{ address: "t5", agent: "pi", parent: "t4", name: "slug", state: "live" }] }),
			get: async () => { throw new Error("hc missing"); },
		});
		assert.equal(await r.refresh(true), true);
		assert.equal(getLabels().get("t5"), "slug");
		setLabels(new Map());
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
