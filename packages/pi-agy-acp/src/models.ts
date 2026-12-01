// Live Antigravity ACP model parsing and mapping to Pi's Model shape.
//
// Models come from `agy acp` (`initialize` promptCapabilities + `session/new`
// `configOptions` and `models.availableModels`). There is no hardcoded model
// list in code.
//
// Each ACP base model (e.g. `gemini-4-neon`, `claude-opus-5-5`,
// `gemini-pro-orchestrator-neon`) becomes one Pi model. Supported thinking
// tiers (`low`, `medium`, `high`, `xhigh`) map onto Pi's thinking level toggle
// (`Shift+Tab`) via `thinkingLevelMap`, never as separate picker rows.

import { spawn } from "node:child_process";
import type { Api, Model, ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export type AgyProviderModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

const DEFAULT_RAW_TIMEOUT_MS = 8_000;

/** Stdout ceiling for read-only `agy` subprocess helpers (shared with usage.ts). */
export const MODELS_OUTPUT_CAP_BYTES = 1024 * 1024;

/** Reasoning-effort tiers agy accepts via ACP `thought_level`. */
export type AgyEffort = "low" | "medium" | "high" | "xhigh";

const EFFORT_RANK: Record<AgyEffort, number> = { low: 0, medium: 1, high: 2, xhigh: 3 };

/** Ordered from lowest to highest effort, used for sorting and clamping. */
export const AGY_EFFORT_ORDER: readonly AgyEffort[] = ["low", "medium", "high", "xhigh"];

const VALID_EFFORTS = new Set<string>(AGY_EFFORT_ORDER);

/** Split a qualified ACP modelId into `(base, tier)`. */
const TIER_RE = /^(.+)-(xhigh|high|medium|low)$/;

/** Strip a trailing `(Low|Medium|High|XHigh|Extra)` suffix from display labels
 *  when deriving base names from `models.availableModels` alone. */
const DISPLAY_TIER_RE = /\s*\((?:Low|Medium|High|XHigh|Extra)\)\s*$/i;

export interface AgyPromptCapabilities {
	image: boolean;
	audio: boolean;
	embeddedContext: boolean;
}

export const DEFAULT_PROMPT_CAPABILITIES: AgyPromptCapabilities = {
	image: false,
	audio: false,
	embeddedContext: false,
};

export interface AgyModelEntry {
	/** Exact ACP `configOptions[category="model"]` value (e.g. `"gemini-4-neon"`). */
	full: string;
	/** Pi model id (same as `full`). */
	id: string;
	/** Human-readable base name from ACP (e.g. `"Gemini 4 Neon"`). */
	displayName?: string;
	/** Supported ACP `thought_level` tiers for this base model. Absent when the
	 *  model has no thinking toggle (e.g. `gemini-pro-orchestrator-*`). */
	efforts?: AgyEffort[];
	/** Context window in tokens (from ACP metadata if provided, else documented family default). */
	contextWindow?: number;
	/** Max output tokens (from ACP metadata if provided, else documented family default). */
	maxTokens?: number;
}

export interface AcpSelectOption {
	value: string;
	name?: string;
	description?: string;
	contextWindow?: number;
	maxContextTokens?: number;
	maxInputTokens?: number;
	maxTokens?: number;
	maxOutputTokens?: number;
	_meta?: Record<string, unknown>;
}

export interface AcpSelectOptionGroup {
	group?: string;
	name?: string;
	options?: AcpSelectOption[];
}

export interface AcpConfigOption {
	id?: string;
	name?: string;
	category?: string;
	type?: string;
	currentValue?: string;
	options?: Array<AcpSelectOption | AcpSelectOptionGroup>;
}

export interface AcpAvailableModel {
	modelId?: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	maxOutputTokens?: number;
	_meta?: Record<string, unknown>;
}

export interface AcpInitializeResult {
	protocolVersion?: number;
	agentCapabilities?: {
		promptCapabilities?: {
			image?: boolean;
			audio?: boolean;
			embeddedContext?: boolean;
		};
		_meta?: Record<string, unknown>;
	};
	agentInfo?: {
		name?: string;
		version?: string;
	};
}

export interface AcpSessionNewResult {
	sessionId?: string;
	configOptions?: AcpConfigOption[];
	models?: {
		availableModels?: AcpAvailableModel[];
		currentModelId?: string;
	};
	_meta?: Record<string, unknown>;
}

export interface ParsedAcpCatalog {
	entries: AgyModelEntry[];
	promptCapabilities: AgyPromptCapabilities;
	agentVersion?: string;
	currentModel?: string;
	currentThoughtLevel?: AgyEffort;
}

export interface SessionConfigState {
	currentModel?: string;
	currentThoughtLevel?: AgyEffort;
	thoughtOptions: AgyEffort[];
}

export interface ConfigOptionSwitch {
	configId: "model" | "thought_level";
	value: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function isAgyEffort(value: unknown): value is AgyEffort {
	return typeof value === "string" && VALID_EFFORTS.has(value);
}

/** Documented family defaults used because `agy acp` 1.5.21 does not include
 *  context window or max output limits in `initialize` or `session/new`. */
export function defaultLimitsForModel(modelId: string): { contextWindow: number; maxTokens: number } {
	if (/^gemini-/i.test(modelId)) {
		return { contextWindow: 1_000_000, maxTokens: 65_536 };
	}
	if (/^claude-/i.test(modelId)) {
		return { contextWindow: 200_000, maxTokens: 64_000 };
	}
	return { contextWindow: 200_000, maxTokens: 32_768 };
}

function extractLimits(source: Record<string, unknown> | undefined): { contextWindow?: number; maxTokens?: number } {
	if (!source) return {};
	const meta = asRecord(source._meta);
	const agyMeta = asRecord(meta?.antigravity);
	const contextWindow =
		positiveInt(source.contextWindow) ??
		positiveInt(source.maxContextTokens) ??
		positiveInt(source.maxInputTokens) ??
		positiveInt(meta?.contextWindow) ??
		positiveInt(agyMeta?.contextWindow);
	const maxTokens =
		positiveInt(source.maxTokens) ??
		positiveInt(source.maxOutputTokens) ??
		positiveInt(meta?.maxTokens) ??
		positiveInt(meta?.maxOutputTokens) ??
		positiveInt(agyMeta?.maxTokens) ??
		positiveInt(agyMeta?.maxOutputTokens);
	return {
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(maxTokens !== undefined ? { maxTokens } : {}),
	};
}

/** Flatten both flat ACP select options and grouped option lists. */
export function flattenConfigOptionChoices(option: AcpConfigOption | undefined): AcpSelectOption[] {
	if (!option || !Array.isArray(option.options)) return [];
	const out: AcpSelectOption[] = [];
	for (const item of option.options) {
		const rec = asRecord(item);
		if (!rec) continue;
		if (Array.isArray(rec.options)) {
			for (const nested of rec.options) {
				const nestedRec = asRecord(nested);
				if (nestedRec && typeof nestedRec.value === "string" && nestedRec.value.trim().length > 0) {
					out.push(nestedRec as unknown as AcpSelectOption);
				}
			}
		} else if (typeof rec.value === "string" && rec.value.trim().length > 0) {
			out.push(rec as unknown as AcpSelectOption);
		}
	}
	return out;
}

/** Extract prompt capabilities from an ACP `initialize` result. */
export function parsePromptCapabilities(initResult: AcpInitializeResult | undefined): AgyPromptCapabilities {
	const pc = initResult?.agentCapabilities?.promptCapabilities;
	return {
		image: pc?.image === true,
		audio: pc?.audio === true,
		embeddedContext: pc?.embeddedContext === true,
	};
}

/** Extract active model, active thought level, and available thought levels
 *  from an ACP `configOptions` array (returned by `session/new`, `session/load`,
 *  or `session/set_config_option`). */
export function parseSessionConfigState(configOptions: unknown): SessionConfigState {
	if (!Array.isArray(configOptions)) return { thoughtOptions: [] };
	const list = configOptions as AcpConfigOption[];
	const modelOpt = list.find((c) => c?.category === "model" || c?.id === "model");
	const thoughtOpt = list.find((c) => c?.category === "thought_level" || c?.id === "thought_level");
	const thoughtOptions = flattenConfigOptionChoices(thoughtOpt)
		.map((o) => o.value)
		.filter(isAgyEffort)
		.sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]);
	const currentModel = typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : undefined;
	const currentThoughtLevel = isAgyEffort(thoughtOpt?.currentValue) ? thoughtOpt.currentValue : undefined;
	return {
		...(currentModel ? { currentModel } : {}),
		...(currentThoughtLevel ? { currentThoughtLevel } : {}),
		thoughtOptions,
	};
}

/** Parse ACP `initialize` + `session/new` results into normalized base model
 *  entries with exact per-model thinking effort sets. */
export function parseAcpCatalog(
	initResult: AcpInitializeResult | undefined,
	sessionNewResult: AcpSessionNewResult | undefined,
): ParsedAcpCatalog {
	const promptCapabilities = parsePromptCapabilities(initResult);
	const agentVersion =
		typeof initResult?.agentInfo?.version === "string" && initResult.agentInfo.version.length > 0
			? initResult.agentInfo.version
			: undefined;

	const configOptions = Array.isArray(sessionNewResult?.configOptions) ? sessionNewResult.configOptions : [];
	const modelOpt = configOptions.find((c) => c?.category === "model" || c?.id === "model");
	const thoughtOpt = configOptions.find((c) => c?.category === "thought_level" || c?.id === "thought_level");
	const state = parseSessionConfigState(configOptions);

	// Derive exact per-base effort sets from `models.availableModels` when present.
	const effortsByBase = new Map<string, Set<AgyEffort>>();
	const limitsByBase = new Map<string, { contextWindow?: number; maxTokens?: number }>();
	const availableModels = Array.isArray(sessionNewResult?.models?.availableModels)
		? sessionNewResult.models.availableModels
		: [];

	for (const item of availableModels) {
		const modelId = typeof item?.modelId === "string" ? item.modelId.trim() : "";
		if (!modelId) continue;
		const m = TIER_RE.exec(modelId);
		const base = m ? (m[1] as string) : modelId;
		const tier = m && isAgyEffort(m[2]) ? m[2] : null;
		if (tier) {
			let set = effortsByBase.get(base);
			if (!set) {
				set = new Set<AgyEffort>();
				effortsByBase.set(base, set);
			}
			set.add(tier);
		}
		const limits = extractLimits(asRecord(item));
		if (limits.contextWindow !== undefined || limits.maxTokens !== undefined) {
			limitsByBase.set(base, { ...limitsByBase.get(base), ...limits });
		}
	}

	// Merge active model's `thought_level` options so servers that omit
	// `models.availableModels` still expose accurate tiers for the active model.
	if (state.currentModel && state.thoughtOptions.length > 0) {
		let set = effortsByBase.get(state.currentModel);
		if (!set) {
			set = new Set<AgyEffort>();
			effortsByBase.set(state.currentModel, set);
		}
		for (const tier of state.thoughtOptions) set.add(tier);
	}

	const entries: AgyModelEntry[] = [];
	const seen = new Set<string>();
	const choices = flattenConfigOptionChoices(modelOpt);

	if (choices.length > 0) {
		for (const choice of choices) {
			const value = choice.value.trim();
			if (!value || seen.has(value)) continue;
			seen.add(value);

			const rawName = typeof choice.name === "string" ? choice.name.trim() : "";
			const displayName = rawName.length > 0 ? rawName : modelDisplayName(value);
			const effortSet = effortsByBase.get(value);
			const efforts = effortSet && effortSet.size > 0
				? [...effortSet].sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b])
				: undefined;

			const choiceLimits = extractLimits(asRecord(choice));
			const mergedLimits = { ...limitsByBase.get(value), ...choiceLimits };
			const defaults = defaultLimitsForModel(value);

			entries.push({
				full: value,
				id: value,
				displayName,
				...(efforts ? { efforts } : {}),
				contextWindow: mergedLimits.contextWindow ?? defaults.contextWindow,
				maxTokens: mergedLimits.maxTokens ?? defaults.maxTokens,
			});
		}
	} else if (availableModels.length > 0) {
		// Graceful fallback for ACP servers that omit `configOptions` and only
		// populate `models.availableModels`.
		const baseNames = new Map<string, string>();
		const baseOrder: string[] = [];
		for (const item of availableModels) {
			const modelId = typeof item?.modelId === "string" ? item.modelId.trim() : "";
			if (!modelId) continue;
			const m = TIER_RE.exec(modelId);
			const base = m ? (m[1] as string) : modelId;
			if (!seen.has(base)) {
				seen.add(base);
				baseOrder.push(base);
				const rawName = typeof item?.name === "string" ? item.name.replace(DISPLAY_TIER_RE, "").trim() : "";
				baseNames.set(base, rawName || modelDisplayName(base));
			}
		}
		for (const base of baseOrder) {
			const effortSet = effortsByBase.get(base);
			const efforts = effortSet && effortSet.size > 0
				? [...effortSet].sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b])
				: undefined;
			const limits = limitsByBase.get(base);
			const defaults = defaultLimitsForModel(base);
			entries.push({
				full: base,
				id: base,
				displayName: baseNames.get(base) ?? modelDisplayName(base),
				...(efforts ? { efforts } : {}),
				contextWindow: limits?.contextWindow ?? defaults.contextWindow,
				maxTokens: limits?.maxTokens ?? defaults.maxTokens,
			});
		}
	}

	// Ignore thoughtOpt variable lint when choices empty.
	void thoughtOpt;

	return {
		entries,
		promptCapabilities,
		...(agentVersion ? { agentVersion } : {}),
		...(state.currentModel ? { currentModel: state.currentModel } : {}),
		...(state.currentThoughtLevel ? { currentThoughtLevel: state.currentThoughtLevel } : {}),
	};
}

/** Map Pi's thinking level onto one of the tiers `efforts` the base actually
 *  supports, clamping to the nearest available (upwards first, then downwards).
 *  When Pi sends no level we fall back to the first available tier. */
export function toAgyEffort(
	reasoning: ThinkingLevel | undefined,
	efforts: readonly AgyEffort[],
): AgyEffort {
	let candidate: AgyEffort;
	switch (reasoning) {
		case "minimal":
		case "low":
			candidate = "low";
			break;
		case "medium":
			candidate = "medium";
			break;
		case "xhigh":
			candidate = "xhigh";
			break;
		case "high":
		case "max":
			candidate = "high";
			break;
		default:
			candidate = efforts[0] ?? "low";
	}
	if (efforts.includes(candidate)) return candidate;
	const i = AGY_EFFORT_ORDER.indexOf(candidate);
	for (let j = i; j < AGY_EFFORT_ORDER.length; j++) {
		if (efforts.includes(AGY_EFFORT_ORDER[j]!)) return AGY_EFFORT_ORDER[j]!;
	}
	for (let j = i - 1; j >= 0; j--) {
		if (efforts.includes(AGY_EFFORT_ORDER[j]!)) return AGY_EFFORT_ORDER[j]!;
	}
	return efforts[0] ?? "low";
}

/** Compute the minimal `session/set_config_option` calls needed to switch an
 *  existing ACP session to `(targetModel, targetReasoning)` without respawning. */
export function planConfigOptionSwitches(
	current: SessionConfigState,
	targetModel: string,
	targetReasoning: ThinkingLevel | undefined,
	targetEfforts: readonly AgyEffort[] | undefined,
): ConfigOptionSwitch[] {
	const switches: ConfigOptionSwitch[] = [];
	const modelChanged = current.currentModel !== targetModel;
	if (modelChanged) {
		switches.push({ configId: "model", value: targetModel });
	}
	const effectiveEfforts =
		targetEfforts && targetEfforts.length > 0
			? targetEfforts
			: !modelChanged && current.thoughtOptions.length > 0
				? current.thoughtOptions
				: undefined;
	if (effectiveEfforts && effectiveEfforts.length > 0) {
		const desiredEffort = toAgyEffort(targetReasoning, effectiveEfforts);
		if (modelChanged || current.currentThoughtLevel !== desiredEffort) {
			switches.push({ configId: "thought_level", value: desiredEffort });
		}
	}
	return switches;
}

/** Build the thinkingLevelMap for an effort-driven base: hide "off", "minimal",
 *  "max", and any of low/medium/high/xhigh the base doesn't offer. Pi's
 *  `getSupportedThinkingLevels` treats `null` as hidden for low/medium/high,
 *  and requires an explicit non-null entry for `xhigh` to appear at all. */
export function thinkingLevelMapFor(efforts: readonly AgyEffort[]): ThinkingLevelMap {
	const map: Record<string, string | null> = { off: null, minimal: null, max: null };
	for (const level of AGY_EFFORT_ORDER) {
		if (!efforts.includes(level)) map[level] = null;
	}
	if (efforts.includes("xhigh")) map.xhigh = "xhigh";
	return map as ThinkingLevelMap;
}

/** "gemini-4-neon" -> "Gemini 4 Neon", "claude-opus-5-5" -> "Claude Opus 5.5". */
export function modelDisplayName(slug: string): string {
	const tokens = slug.split("-").filter(Boolean);
	const words: string[] = [];
	for (const token of tokens) {
		const prev = words[words.length - 1];
		if (/^\d+$/.test(token) && prev !== undefined && /^\d+(\.\d+)*$/.test(prev)) {
			words[words.length - 1] = `${prev}.${token}`;
		} else {
			words.push(token.charAt(0).toUpperCase() + token.slice(1));
		}
	}
	return words.join(" ");
}

/** Convert promptCapabilities to Pi's model `input` array. */
export function inputModalitiesFor(promptCapabilities: AgyPromptCapabilities): Array<"text" | "image"> {
	return promptCapabilities.image ? ["text", "image"] : ["text"];
}

/** Project an `AgyModelEntry` to Pi's `Model<Api>` shape. */
export function toPiModel(
	entry: AgyModelEntry,
	input: Array<"text" | "image"> = ["text"],
): Model<Api> {
	const effortDriven = Boolean(entry.efforts && entry.efforts.length > 0);
	const baseLabel = entry.displayName?.trim() || modelDisplayName(entry.full);
	const name = baseLabel.endsWith("(agy)") ? baseLabel : `${baseLabel} (agy)`;
	const defaults = defaultLimitsForModel(entry.full);
	return {
		id: entry.id,
		name,
		api: "agy-bridge" as Api,
		provider: "agy",
		baseUrl: "agy-bridge://agy",
		reasoning: effortDriven,
		...(effortDriven ? { thinkingLevelMap: thinkingLevelMapFor(entry.efforts!) } : {}),
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: entry.contextWindow ?? defaults.contextWindow,
		maxTokens: entry.maxTokens ?? defaults.maxTokens,
	};
}

/** Project an `AgyModelEntry` to Pi's chat `ProviderModelConfig` shape for
 *  `pi.registerProvider` and `refreshModels`. */
export function toProviderModelConfig(
	entry: AgyModelEntry,
	promptCapabilities: AgyPromptCapabilities = DEFAULT_PROMPT_CAPABILITIES,
): AgyProviderModelConfig {
	const m = toPiModel(entry, inputModalitiesFor(promptCapabilities));
	return {
		id: m.id,
		name: m.name,
		api: m.api,
		reasoning: m.reasoning,
		...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
		input: m.input,
		cost: m.cost,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
	};
}

/** Lowercase slug helper retained for callers that normalize labels. */
export function slugify(full: string): string {
	return full
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** Spawn a read-only `agy` listing/quota subcommand and return its raw stdout.
 *  Shared with `src/usage.ts` (`/usage` quota report). Returns "" on failure,
 *  timeout, or stdout past `capBytes`. */
export async function spawnAgyRaw(
	binary: string,
	args: string[],
	timeoutMs: number = DEFAULT_RAW_TIMEOUT_MS,
	capBytes: number = MODELS_OUTPUT_CAP_BYTES,
): Promise<string> {
	try {
		return await new Promise<string>((resolve, reject) => {
			const proc = spawn(binary, args, {
				stdio: ["ignore", "pipe", "ignore"],
				shell: false,
			});
			proc.stdout?.setEncoding("utf8");
			let out = "";
			let done = false;
			let capped = false;
			const finish = (v: string) => {
				if (done) return;
				done = true;
				clearTimeout(watchdog);
				resolve(v);
			};
			proc.stdout?.on("data", (d: string) => {
				if (capped) return;
				if (out.length + d.length > capBytes) {
					capped = true;
					try {
						proc.kill("SIGKILL");
					} catch {
						/* already gone */
					}
					finish("");
					return;
				}
				out += d;
			});
			proc.on("error", (err) => {
				clearTimeout(watchdog);
				reject(err);
			});
			proc.on("close", (code) => finish(code === 0 ? out : ""));
			const watchdog = setTimeout(() => {
				try {
					proc.kill("SIGKILL");
				} catch {
					/* already gone */
				}
				finish("");
			}, timeoutMs);
		});
	} catch {
		return "";
	}
}
