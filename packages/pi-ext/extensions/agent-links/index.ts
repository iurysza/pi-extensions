// Agent links: show live Herdr addresses in chat as `Name·t22n`, display only.
//
// An agent writes "asked t22n to rebase". Inside Herdr this renders as
// "asked Project Layer Lead·t22n to rebase", with `·t22n` dimmed. The stored message, /export,
// compaction, Inbox replies and other agents still see plain `t22n`: only Markdown rendering
// changes. The address stays plain text (no OSC 8 link), so Herdr's built-in Cmd+click still
// recognises it and opens its peek. Verified live: `Name·t22n`, dimmed or not, peeks t22n.
//
// Names come from `hc ls --json`, run asynchronously on session_start and before turns (at most
// every 10 s). Rendering only reads the cached map, so nothing blocks startup or a frame. When the
// map changes, the TUI is invalidated once so earlier messages pick up the names. Outside Herdr
// (no HC_TERMINAL_ID) the extension does nothing.
import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { setAgentNames } from "../shared/agent-names.ts";
import { alreadyNamed, BOLD, buildLabelMap, type HcDetail, type LabelMap, mapKey, needsDetail, renderAgent, rewriteText, soleAddress } from "./core.ts";

const PATCHED = Symbol.for("pi-ext.agent-links");
const WIDGET_KEY = "agent-links";
export const REFRESH_MS = 10_000;
const HC_TIMEOUT_MS = 3_000;
// Upper bound on new `hc get` calls per refresh; the rest follow on later refreshes.
const MAX_DETAILS = 16;

type InlineToken = { type: string; text?: string; tokens?: InlineToken[]; [key: string]: unknown };
type StyleContext = { applyText: (text: string) => string; stylePrefix: string } | undefined;
type MarkdownProto = {
	renderInlineTokens: (this: MarkdownProto, tokens: InlineToken[], ctx?: StyleContext) => string;
	getDefaultStylePrefix?: (this: MarkdownProto) => string;
	[PATCHED]?: true;
};

let labels: LabelMap = new Map();

/** For tests and the refresher: the map render reads. */
export function setLabels(next: LabelMap): void {
	labels = next;
	setAgentNames(next); // tidy cards read the same names
}
export function getLabels(): LabelMap {
	return labels;
}

// Token arrays this module built. A nested renderInlineTokens call on one of them is already done.
const rewritten = new WeakSet<InlineToken[]>();
// Children of links. pi-tui renders a link's label through renderInlineTokens too; leave it as written.
const linkChildren = new WeakSet<InlineToken[]>();

// Source text of sibling tokens, for the "already named" check across token boundaries.
const sourceOf = (t: InlineToken) => (typeof t.raw === "string" ? t.raw : typeof t.text === "string" ? t.text : "");

/**
 * A code span holding exactly one live address (`t28c`) becomes a plain text token showing
 * `Name·t28c`, unless the text around it already names the agent ("Agent Infra Lead (`t28c`)").
 * Commands and paths in code (`hc send t28c hi`, `foo/t28c`) are not sole addresses and stay code.
 */
function rewriteCodespan(tokens: InlineToken[], i: number, map: LabelMap, restore: string): InlineToken | undefined {
	const token = tokens[i]!;
	if (typeof token.text !== "string") return undefined;
	const address = soleAddress(token.text);
	const label = address && map.get(address);
	if (!address || !label) return undefined;
	const before = tokens.slice(0, i).map(sourceOf).join("");
	const after = tokens.slice(i + 1).map(sourceOf).join("");
	if (alreadyNamed(before, after, label)) return undefined;
	return { type: "text", raw: token.raw, text: renderAgent(label, address, restore) };
}

/**
 * Returns tokens with live addresses rewritten, or the same array when nothing changes. Plain
 * `text` tokens are rewritten in place; a code span that is exactly one live address becomes a
 * text token. Never mutates the input: Markdown caches the lexer's tokens.
 * Other code spans, links, HTML and code blocks are left alone.
 */
export function rewriteTokens(tokens: InlineToken[], map: LabelMap, restore: string, bold = false): InlineToken[] {
	if (map.size === 0 || rewritten.has(tokens) || linkChildren.has(tokens)) return tokens;
	let out: InlineToken[] | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		let next = token;
		if (token.type === "link") {
			if (Array.isArray(token.tokens)) linkChildren.add(token.tokens);
		} else if (token.type === "text" && token.tokens?.length) {
			const children = rewriteTokens(token.tokens, map, restore, bold);
			if (children !== token.tokens) next = { ...token, tokens: children };
		} else if (token.type === "text" && typeof token.text === "string") {
			const text = rewriteText(token.text, map, bold ? restore + BOLD : restore);
			if (text !== token.text) next = { ...token, text };
		} else if (token.type === "codespan") {
			next = rewriteCodespan(tokens, i, map, bold ? restore + BOLD : restore) ?? token;
		} else if ((token.type === "strong" || token.type === "em" || token.type === "del") && token.tokens?.length) {
			const children = rewriteTokens(token.tokens, map, restore, bold || token.type === "strong");
			if (children !== token.tokens) next = { ...token, tokens: children };
		}
		if (next !== token) {
			out ??= tokens.slice(0, i);
		}
		out?.push(next);
	}
	if (!out) return tokens;
	rewritten.add(out);
	return out;
}

/** Patches Markdown's inline renderer once. Idempotent. */
export function installMarkdownPatch(proto: unknown = Markdown.prototype): boolean {
	const target = proto as MarkdownProto;
	if (!target || typeof target.renderInlineTokens !== "function") return false;
	if (target[PATCHED]) return true;
	const original = target.renderInlineTokens;
	target.renderInlineTokens = function agentLinksRenderInlineTokens(this: MarkdownProto, tokens, ctx) {
		if (labels.size > 0 && Array.isArray(tokens)) {
			try {
				const restore = ctx?.stylePrefix ?? this.getDefaultStylePrefix?.() ?? "";
				tokens = rewriteTokens(tokens, labels, restore);
			} catch {
				// Display sugar only: on any surprise, render the original tokens.
			}
		}
		return original.call(this, tokens, ctx);
	};
	target[PATCHED] = true;
	return true;
}

export type RunHc = () => Promise<string>;
/** `hc get <address> --json` output. */
export type GetHc = (address: string) => Promise<string>;

// `hc` is found on PATH (no shell, no fixed install path). Missing, slow or odd output rejects, and
// callers keep showing the bare address.
const hc = (args: string[]): Promise<string> =>
	new Promise((resolve, reject) => {
		execFile("hc", args, { timeout: HC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
			if (error) reject(error);
			else resolve(stdout);
		});
	});
const runHcLs: RunHc = () => hc(["ls", "--json"]);
const runHcGet: GetHc = (address) => hc(["get", address, "--json"]);

/**
 * Async, throttled, single-flight `hc ls` refresher. `onChange` runs when the label map changes.
 * The few terminals `needsDetail` names also get one `hc get` each (sub-agents' `project.title`,
 * creation time for shared tabs), cached per address so a steady fleet costs no extra calls.
 * With a custom `run` and no `get`, details are skipped (tests never reach the real hc).
 */
export function createRefresher(options: {
	run?: RunHc;
	get?: GetHc;
	now?: () => number;
	minIntervalMs?: number;
	onChange?: () => void;
}) {
	const run = options.run ?? runHcLs;
	const get = options.get ?? (options.run ? undefined : runHcGet);
	const now = options.now ?? Date.now;
	const minInterval = options.minIntervalMs ?? REFRESH_MS;
	let lastStart = Number.NEGATIVE_INFINITY;
	let inFlight: Promise<boolean> | undefined;
	let key = mapKey(labels);
	const details = new Map<string, HcDetail>();

	async function fetchDetails(addresses: string[]): Promise<void> {
		if (!get) return;
		const wanted = new Set(addresses);
		for (const a of details.keys()) if (!wanted.has(a)) details.delete(a);
		const missing = addresses.filter((a) => !details.has(a)).slice(0, MAX_DETAILS);
		await Promise.all(missing.map(async (address) => {
			try {
				const raw = JSON.parse(await get(address)) as HcDetail & { terminal?: HcDetail };
				const row = raw?.terminal ?? raw;
				details.set(address, { labels: row?.labels ?? null, created_ms: row?.created_ms });
			} catch {
				// Not cached: retried next refresh. The map falls back to what hc ls gives.
			}
		}));
	}

	async function load(): Promise<boolean> {
		try {
			const json = JSON.parse(await run());
			await fetchDetails(needsDetail(json));
			const next = buildLabelMap(json, details);
			const nextKey = mapKey(next);
			if (nextKey === key) return false;
			key = nextKey;
			setLabels(next);
			options.onChange?.();
			return true;
		} catch {
			return false; // hc missing, slow or not JSON: keep the last map.
		}
	}

	/** Starts a refresh unless one ran within the interval (force skips that). Never throws. */
	function refresh(force = false): Promise<boolean> {
		if (inFlight) return inFlight;
		if (!force && now() - lastStart < minInterval) return Promise.resolve(false);
		lastStart = now();
		inFlight = load().finally(() => {
			inFlight = undefined;
		});
		return inFlight;
	}

	return { refresh };
}

type RenderableTui = { invalidate?: () => void; requestRender?: (force?: boolean) => void };

export default function agentLinks(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env, run?: RunHc, get?: GetHc) {
	if (!env.HC_TERMINAL_ID) return;
	let tui: RenderableTui | undefined;
	const refresher = createRefresher({
		run,
		get,
		onChange() {
			// Markdown caches rendered lines and blocks; invalidate so earlier messages show the names.
			try {
				tui?.invalidate?.();
				tui?.requestRender?.();
			} catch {}
		},
	});

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		installMarkdownPatch();
		// Widget factories receive the live TUI. Grab it, render nothing, then drop the widget.
		const setWidget = ctx.ui.setWidget.bind(ctx.ui) as (key: string, content: unknown, options?: unknown) => void;
		try {
			setWidget(WIDGET_KEY, (live: unknown) => {
				tui = live as RenderableTui;
				return { render: () => [], invalidate() {} };
			}, { placement: "belowEditor" });
		} finally {
			setWidget(WIDGET_KEY, undefined);
		}
		void refresher.refresh(true);
	});
	pi.on("turn_start", (_event, ctx) => {
		if (ctx.hasUI) void refresher.refresh();
	});
	pi.on("message_start", (_event, ctx) => {
		if (ctx.hasUI) void refresher.refresh();
	});
}
