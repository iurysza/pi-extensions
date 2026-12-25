/**
 * Settings for both ways to shrink a session: compaction and handoff.
 *
 * One overlay with two tabs. Simple values cycle in place. Other rows open a
 * picker, input or editor; the overlay hides meanwhile and returns with the new
 * value. Every change is saved at once to the extension's own file, never to
 * settings.json, which `agents2 apply` regenerates.
 */
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	COMPACTION_REASONS,
	inspectConfig,
	overridesPath,
	resetOverrides,
	SETTINGS_CHANGED_EVENT,
	THINKING_LEVELS,
	updateOverrides,
	type CompactionOverrides,
	type CompactionReason,
	type ModelEntry,
	type ThinkingLevel,
} from "../compaction-model/config.js";
import { COMPACTION_PROMPT_PRESETS, findPromptPreset } from "../compaction-model/presets.js";
import { loadPrompt } from "../compaction-model/summarize.js";
import {
	handoffConfigPath,
	hasHandoffOverrides,
	loadHandoffConfig,
	MODEL_SELECTIONS,
	PLACEMENTS,
	resetHandoffConfig,
	updateHandoffConfig,
	type HandoffConfig,
} from "../handoff/config.js";
import { withHerdrNavigationPassthrough } from "../leader-key/herdr-navigation.js";
import { loadModelCatalog, matchCatalogToRegistry } from "../leader-key/model-catalog.mjs";
import { searchableSelect, type SearchableItem } from "../leader-key/model-switcher.js";
import { OverlayFrame, padToWidth } from "./overlay.js";

export type SettingsTab = "compaction" | "handoff";

/** Text shown under the rows until the next key. */
type Notice = string | undefined;

interface Row {
	label: string;
	value: string;
	help: string;
	/** Runs on Enter or Space. A returned notice explains a refused or incomplete change. */
	activate: () => Notice | Promise<Notice>;
	/** True when `activate` opens another dialog, so the overlay must step aside. */
	opensDialog?: boolean;
}

interface Page {
	path: string;
	note?: string;
	rows: Row[];
}

const TABS: { id: SettingsTab; label: string }[] = [
	{ id: "compaction", label: "Compaction" },
	{ id: "handoff", label: "Handoff" },
];
const WIDTH = 84;
const LABEL_WIDTH = 22;
const HELP_LINES = 2;
const CUSTOM = "Custom…";
const REASON_SETS: CompactionReason[][] = [
	["manual", "threshold", "overflow"],
	["threshold", "overflow"],
	["manual", "threshold"],
	["manual"],
	["threshold"],
	["overflow"],
];

const onOff = (value: boolean) => (value ? "on" : "off");
const next = <T>(values: readonly T[], current: T): T => values[(values.indexOf(current) + 1) % values.length];
const plain = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
const shortPath = (path: string) => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);
const describe = (entry: ModelEntry) => `${entry.model}${entry.thinking ? ` (${entry.thinking})` : ""}`;
const formatTokens = (tokens: number) => (tokens % 1000 === 0 ? `${tokens / 1000}k tokens` : `${tokens.toLocaleString("en-US")} tokens`);

function choose(ctx: ExtensionContext, title: string, options: (string | SearchableItem)[], current?: string): Promise<string | null> {
	const items = options.map((option) => (typeof option === "string" ? { value: option, label: option } : option));
	return searchableSelect<string>(ctx, title, items, undefined, current);
}

/** Every available model: the profile's catalog, then the session's scoped models, then the rest. */
export function modelItems(ctx: ExtensionContext): SearchableItem[] {
	const available = ctx.modelRegistry.getAvailable();
	const id = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;
	const catalog = new Set(matchCatalogToRegistry(loadModelCatalog(), available).flatMap(({ matched }) => (matched ? [id(matched)] : [])));
	const scoped = new Set((ctx.scopedModels ?? []).map(({ model }) => id(model)));
	return available.map((model) => {
		const value = id(model);
		const category = catalog.has(value)
			? { id: "catalog", label: "Catalog", order: 0 }
			: scoped.has(value)
				? { id: "scoped", label: "Scoped", order: 1 }
				: { id: "available", label: "Other available models", order: 2 };
		return { value, label: model.name || model.id, description: value, category };
	});
}

async function chooseModel(ctx: ExtensionContext, title: string, current?: string): Promise<string | Notice> {
	const items = modelItems(ctx);
	if (items.length === 0) {
		ctx.ui.notify("No models are available. Log in to a provider or add an API key first.", "warning");
		return undefined;
	}
	return (await choose(ctx, title, items, current)) ?? undefined;
}

/** Preset list with a free-form last option. Undefined: cancelled. NaN: not a number. */
async function chooseNumber(
	ctx: ExtensionContext,
	title: string,
	presets: { label: string; value: number | null }[],
	current: number | null,
	custom: { hint: string; parse: (text: string) => number },
): Promise<number | null | undefined> {
	const selected = presets.find((preset) => preset.value === current)?.label ?? CUSTOM;
	const label = await choose(ctx, title, [...presets.map((preset) => preset.label), CUSTOM], selected);
	if (label === null) return undefined;
	if (label !== CUSTOM) return presets.find((preset) => preset.label === label)?.value;
	const text = (await ctx.ui.input(title, custom.hint))?.trim();
	return text ? custom.parse(text) : undefined;
}

const parsePercent = (text: string) => Number(text.replace(/\s*%$/, ""));

function parseTokens(text: string): number {
	const match = /^(\d+(?:\.\d+)?)\s*(k)?$/i.exec(text.replace(/[,_]/g, ""));
	return match ? Math.round(Number(match[1]) * (match[2] ? 1000 : 1)) : Number.NaN;
}

function compactionPage(pi: ExtensionAPI, ctx: ExtensionContext): Page {
	const { editable: config, userOverrides, hasProjectOverride } = inspectConfig(ctx);
	const [primary, ...fallbacks] = config.models;
	const { backgroundThresholdPercent: background, hardThresholdPercent: hard } = config;
	const changed = () => pi.events.emit(SETTINGS_CHANGED_EVENT, {});
	const save = (patch: CompactionOverrides): Notice => {
		updateOverrides(patch);
		changed();
		return undefined;
	};
	const needsPrimary = "Pick a primary model first.";
	const overrideCount = Object.keys(userOverrides).length;
	const preset = findPromptPreset(config.promptPreset);

	const editThreshold = async (key: "backgroundThresholdPercent" | "hardThresholdPercent", title: string, offLabel: string, presets: number[]) => {
		const percent = await chooseNumber(
			ctx,
			title,
			[{ label: offLabel, value: null }, ...presets.map((value) => ({ label: `${value}%`, value }))],
			config[key] ?? null,
			{ hint: "Percent of the context window, 10 to 99", parse: parsePercent },
		);
		if (percent === undefined) return undefined;
		if (percent !== null) {
			if (!(percent >= 10 && percent <= 99)) return "Not saved: enter a number from 10 to 99.";
			const isBackground = key === "backgroundThresholdPercent";
			if (isBackground && hard !== undefined && percent >= hard) return `Not saved: the background summary must start below the hard threshold (${hard}%).`;
			if (!isBackground && background !== undefined && percent <= background) return `Not saved: the hard threshold must be above the background summary (${background}%).`;
		}
		return save({ [key]: percent });
	};

	const editFallbacks = async (): Promise<Notice> => {
		if (!primary) return needsPrimary;
		const selected = await choose(ctx, "Fallback models", [
			{ value: "add", label: "Add a model…" },
			...fallbacks.map((entry, index) => ({ value: `remove:${index}`, label: `Remove ${describe(entry)}` })),
			...(fallbacks.length ? [{ value: "clear", label: "Clear all" }] : []),
		]);
		if (!selected) return undefined;
		if (selected === "clear") return save({ models: [primary] });
		if (selected !== "add") {
			const index = Number(selected.slice("remove:".length));
			return save({ models: [primary, ...fallbacks.filter((_, i) => i !== index)] });
		}
		const model = await chooseModel(ctx, "Add a fallback model");
		if (!model) return undefined;
		if (config.models.some((entry) => entry.model === model)) return `${model} is already in the list.`;
		return save({ models: [...config.models, { model }] });
	};

	const editPrompt = async (): Promise<Notice> => {
		const selected = await choose(ctx, "Summary prompt", [
			{ value: "default", label: "Pi default", description: "Pi's built-in summary + Hermes extras" },
			...COMPACTION_PROMPT_PRESETS.map(({ id, label, description }) => ({ value: `preset:${id}`, label, description })),
			{ value: "inline", label: "Edit custom prompt…" },
			{ value: "file", label: "Set prompt file path…" },
		], config.promptFile ? "file" : config.prompt ? "inline" : preset ? `preset:${preset.id}` : "default");
		if (selected === "default") return save({ prompt: null, promptFile: null, promptPreset: null });
		if (selected?.startsWith("preset:")) return save({ promptPreset: selected.slice("preset:".length) });
		if (selected === "inline") {
			const prompt = await ctx.ui.editor("Compaction summary prompt", config.prompt ?? preset?.prompt ?? "");
			if (prompt === undefined) return undefined;
			return prompt.trim() ? save({ prompt }) : "Not saved: the prompt is empty. Choose \"Pi default\" to remove it.";
		}
		if (selected === "file") {
			const promptFile = (await ctx.ui.input("Prompt file path", config.promptFile ?? "~/.pi/agent/prompts/compaction.md"))?.trim();
			if (!promptFile) return undefined;
			save({ promptFile });
			let problem: Notice;
			loadPrompt({ promptFile }, (message) => { problem = `Saved, but: ${message}`; });
			return problem;
		}
		return undefined;
	};

	return {
		path: overridesPath(),
		note: hasProjectOverride ? "This project's .pi/settings.json overrides compactionModel, so some values here may not apply." : undefined,
		rows: [
			{
				label: "Custom model",
				value: onOff(config.enabled),
				help: "Write compaction summaries with the models below. Off: use the session model.",
				activate: () => (primary ? save({ enabled: !config.enabled }) : needsPrimary),
			},
			{
				label: "Primary model",
				value: primary?.model ?? "not set",
				help: "The model that writes the summary. A small, fast model is usually enough.",
				opensDialog: true,
				activate: async () => {
					const model = await chooseModel(ctx, "Primary compaction model", primary?.model);
					if (!model || model === primary?.model) return undefined;
					return save({ models: [{ ...primary, model }, ...fallbacks.filter((entry) => entry.model !== model)] });
				},
			},
			{
				label: "Primary thinking",
				value: primary?.thinking ?? "default",
				help: "Thinking level for the primary model. Default leaves it to the provider.",
				activate: () => {
					if (!primary) return needsPrimary;
					const level = next<ThinkingLevel | "default">(["default", ...THINKING_LEVELS], primary.thinking ?? "default");
					return save({ models: [{ model: primary.model, ...(level === "default" ? {} : { thinking: level }) }, ...fallbacks] });
				},
			},
			{
				label: "Fallback models",
				value: fallbacks.length === 0 ? "none" : `${fallbacks.length}: ${fallbacks.map(describe).join(", ")}`,
				help: "Tried in order when the primary model fails. The session model is always the last resort.",
				opensDialog: true,
				activate: editFallbacks,
			},
			{
				label: "Background summary",
				value: background === undefined ? "off" : `${background}%`,
				help: "Start the summary early, at this much context, so compaction does not have to wait. Must be below the hard threshold.",
				opensDialog: true,
				activate: () => editThreshold("backgroundThresholdPercent", "Background summary", "off", [45, 50, 55, 60, 65]),
			},
			{
				label: "Hard threshold",
				value: hard === undefined ? "Pi default" : `${hard}%`,
				help: "Compact once context reaches this share of the window. Must be above the background summary.",
				opensDialog: true,
				activate: () => editThreshold("hardThresholdPercent", "Hard threshold", "Pi default", [65, 70, 75, 80, 85]),
			},
			{
				label: "Compact on exit",
				value: config.compactOnExitMinTokens === undefined ? "off" : formatTokens(config.compactOnExitMinTokens),
				help: "When you quit, compact sessions of at least this size in the background, so a resume starts small.",
				opensDialog: true,
				activate: async () => {
					const tokens = await chooseNumber(
						ctx,
						"Compact on exit",
						[{ label: "off", value: null }, ...[50, 100, 150, 200].map((k) => ({ label: `${k}k`, value: k * 1000 }))],
						config.compactOnExitMinTokens ?? null,
						{ hint: "Tokens, for example 120k or 120000", parse: parseTokens },
					);
					if (tokens === undefined) return undefined;
					if (tokens !== null && !(tokens > 0)) return "Not saved: enter a positive number of tokens, such as 120k.";
					return save({ compactOnExitMinTokens: tokens });
				},
			},
			{
				label: "Reasons",
				value: config.reasons.join(", ") || "none",
				help: "Which compactions use the custom model: /compact, the threshold, or a context overflow.",
				activate: () => {
					const current = COMPACTION_REASONS.filter((reason) => config.reasons.includes(reason)).join();
					const index = REASON_SETS.findIndex((set) => set.join() === current);
					return save({ reasons: REASON_SETS[(index + 1) % REASON_SETS.length] });
				},
			},
			{
				label: "Attempt timeout",
				value: `${config.attemptTimeoutSeconds}s`,
				help: "How long each model may take before the next one is tried.",
				opensDialog: true,
				activate: async () => {
					const text = (await ctx.ui.input("Attempt timeout in seconds", String(config.attemptTimeoutSeconds)))?.trim();
					if (!text) return undefined;
					const seconds = Number(text.replace(/\s*s$/i, ""));
					if (!Number.isFinite(seconds) || seconds <= 0) return "Not saved: enter a positive number of seconds.";
					return save({ attemptTimeoutSeconds: seconds });
				},
			},
			{
				label: "Summary prompt",
				value: config.promptFile ? `file: ${config.promptFile}` : config.prompt ? "custom inline" : preset?.label ?? "Pi default",
				help: "Instructions for the summary. The first message, file lists and session pointer are always added.",
				opensDialog: true,
				activate: editPrompt,
			},
			{
				label: "Reset overrides",
				value: overrideCount === 0 ? "(using profile defaults)" : `${overrideCount} changed`,
				help: "Delete the override file and go back to the profile defaults in settings.json.",
				activate: () => {
					if (overrideCount === 0) return "Already using the profile defaults.";
					resetOverrides();
					changed();
					return "Back to the profile defaults.";
				},
			},
		],
	};
}

function handoffPage(ctx: ExtensionContext): Page {
	const config = loadHandoffConfig();
	const changed = hasHandoffOverrides();
	const save = (patch: Partial<HandoffConfig>): Notice => {
		updateHandoffConfig(patch);
		return undefined;
	};
	const toggle = (label: string, key: "includeGitState" | "includeWorkingFiles" | "includeTasks" | "saveArtifact", help: string): Row => ({
		label,
		value: onOff(config[key]),
		help,
		activate: () => save({ [key]: !config[key] }),
	});
	const fixed = config.fixedModel;

	return {
		path: handoffConfigPath(),
		rows: [
			{
				label: "Default placement",
				value: config.defaultPlacement,
				help: "Where /handoff opens the new session. --tab and --split override it once.",
				activate: () => save({ defaultPlacement: next(PLACEMENTS, config.defaultPlacement) }),
			},
			{
				label: "Model selection",
				value: config.modelSelection,
				help: "ask: open a picker each time. current: keep this session's model. fixed: always use the model below.",
				activate: () => {
					const modelSelection = next(MODEL_SELECTIONS, config.modelSelection);
					save({ modelSelection });
					return modelSelection === "fixed" && !fixed ? "Pick a fixed model below. Until then, handoff asks." : undefined;
				},
			},
			{
				label: "Fixed model",
				value: fixed ? `${fixed.provider}/${fixed.model} (${fixed.thinking ?? "default"})` : "not set",
				help: "Used when model selection is fixed.",
				opensDialog: true,
				activate: async () => {
					const reference = await chooseModel(ctx, "Fixed handoff model", fixed && `${fixed.provider}/${fixed.model}`);
					if (!reference) return undefined;
					const level = await choose(ctx, "Thinking level", ["default", ...THINKING_LEVELS], fixed?.thinking ?? "default");
					if (!level) return undefined;
					const slash = reference.indexOf("/");
					const thinking = THINKING_LEVELS.find((known) => known === level);
					save({ fixedModel: { provider: reference.slice(0, slash), model: reference.slice(slash + 1), ...(thinking ? { thinking } : {}) } });
					return config.modelSelection === "fixed" ? undefined : "Saved. Set model selection to fixed to use it.";
				},
			},
			toggle("Include git state", "includeGitState", "Add the branch and changed files to the handoff."),
			toggle("Include working files", "includeWorkingFiles", "List the files this session touched last."),
			{
				label: "Max working files",
				value: String(config.maxWorkingFiles),
				help: "How many recent files to list.",
				activate: () => save({ maxWorkingFiles: next([3, 5, 10, 15], config.maxWorkingFiles) }),
			},
			toggle("Include tasks", "includeTasks", "Carry this session's task list over to the new one."),
			toggle("Save handoff artifact", "saveArtifact", "Keep a copy of the handoff in .pi/handoffs."),
			{
				label: "Reset to defaults",
				value: changed ? "" : "(using defaults)",
				help: "Delete the handoff settings file.",
				activate: () => {
					if (!changed) return "Already using the defaults.";
					resetHandoffConfig();
					return "Back to the defaults.";
				},
			},
		],
	};
}

interface Host {
	requestRender(): void;
	terminal?: { rows: number };
}

export class MinificationSettings {
	private selected: Record<SettingsTab, number> = { compaction: 0, handoff: 0 };
	private page: Page;
	private notice: Notice;
	private busy = false;

	constructor(
		private readonly host: Host,
		private readonly theme: Theme,
		private readonly buildPage: (tab: SettingsTab) => Page,
		private tab: SettingsTab,
		private readonly setHidden: (hidden: boolean) => void,
		private readonly done: () => void,
	) {
		this.page = buildPage(tab);
	}

	private get index(): number {
		return this.selected[this.tab];
	}

	private move(offset: number): void {
		this.selected[this.tab] = Math.max(0, Math.min(this.page.rows.length - 1, this.index + offset));
	}

	private async activate(): Promise<void> {
		const row = this.page.rows[this.index];
		this.busy = true;
		if (row.opensDialog) this.setHidden(true);
		try {
			// Only a dialog makes a row asynchronous; the others finish in this tick.
			const result = row.activate();
			this.notice = result instanceof Promise ? await result : result;
		} catch (error) {
			this.notice = `Not saved: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			this.busy = false;
			this.page = this.buildPage(this.tab);
			if (row.opensDialog) this.setHidden(false);
			this.host.requestRender();
		}
	}

	handleInput(data: string): void {
		if (this.busy) return;
		this.notice = undefined;
		if (matchesKey(data, "escape") || matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.ctrl("h"))) return this.done();
		// Ctrl+J arrives as a line feed in some terminals, so test it before Enter.
		if (matchesKey(data, "up") || matchesKey(data, Key.ctrl("k")) || data === "k") this.move(-1);
		else if (matchesKey(data, "down") || matchesKey(data, Key.ctrl("j")) || data === "j") this.move(1);
		else if (["left", "right", "tab", "shift+tab"].some((key) => matchesKey(data, key as "tab"))) {
			// With two tabs, both directions lead to the other one.
			this.tab = this.tab === "compaction" ? "handoff" : "compaction";
			this.page = this.buildPage(this.tab);
		} else if (matchesKey(data, "enter") || matchesKey(data, "return") || matchesKey(data, "space")) {
			void this.activate();
			return;
		}
		this.host.requestRender();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const th = this.theme;
		const f = new OverlayFrame(width, th, WIDTH);
		const { rows, path, note } = this.page;
		const tabs = TABS.map(({ id, label }) => (id === this.tab ? th.fg("accent", th.bold(`[ ${label} ]`)) : th.fg("muted", `  ${label}  `))).join(" ");
		const head = [f.top(), f.rowTruncated(tabs), f.rowTruncated(th.fg("dim", `Saved in ${plain(shortPath(path))}`))];
		if (note) head.push(...wrapTextWithAnsi(note, f.innerWidth).map((line) => f.row(th.fg("warning", line))));
		head.push(f.separator());

		const text = this.notice ?? rows[this.index].help;
		const help = wrapTextWithAnsi(plain(text), f.innerWidth).slice(0, HELP_LINES);
		// Always the same height, so the frame does not jump between rows.
		while (help.length < HELP_LINES) help.push("");
		const hints = ["↑↓ move · ←→ tab · Enter change · Esc close", "↑↓ ←→ Enter Esc"];
		const foot = [
			f.separator(),
			...help.map((line) => f.row(th.fg(this.notice ? "warning" : "muted", line))),
			f.separator(),
			f.rowTruncated(th.fg("dim", hints.find((hint) => visibleWidth(hint) <= f.innerWidth) ?? hints[1])),
			f.bottom(),
		];

		const budget = Math.floor((this.host.terminal?.rows ?? 40) * 0.9) - head.length - foot.length;
		const visible = Math.max(1, Math.min(rows.length, budget));
		const start = Math.max(0, Math.min(this.index - Math.floor(visible / 2), rows.length - visible));
		const labelWidth = Math.min(LABEL_WIDTH, Math.floor(f.innerWidth * 0.45));
		const body = rows.slice(start, start + visible).map((row, offset) => {
			const isSelected = start + offset === this.index;
			const label = padToWidth(truncateToWidth(row.label, labelWidth), labelWidth);
			const value = plain(row.value);
			return f.rowTruncated(isSelected
				? th.fg("accent", `› ${label} │ ${value}`)
				: `  ${th.fg("text", label)} ${th.fg("dim", "│")} ${th.fg("muted", value)}`);
		});
		return [...head, ...body, ...foot];
	}
}

export async function openMinificationSettings(pi: ExtensionAPI, ctx: ExtensionContext, tab: SettingsTab): Promise<void> {
	if (!ctx.hasUI) return;
	if (ctx.mode && ctx.mode !== "tui") {
		ctx.ui.notify("These settings need the interactive terminal UI.", "warning");
		return;
	}
	const buildPage = (id: SettingsTab) => (id === "compaction" ? compactionPage(pi, ctx) : handoffPage(ctx));
	let handle: { setHidden(hidden: boolean): void } | undefined;
	await withHerdrNavigationPassthrough(() => ctx.ui.custom<void>(
		(tui, theme, _keys, done) => new MinificationSettings(tui, theme, buildPage, tab, (hidden) => handle?.setHidden(hidden), () => done()),
		{
			overlay: true,
			overlayOptions: { anchor: "center", width: WIDTH, minWidth: 50, maxHeight: "90%" },
			onHandle: (opened) => { handle = opened; },
		},
	));
}
