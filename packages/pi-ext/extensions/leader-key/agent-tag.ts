// Tag a live Herdr agent in a prompt: `@Knowledge Base - t336 `.
//
// Three parts share this file:
// - a directory of live agents, read from `hc ls --json` plus `hc get` labels, cached and refreshed
//   in the background so typing never waits on `hc`
// - an autocomplete wrapper that lists agents before Pi's own `@file` matches
// - a before_agent_start handler that gives the model a hidden block on how to reach each tagged agent
//
// The tag format is shared with Pilot (herdr/pilot), which appends ` [Herdr agent: ...]` outside Pi.
import { execFile } from "node:child_process";
import type { BeforeAgentStartEvent, BeforeAgentStartEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, type AutocompleteProvider, fuzzyMatch } from "@earendil-works/pi-tui";
import { buildLabelMap, cleanLabel, type HcDetail, needsDetail } from "../agent-links/core.ts";
import { searchableSelect } from "./model-switcher.js";
import type { TopLevelEntry } from "./types.js";

export const AGENT_CONTEXT_TYPE = "herdr-tagged-agents";
const LIST_TTL_MS = 4_000;
/** Labels (role, project, title) rarely change, so they outlive the list. */
const DETAIL_TTL_MS = 60_000;
const HC_TIMEOUT_MS = 2_000;
/** How long the first `@` waits for a list that has never loaded. */
const FIRST_LOAD_WAIT_MS = 400;
const DETAIL_CONCURRENCY = 8;
const MAX_SUGGESTIONS = 30;
const MAX_TAGS = 12;

const AGENT_PROGRAMS = new Set([
	"agy", "antigravity", "claude", "claude-code", "codex", "pi", "opencode", "gemini", "cursor", "cursor-agent",
	"aider", "goose", "amp", "droid",
]);

export type AgentRole = "chief" | "lead" | "subagent" | "agent";

export type HerdrAgent = {
	readonly name: string;
	readonly address: string;
	/** Herdr space: `where` left of " / ". */
	readonly space: string;
	/** nexus project slug. */
	readonly project: string;
	/** Herdr tab: `where` right of " / ". */
	readonly tab: string;
	readonly title: string;
	readonly worktree: string;
	readonly branch: string;
	readonly role: AgentRole;
	readonly parentAddress: string;
	readonly parentName: string;
	/** Harness: pi, claude-code, codex, ... */
	readonly agent: string;
	readonly status: string;
	readonly cwd: string;
};

// ── Tags ────────────────────────────────────────────────────────────────────

export type AgentTag = { readonly name: string; readonly address: string };

const TAG = /(?<=^|[\s([{"'`])@([^@\n]+?)[^\S\n]+-[^\S\n]+((?:[a-z][\w-]*\/)?t\d+[a-z0-9]*)(?![\p{L}\p{N}_\-/@])/gu;
/** `@src/foo.ts broke - t336` is a file mention followed by an address, not an agent called "src/foo.ts broke". */
const PATH_LIKE = /^(?:\S*\/|["'~.]|\S*\.[a-z][a-z0-9]{0,5}(?:\s|$))/i;

const PILOT_SUFFIX = " [Herdr agent:";

/** Every distinct agent tagged in a prompt, in order of first mention. */
export function extractAgentTags(text: string): AgentTag[] {
	const tags = new Map<string, AgentTag>();
	if (!text.includes("@")) return [];
	for (const match of text.matchAll(TAG)) {
		const name = match[1]!.trim();
		const address = match[2]!;
		const fromPilot = text.startsWith(PILOT_SUFFIX, match.index + match[0].length);
		if (name && (fromPilot || !PATH_LIKE.test(name)) && !tags.has(address)) tags.set(address, { name, address });
	}
	return [...tags.values()];
}

function isAgentTag(text: string): boolean {
	const [tag, ...rest] = extractAgentTags(text);
	return tag !== undefined && rest.length === 0 && text === `@${tag.name} - ${tag.address}`;
}

/** `@Name - t336`. A name the tag pattern cannot read back (`feat/x`, `a@b`) loses its punctuation. */
export function formatAgentTag({ name, address }: AgentTag): string {
	const tag = `@${name} - ${address}`;
	const parsed = extractAgentTags(tag)[0];
	if (parsed?.name === name && parsed.address === address) return tag;
	return `@${name.replace(/[^\p{L}\p{N}]+/gu, " ").trim() || "agent"} - ${address}`;
}

// ── Live agents ─────────────────────────────────────────────────────────────

type Row = {
	address: string;
	agent?: unknown;
	parent?: unknown;
	name?: unknown;
	state?: unknown;
	status?: unknown;
	where?: unknown;
	cwd?: unknown;
};
/** The `hc get` fields we read. `status` is an object here and a string in `hc ls`. */
type Detail = HcDetail & {
	address?: unknown;
	branch?: unknown;
	cwd?: unknown;
	foreground?: { argv?: unknown } | null;
	name?: unknown;
	parent?: unknown;
	state?: unknown;
	status?: unknown;
};

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const base = (path: string): string => path.split("/").filter(Boolean).at(-1) ?? "";
const statusOf = (status: unknown): string =>
	str(status) || str((status as { state?: unknown } | null | undefined)?.state);

function splitWhere(where: string): { space: string; tab: string } {
	const at = where.indexOf(" / ");
	return at < 0 ? { space: cleanLabel(where), tab: "" } : { space: cleanLabel(where.slice(0, at)), tab: where.slice(at + 3).trim() };
}

function roleOf(label: string, parent: string, tab: string): AgentRole {
	if (label === "chief" || label === "lead") return label;
	if (parent) return "subagent";
	return tab.startsWith("👑") || /\blead$/i.test(tab) ? "lead" : "agent";
}

function toAgent(row: Row, detail: Detail | undefined, nameOf: (address: string) => string): HerdrAgent {
	const labels = detail?.labels ?? {};
	const { space, tab } = splitWhere(str(row.where) || str(labels.where));
	const title = cleanLabel(labels["project.title"]);
	const cwd = str(row.cwd) || str(detail?.cwd);
	const worktree = base(cwd);
	const agent = str(row.agent) || str((detail?.status as { app?: unknown } | null | undefined)?.app);
	const parent = str(row.parent) || str(detail?.parent);
	// A remote agent's parent is on the same machine unless the address says otherwise.
	const machine = row.address.includes("/") ? row.address.slice(0, row.address.indexOf("/") + 1) : "";
	const parentAddress = parent && machine && !parent.includes("/") ? machine + parent : parent;
	const tabName = /^\d*$/.test(tab) || parent ? "" : cleanLabel(tab);
	return {
		name: nameOf(row.address) || title || cleanLabel(row.name) || tabName || space || worktree || agent || row.address,
		address: row.address,
		space,
		project: str(labels.project),
		tab: cleanLabel(tab),
		title,
		worktree,
		branch: str(detail?.branch) || str(labels.branch),
		role: roleOf(str(labels["project.role"]), parent, tab),
		parentAddress,
		parentName: parentAddress ? nameOf(parentAddress) : "",
		agent,
		status: statusOf(row.status) || statusOf(detail?.status),
		cwd,
	};
}

function agentRows(json: unknown): Row[] {
	const rows = (json as { terminals?: unknown } | null)?.terminals;
	if (!Array.isArray(rows)) return [];
	return (rows as Row[]).filter((row) => row && typeof row.address === "string" && row.state === "live"
		&& (row.status != null || AGENT_PROGRAMS.has(str(row.agent))));
}

const ROLE_ORDER: Record<AgentRole, number> = { chief: 0, lead: 1, agent: 2, subagent: 3 };

/** Live agents from `hc ls --json`, named like the Herdr sidebar. Shells and finished terminals are left out. */
export function buildAgents(json: unknown, details: ReadonlyMap<string, Detail> = new Map()): HerdrAgent[] {
	const names = buildLabelMap(json, details);
	return agentRows(json)
		.map((row) => toAgent(row, details.get(row.address), (address) => names.get(address) ?? ""))
		.sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.name.localeCompare(b.name));
}

/** Runs `hc` with these arguments and resolves its stdout. Rejects when it is missing, slow or fails. */
export type RunHc = (args: string[]) => Promise<string>;

const runHc: RunHc = (args) => new Promise((resolve, reject) => {
	execFile("hc", args, { timeout: HC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
		if (error) reject(error);
		else resolve(stdout);
	});
});
/** `hc` exits 3 when no terminal has the address. */
const isNotFound = (error: unknown) => (error as { code?: unknown } | null)?.code === 3;

/** What the hidden context can say about one tagged address. */
export type ResolvedAgent =
	| { readonly kind: "live"; readonly tag: AgentTag; readonly agent: HerdrAgent }
	/** `hc` says there is no such terminal, or its program ended. */
	| { readonly kind: "gone"; readonly tag: AgentTag }
	/** `hc` did not answer and the address is not in the cached list. */
	| { readonly kind: "unknown"; readonly tag: AgentTag };

export type AgentDirectory = {
	/** Our own address; empty outside Herdr. */
	readonly self: string;
	/** Cached agents, without ourselves. Refreshes in the background; waits only if nothing ever loaded. */
	list(): Promise<readonly HerdrAgent[]>;
	/** Agents as of now, without ourselves. */
	refresh(): Promise<readonly HerdrAgent[]>;
	resolve(tag: AgentTag): Promise<ResolvedAgent>;
};

export function createAgentDirectory(options: { env?: NodeJS.ProcessEnv; run?: RunHc; now?: () => number } = {}): AgentDirectory {
	const self = (options.env ?? process.env).HC_TERMINAL_ID ?? "";
	const run = options.run ?? runHc;
	const now = options.now ?? Date.now;
	const details = new Map<string, { at: number; value: Detail }>();
	let agents: readonly HerdrAgent[] = [];
	let loaded = false;
	let lastStart = Number.NEGATIVE_INFINITY;
	let inFlight: Promise<void> | undefined;

	async function fetchDetail(address: string): Promise<Detail> {
		const value = JSON.parse(await run(["get", address, "--json"])) as Detail;
		details.set(address, { at: now(), value });
		return value;
	}

	async function load(): Promise<void> {
		try {
			const json: unknown = JSON.parse(await run(["ls", "--json"]));
			const wanted = [...new Set([...agentRows(json).map((row) => row.address), ...needsDetail(json)])];
			for (const address of details.keys()) if (!wanted.includes(address)) details.delete(address);
			const stale = wanted.filter((address) => now() - (details.get(address)?.at ?? Number.NEGATIVE_INFINITY) >= DETAIL_TTL_MS);
			// A failed `hc get` keeps the older detail, or leaves what `hc ls` alone gives.
			const worker = async () => {
				for (let address = stale.pop(); address; address = stale.pop()) await fetchDetail(address).catch(() => {});
			};
			await Promise.all(Array.from({ length: DETAIL_CONCURRENCY }, worker));
			agents = buildAgents(json, new Map([...details].map(([address, { value }]) => [address, value])));
			loaded = true;
		} catch {
			// hc missing, slow or not JSON: keep the last list.
		}
	}

	function startRefresh(): Promise<void> {
		if (inFlight) return inFlight;
		lastStart = now();
		inFlight = load().finally(() => { inFlight = undefined; });
		return inFlight;
	}

	const others = () => agents.filter((agent) => agent.address !== self);

	return {
		self,
		async list() {
			if (!self) return [];
			if (now() - lastStart >= LIST_TTL_MS) void startRefresh();
			if (!loaded && inFlight) {
				let timer: NodeJS.Timeout | undefined;
				await Promise.race([inFlight, new Promise<void>((resolve) => { timer = setTimeout(resolve, FIRST_LOAD_WAIT_MS); })]);
				clearTimeout(timer);
			}
			return others();
		},
		async refresh() {
			if (!self) return [];
			await startRefresh();
			return others();
		},
		async resolve(tag) {
			const cached = agents.find((agent) => agent.address === tag.address);
			try {
				const detail = await fetchDetail(tag.address);
				if (detail.state !== "live") return { kind: "gone", tag };
				const nameOf = (address: string) => (address === tag.address
					? tag.name
					: agents.find((agent) => agent.address === address)?.name ?? "");
				const row: Row = { address: tag.address, name: detail.name, agent: cached?.agent };
				return { kind: "live", tag, agent: toAgent(row, detail, nameOf) };
			} catch (error) {
				if (isNotFound(error)) return { kind: "gone", tag };
				return cached ? { kind: "live", tag, agent: { ...cached, name: tag.name } } : { kind: "unknown", tag };
			}
		},
	};
}

// ── Search ──────────────────────────────────────────────────────────────────

/** The home folder is on every path, so matching it would match every agent. */
const searchableCwd = (cwd: string) => cwd.replace(/^\/(?:Users|home)\/[^/]+\/?/, "");
const wordStart = (text: string, at: number) => at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1]!);

function shortFields(agent: HerdrAgent): string[] {
	return [
		agent.name, agent.title, agent.tab, agent.space, agent.project, agent.worktree, agent.branch,
		agent.parentName, agent.parentAddress, agent.role, agent.agent, agent.status,
	].filter(Boolean);
}

/** Lower is better; undefined means the word is not there. */
function substringRank(agent: HerdrAgent, word: string): number | undefined {
	const name = agent.name.toLowerCase();
	const address = agent.address.toLowerCase();
	if (address === word) return 0;
	if (name.startsWith(word)) return 1;
	const inName = name.indexOf(word);
	if (inName >= 0) return wordStart(name, inName) ? 2 : 4;
	if (address.startsWith(word) || address.endsWith(`/${word}`)) return 3;
	const fields = shortFields(agent).map((field) => field.toLowerCase());
	if (fields.some((field) => field.includes(word) && wordStart(field, field.indexOf(word)))) return 5;
	if (fields.some((field) => field.includes(word)) || address.includes(word)) return 6;
	return searchableCwd(agent.cwd).toLowerCase().includes(word) ? 7 : undefined;
}

/** Letters in order inside one field, starting at a word: `kb` finds "Knowledge Base". */
function looseRank(agent: HerdrAgent, word: string): number | undefined {
	if (word.length < 2 || word.includes("/")) return;
	const scores = shortFields(agent).flatMap((field) => {
		const text = field.toLowerCase();
		const starts = [...text].flatMap((char, at) => (char === word[0] && wordStart(text, at) ? [at] : []));
		return starts.map((at) => fuzzyMatch(word, text.slice(at))).filter((match) => match.matches).map((match) => match.score);
	});
	return scores.length ? Math.min(...scores) : undefined;
}

/**
 * Agents matching every word of the query in any sidebar field, best first. Loose matches are used
 * only when nothing contains the words, so `@readme` does not bury files under chance hits.
 */
export function filterAgents(agents: readonly HerdrAgent[], query: string): HerdrAgent[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [...agents];
	const ranked = (rank: (agent: HerdrAgent, word: string) => number | undefined) => agents
		.map((agent) => ({ agent, ranks: words.map((word) => rank(agent, word)) }))
		.filter(({ ranks }) => ranks.every((value) => value !== undefined))
		.map(({ agent, ranks }) => ({ agent, score: ranks.reduce((sum, value) => sum + value!, 0) }))
		.sort((a, b) => a.score - b.score)
		.map(({ agent }) => agent);
	const exact = ranked(substringRank);
	return exact.length ? exact : ranked(looseRank);
}

function describeRole(agent: HerdrAgent): string {
	if (agent.role !== "subagent") return agent.role;
	return `subagent of ${agent.parentName || agent.parentAddress}`;
}

export function describeAgent(agent: HerdrAgent): string {
	return [agent.space || agent.project, agent.worktree, describeRole(agent), agent.status].filter(Boolean).join(" · ");
}

// ── Autocomplete ────────────────────────────────────────────────────────────

/**
 * `@query` up to the cursor, at the start of a word. A query has no spaces: with them, the menu would
 * stay open over ordinary text after a mention, and Enter would insert a row instead of sending.
 */
const AGENT_TRIGGER = /(?:^|[\s([{<"'`])(@[^\s@"]*)$/u;

/** Wrap Pi's autocomplete so `@` lists live agents, then the files it already listed. */
export function createAgentProvider(current: AutocompleteProvider, list: () => Promise<readonly HerdrAgent[]>): AutocompleteProvider {
	return {
		triggerCharacters: ["@"],
		async getSuggestions(lines, cursorLine, cursorCol, options) {
			const prefix = AGENT_TRIGGER.exec((lines[cursorLine] ?? "").slice(0, cursorCol))?.[1];
			if (prefix === undefined) return current.getSuggestions(lines, cursorLine, cursorCol, options);
			const [agents, files] = await Promise.all([
				list().catch(() => []),
				current.getSuggestions(lines, cursorLine, cursorCol, options),
			]);
			const items: AutocompleteItem[] = filterAgents(agents, prefix.slice(1)).slice(0, MAX_SUGGESTIONS).map((agent) => {
				const tag = formatAgentTag(agent);
				return { value: tag, label: tag, description: describeAgent(agent) };
			});
			if (items.length === 0) return files;
			// One menu has one prefix. Files completing a different span cannot share it.
			return { items: files?.prefix === prefix ? [...items, ...files.items] : items, prefix };
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			if (!prefix.startsWith("@") || !isAgentTag(item.value)) {
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			}
			const line = lines[cursorLine] ?? "";
			const before = line.slice(0, cursorCol - prefix.length);
			const after = line.slice(cursorCol).replace(/^ /, "");
			const next = [...lines];
			next[cursorLine] = `${before}${item.value} ${after}`;
			return { lines: next, cursorLine, cursorCol: before.length + item.value.length + 1 };
		},
		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
		},
	};
}

export function registerAgentPicker(ctx: Pick<ExtensionContext, "ui">, directory: AgentDirectory): void {
	if (!directory.self) return;
	void directory.list(); // warm the cache before the first `@`
	ctx.ui.addAutocompleteProvider((current) => createAgentProvider(current, () => directory.list()));
}

// ── Leader Key entry ────────────────────────────────────────────────────────

/** Insert at the cursor. Paste keeps the rest of the draft, including collapsed pastes, as it is. */
export function insertAgentTag(ui: Pick<ExtensionContext["ui"], "getEditorText" | "pasteToEditor">, agent: AgentTag): void {
	const draft = ui.getEditorText();
	// Pi does not expose the cursor, so the separator assumes the usual case: the end of the draft.
	const separator = draft === "" || /[\s([{"'`]$/.test(draft) ? "" : " ";
	ui.pasteToEditor(`${separator}${formatAgentTag(agent)} `);
}

export function agentTagEntry(directory: AgentDirectory): TopLevelEntry {
	return {
		type: "action",
		key: "t",
		label: "Tag agent",
		description: "mention a live Herdr agent",
		action: async (ctx) => {
			const agents = await directory.refresh();
			if (agents.length === 0) {
				ctx.ui.notify("No other live Herdr agents found", "info");
				return;
			}
			const selected = await searchableSelect<string>(ctx, "Tag Agent", agents.map((agent) => ({
				value: agent.address,
				label: `${agent.name} - ${agent.address}`,
				description: describeAgent(agent),
				keywords: [...shortFields(agent), searchableCwd(agent.cwd)].join(" "),
			})));
			const agent = agents.find((candidate) => candidate.address === selected);
			if (agent) insertAgentTag(ctx.ui, agent);
		},
	};
}

// ── Hidden context ──────────────────────────────────────────────────────────

/** Labels come from other programs: keep each one on its line and unable to close the block. */
const oneLine = (value: string) => value.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();

function agentLines(resolved: ResolvedAgent, self: string): string[] {
	const { tag } = resolved;
	const heading = `- ${oneLine(tag.name)} (${tag.address})${tag.address === self ? ", which is you" : ""}`;
	if (resolved.kind === "gone") {
		return [heading, `  status: not running. Tell the user; \`hc ls --all\` also lists finished terminals.`];
	}
	if (resolved.kind === "unknown") {
		return [heading, `  status: unknown, hc did not answer. Run \`hc get ${tag.address}\` before relying on it.`];
	}
	const { agent } = resolved;
	const parent = [agent.parentName, agent.parentAddress && `(${agent.parentAddress})`].filter(Boolean).join(" ");
	const role = { chief: "Chief", lead: "Lead", agent: "Agent", subagent: `Subagent of ${parent}` }[agent.role];
	const fields: [string, string][] = [
		["role", role],
		["project", agent.project],
		["space", [agent.space, agent.tab].filter(Boolean).join(" / ")],
		["cwd", agent.cwd],
		["branch", agent.branch],
		["harness", agent.agent],
		["status", agent.status],
	];
	return [heading, ...fields.filter(([, value]) => value).map(([key, value]) => `  ${key}: ${oneLine(value)}`)];
}

export function buildHerdrAgentContext(agents: readonly ResolvedAgent[], self: string): string {
	const reply = self ? ` If you need an answer, end it with: Reply with hc send ${self} "..."` : "";
	return [
		"<herdr-tagged-agents>",
		"The user explicitly tagged these Herdr agents in this prompt as `@Name - address`. Each is a separate agent in its own terminal. Details are live as of this message.",
		...(self ? [`Your own Herdr terminal ID: ${self}`] : []),
		"",
		...agents.flatMap((agent) => agentLines(agent, self)),
		"",
		"Reach them with the hc CLI, using the address:",
		"- Inspect details: hc get <address>",
		"- Read its screen and history: hc read <address> (--lines N for more history)",
		`- Send a message: hc send <address> "..."${reply}`,
		"- Wait for it to stop working: hc wait <address>. Do not poll or sleep.",
		"- If its status is blocked, read its screen and ask the user. Never use --force to get past a permission prompt.",
		"</herdr-tagged-agents>",
	].join("\n");
}

/**
 * Pi stores the returned message after the user's and sends it to the model. `display: false` keeps
 * it out of the chat, so the user's own message stays as typed.
 */
export async function handleAgentTags(event: BeforeAgentStartEvent, directory: AgentDirectory): Promise<BeforeAgentStartEventResult | undefined> {
	if (event.messageType !== "user") return;
	const tags = extractAgentTags(event.prompt).slice(0, MAX_TAGS);
	if (tags.length === 0) return;
	const agents = await Promise.all(tags.map((tag) => directory.resolve(tag)));
	return {
		message: { customType: AGENT_CONTEXT_TYPE, content: buildHerdrAgentContext(agents, directory.self), display: false },
	};
}

export function registerAgentTagContext(pi: Pick<ExtensionAPI, "on">, directory: AgentDirectory): void {
	pi.on("before_agent_start", (event) => handleAgentTags(event, directory));
}
