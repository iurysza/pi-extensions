/** Handoff settings, stored in pi-handoff.json in Pi's agent folder. Edited with `/handoff settings`. */
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS, type ThinkingLevel } from "../compaction-model/config.js";
import { isJsonObject, readJsonObject, removeJsonFile, writeJsonObject, type JsonObject } from "../shared/json-store.js";

export const PLACEMENTS = ["split", "tab"] as const;
export type Placement = (typeof PLACEMENTS)[number];

export const MODEL_SELECTIONS = ["ask", "current", "fixed"] as const;
export type ModelSelection = (typeof MODEL_SELECTIONS)[number];

export interface FixedModel {
	provider: string;
	model: string;
	thinking?: ThinkingLevel;
}

export interface HandoffConfig {
	defaultPlacement: Placement;
	/** ask: open the picker. current: this session's model. fixed: always `fixedModel`. */
	modelSelection: ModelSelection;
	fixedModel?: FixedModel;
	includeGitState: boolean;
	includeWorkingFiles: boolean;
	/** 1 to 50. */
	maxWorkingFiles: number;
	includeTasks: boolean;
	saveArtifact: boolean;
}

export const DEFAULT_HANDOFF_CONFIG: Readonly<HandoffConfig> = {
	defaultPlacement: "split",
	modelSelection: "ask",
	includeGitState: true,
	includeWorkingFiles: true,
	maxWorkingFiles: 5,
	includeTasks: true,
	saveArtifact: true,
};

export function handoffConfigPath(path?: string): string {
	return path || process.env.PI_HANDOFF_CONFIG || join(getAgentDir(), "pi-handoff.json");
}

function parseFixedModel(value: unknown): FixedModel | undefined {
	if (!isJsonObject(value)) return undefined;
	const { provider, model, thinking } = value;
	if (typeof provider !== "string" || !provider.trim() || typeof model !== "string" || !model.trim()) return undefined;
	const level = THINKING_LEVELS.find((known) => known === thinking);
	return { provider: provider.trim(), model: model.trim(), ...(level ? { thinking: level } : {}) };
}

/** Each bad field falls back to its own default. */
export function parseHandoffConfig(raw: JsonObject): HandoffConfig {
	const defaults = DEFAULT_HANDOFF_CONFIG;
	const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
	const max = raw.maxWorkingFiles;
	const fixedModel = parseFixedModel(raw.fixedModel);
	return {
		defaultPlacement: PLACEMENTS.find((known) => known === raw.defaultPlacement) ?? defaults.defaultPlacement,
		modelSelection: MODEL_SELECTIONS.find((known) => known === raw.modelSelection) ?? defaults.modelSelection,
		...(fixedModel ? { fixedModel } : {}),
		includeGitState: flag(raw.includeGitState, defaults.includeGitState),
		includeWorkingFiles: flag(raw.includeWorkingFiles, defaults.includeWorkingFiles),
		maxWorkingFiles: typeof max === "number" && Number.isInteger(max) && max >= 1 && max <= 50 ? max : defaults.maxWorkingFiles,
		includeTasks: flag(raw.includeTasks, defaults.includeTasks),
		saveArtifact: flag(raw.saveArtifact, defaults.saveArtifact),
	};
}

export function loadHandoffConfig(path?: string): HandoffConfig {
	return parseHandoffConfig(readJsonObject(handoffConfigPath(path)));
}

export function hasHandoffOverrides(path?: string): boolean {
	return Object.keys(readJsonObject(handoffConfigPath(path))).length > 0;
}

export function writeHandoffConfig(config: Partial<HandoffConfig>, path?: string): void {
	writeJsonObject(handoffConfigPath(path), { ...config });
}

/** Change some fields and keep the rest of the file. An undefined value removes the field. */
export function updateHandoffConfig(patch: Partial<HandoffConfig>, path?: string): HandoffConfig {
	const next = { ...readJsonObject(handoffConfigPath(path)), ...patch };
	writeHandoffConfig(next, path);
	return parseHandoffConfig(next);
}

export function resetHandoffConfig(path?: string): void {
	removeJsonFile(handoffConfigPath(path));
}

/** Leading --tab and --split choose the placement; the last one wins. The rest is the goal. */
export function parseHandoffArgs(raw: string, defaultPlacement: Placement): { placement: Placement; goal: string } {
	let placement = defaultPlacement;
	let goal = raw.trim();
	for (let flag = /^--(tab|split)(?:\s+|$)/.exec(goal); flag; flag = /^--(tab|split)(?:\s+|$)/.exec(goal)) {
		placement = flag[1] as Placement;
		goal = goal.slice(flag[0].length);
	}
	return { placement, goal };
}
