// Pure parts of agent-links: which Herdr addresses are live, what to call them, and how a plain
// text run is rewritten for display. No I/O here; index.ts owns the hc call and the pi-tui patch.

/** One row of `hc ls --json` (only the fields we read). */
export type HcTerminal = {
	address?: unknown;
	agent?: unknown;
	name?: unknown;
	parent?: unknown;
	state?: unknown;
	status?: unknown;
	where?: unknown;
};

/** address (bare `t22n` or `machine/t7`) -> readable name. */
export type LabelMap = ReadonlyMap<string, string>;

export const DIM = "\x1b[2m";
// SGR 22 ends dim, and also bold. Callers restore bold and the enclosing style after it.
export const UNDIM = "\x1b[22m";
export const BOLD = "\x1b[1m";
export const SEPARATOR = "\u00b7";

// Programs and shells: a name equal to one of these says nothing about the work.
const PROGRAMS = new Set([
	"agy", "antigravity", "claude", "claude-code", "codex", "pi", "opencode", "gemini", "cursor", "cursor-agent",
	"aider", "goose", "amp", "droid", "node", "bun", "deno", "python", "python3", "ruby", "env", "npx", "bunx",
	"zsh", "bash", "sh", "fish", "dash", "ksh", "nu", "pwsh",
]);

/** Strips leading emoji, symbols and spaces: "👑 Project Layer Lead" -> "Project Layer Lead". */
export function cleanLabel(raw: unknown): string {
	if (typeof raw !== "string") return "";
	return raw.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s+/g, " ").trim();
}

function tabOf(where: unknown): string {
	if (typeof where !== "string") return "";
	const at = where.indexOf(" / ");
	return at >= 0 ? where.slice(at + 3) : "";
}

function meaningful(label: string, address: string, agent: unknown): boolean {
	if (!label) return false;
	if (/^\d+$/.test(label)) return false; // unnamed tab: "1"
	const lower = label.toLowerCase();
	if (lower === address.toLowerCase()) return false;
	if (typeof agent === "string" && lower === agent.toLowerCase()) return false;
	return !PROGRAMS.has(lower);
}

/** What `hc get <t> --json` adds that `hc ls --json` lacks (only the fields we read). */
export type HcDetail = { labels?: Record<string, unknown> | null; created_ms?: unknown };
export type HcDetails = ReadonlyMap<string, HcDetail>;

const isLive = (t: HcTerminal) => t && typeof t.address === "string" && (t.state === undefined || t.state === "live");
const whereOf = (t: HcTerminal) => (typeof t.where === "string" ? t.where : "");
const liveRows = (json: unknown): HcTerminal[] => {
	const rows = (json as { terminals?: unknown } | null)?.terminals;
	return Array.isArray(rows) ? (rows as HcTerminal[]).filter(isLive) : [];
};
// Top-level terminals with no name of their own, grouped by `where` ("Space / Tab").
function unnamedByTab(live: HcTerminal[]): Map<string, HcTerminal[]> {
	const tabs = new Map<string, HcTerminal[]>();
	for (const t of live) {
		if (t.parent || cleanLabel(t.name)) continue;
		const group = tabs.get(whereOf(t)) ?? [];
		group.push(t);
		tabs.set(whereOf(t), group);
	}
	return tabs;
}

/**
 * Addresses whose human readable name needs `hc get` labels to match the Herdr sidebar: sub-agents
 * (nexus's `project.title` label names them) and agents sharing an unnamed-pane tab (the oldest one
 * owns the tab name). Usually a handful, so the refresher can fetch them without a call per terminal.
 */
export function needsDetail(json: unknown): string[] {
	const live = liveRows(json);
	const out = live.filter((t) => t.parent).map((t) => t.address as string);
	for (const group of unnamedByTab(live).values()) {
		const agents = group.filter((t) => t.status != null);
		if (agents.length > 1) out.push(...agents.map((t) => t.address as string));
	}
	return out;
}

/**
 * Builds the address -> human readable name map from `hc ls --json` output, following the Herdr
 * sidebar rule (herdr inbox `shared/name.js`) as far as `hc` data allows:
 * - a sub-agent: nexus's `project.title` label (from `details`), else its name label; never its tab's name
 * - a top-level terminal: its name label, else the tab part of `where` when it is the only unnamed
 *   top-level terminal in that tab, or, with `details`, the oldest agent among several (it owns the tab name)
 * `details` is optional: without it (hc get failed or not run yet) the map is what `hc ls` alone gives.
 */
export function buildLabelMap(json: unknown, details: HcDetails = new Map()): Map<string, string> {
	const map = new Map<string, string>();
	const live = liveRows(json);
	const tabOwner = new Map<string, string>();
	for (const [where, group] of unnamedByTab(live)) {
		if (group.length === 1) {
			tabOwner.set(where, group[0]!.address as string);
			continue;
		}
		const agents = group.filter((t) => t.status != null);
		if (agents.length === 1) {
			tabOwner.set(where, agents[0]!.address as string); // shells beside one agent do not take the tab name
			continue;
		}
		const created = (t: HcTerminal) => Number(details.get(t.address as string)?.created_ms);
		// Only decide when every agent in the tab has a creation time; otherwise nobody gets the tab name.
		if (agents.length > 1 && agents.every((t) => Number.isFinite(created(t)))) {
			agents.sort((a, b) => created(a) - created(b));
			tabOwner.set(where, agents[0]!.address as string);
		}
	}
	for (const t of live) {
		const address = t.address as string;
		let label = "";
		if (t.parent) label = cleanLabel(details.get(address)?.labels?.["project.title"]);
		if (!label) label = cleanLabel(t.name);
		if (!label && !t.parent && tabOwner.get(whereOf(t)) === address) label = cleanLabel(tabOf(t.where));
		if (meaningful(label, address, t.agent)) map.set(address, label);
	}
	return map;
}

/** Stable key for "did the map change". */
export function mapKey(map: LabelMap): string {
	return [...map].map(([a, l]) => `${a}\t${l}`).sort().join("\n");
}

// An address: optional `machine/`, then t + digits + [a-z0-9]*. Not glued to a word, path, flag
// or URL on the left (so `herdr-t3`, `/t3`, `x.t3` stay), and not followed by more word or path.
const ADDRESS = /(?<![\p{L}\p{N}_\-/.@#$%~:])((?:[a-z][\w-]*\/)?t\d+[a-z0-9]*)(?![\p{L}\p{N}_\-/@])/gu;

const EXACT_ADDRESS = /^(?:[a-z][\w-]*\/)?t\d+[a-z0-9]*$/u;

/** The address when `text` (trimmed) is exactly one Herdr address, as in a code span `t28c`. */
export function soleAddress(text: string): string | undefined {
	const trimmed = text.trim();
	return EXACT_ADDRESS.test(trimmed) ? trimmed : undefined;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when the text right around the address already names it: "Name (t22n)", "t22n (Name)", "Name·t22n". */
export function alreadyNamed(before: string, after: string, label: string): boolean {
	const name = escapeRe(label);
	const lead = new RegExp(`${name}\\s*(?:[(\\[]|${SEPARATOR}|:|,|-|\u2013|\u2014)?\\s*$`, "iu");
	const trail = new RegExp(`^\\s*[(\\[]\\s*${name}`, "iu");
	return lead.test(before) || trail.test(after);
}

export type Piece = { kind: "text"; text: string } | { kind: "agent"; label: string; address: string };

/** Splits one plain text run into text and live-agent pieces. Returns null when nothing changes. */
export function splitAddresses(text: string, labels: LabelMap): Piece[] | null {
	if (labels.size === 0 || !text.includes("t")) return null;
	const pieces: Piece[] = [];
	let last = 0;
	ADDRESS.lastIndex = 0;
	for (let m = ADDRESS.exec(text); m; m = ADDRESS.exec(text)) {
		const address = m[1]!;
		const label = labels.get(address);
		if (!label) continue;
		if (alreadyNamed(text.slice(0, m.index), text.slice(m.index + address.length), label)) continue;
		if (m.index > last) pieces.push({ kind: "text", text: text.slice(last, m.index) });
		pieces.push({ kind: "agent", label, address });
		last = m.index + address.length;
	}
	if (pieces.length === 0) return null;
	if (last < text.length) pieces.push({ kind: "text", text: text.slice(last) });
	return pieces;
}

/**
 * Display form: `Name` + dimmed `·t22n`. The address stays plain text (no OSC 8), so Herdr's
 * built-in Cmd+click still sees a live address and opens its peek. `restore` is re-emitted after
 * the dim ends (SGR 22 also ends bold) so the rest of the run keeps its style.
 */
export function renderAgent(label: string, address: string, restore = ""): string {
	return `${label}${DIM}${SEPARATOR}${address}${UNDIM}${restore}`;
}

/** Rewrites a plain text run for display, or returns it unchanged. */
export function rewriteText(text: string, labels: LabelMap, restore = ""): string {
	const pieces = splitAddresses(text, labels);
	if (!pieces) return text;
	return pieces.map((p) => (p.kind === "text" ? p.text : renderAgent(p.label, p.address, restore))).join("");
}
