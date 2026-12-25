import { join } from "node:path";
import {
  getAgentDir,
  SettingsManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isJsonObject as isRecord, readJsonObject, removeJsonFile, writeJsonObject, type JsonObject } from "../shared/json-store.js";
import { findPromptPreset } from "./presets.js";

export const COMPACTION_REASONS = ["manual", "threshold", "overflow"] as const;
export type CompactionReason = (typeof COMPACTION_REASONS)[number];

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ModelEntry { model: string; thinking?: ThinkingLevel }

export interface CompactionModelConfig {
  /** Tried in order. Pi's session model is the last resort. */
  models: ModelEntry[];
  reasons: CompactionReason[];
  /** Write the summary in the background from this percent of the window. Off when unset. */
  backgroundThresholdPercent?: number;
  /** Compact once context use reaches this percent of the window (Pi's own reserve still applies). */
  hardThresholdPercent?: number;
  /** Time limit for each model. */
  attemptTimeoutSeconds: number;
  /** Replaces Pi's summary prompt. At most one of prompt, promptFile and promptPreset is set. */
  prompt?: string;
  promptFile?: string;
  /** ID of a curated prompt in presets.json. */
  promptPreset?: string;
  /** On quit, compact in a detached process when context is at least this many tokens. */
  compactOnExitMinTokens?: number;
  /**
   * Parsed so existing settings stay valid. Pi 1.4 summaries use the model
   * output limit and do not apply this budget.
   */
  summaryMaxTokens: number;
}

export const DEFAULT_ATTEMPT_TIMEOUT_SECONDS = 90;
export const DEFAULT_SUMMARY_MAX_TOKENS = 24_000;

type Warn = (message: string) => void;

/** Keys that set the same thing. A value in a later layer replaces the whole group, not just its own key. */
const KEY_GROUPS = [
  ["models", "model"],
  ["thinking", "thinkingLevel"],
  ["hardThresholdPercent", "thresholdPercent"],
  ["prompt", "promptFile", "promptPreset"],
];

function merge(global: JsonObject, project: JsonObject): JsonObject {
  const base = { ...global };
  for (const group of KEY_GROUPS) {
    if (group.some((key) => project[key] !== undefined)) for (const key of group) delete base[key];
  }
  return { ...base, ...project };
}

function parseThinking(value: unknown, warn: Warn): ThinkingLevel | undefined {
  if (value === undefined || value === null) return undefined;
  if ((THINKING_LEVELS as readonly unknown[]).includes(value)) return value as ThinkingLevel;
  warn(`Invalid thinking level '${String(value)}'; using the provider default.`);
  return undefined;
}

/** `model` with `thinkingLevel` or `thinking` is the older form of a one-item `models`. */
function parseModels(raw: JsonObject, warn: Warn): ModelEntry[] {
  const list = raw.models ?? [{ model: raw.model, thinking: raw.thinking ?? raw.thinkingLevel }];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item): ModelEntry[] => {
    if (!isRecord(item) || typeof item.model !== "string" || !item.model.trim()) {
      if (raw.models !== undefined) warn("Each item in compactionModel.models needs a provider/model string; skipping one.");
      return [];
    }
    const thinking = parseThinking(item.thinking, warn);
    return [{ model: item.model.trim(), ...(thinking ? { thinking } : {}) }];
  });
}

function parsePercent(name: string, value: unknown, otherwise: string, warn: Warn): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number" && value >= 10 && value <= 99) return value;
  warn(`${name} must be a number from 10 to 99; ${otherwise}.`);
  return undefined;
}

function parseText(name: string, value: unknown, warn: Warn): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim()) return value;
  warn(`${name} must be non-empty text; ignoring it.`);
  return undefined;
}

function section(settings: unknown): unknown {
  return isRecord(settings) ? settings.compactionModel : undefined;
}

export function resolveConfig(
  globalSettings: unknown,
  projectSettings: unknown,
  warn: Warn = (message) => console.warn(`[pi-compaction-model] ${message}`),
): CompactionModelConfig | null {
  const globalSection = section(globalSettings);
  const projectSection = section(projectSettings);

  if (projectSection === false) return null;
  if (globalSection === false && projectSection === undefined) return null;

  const raw = merge(isRecord(globalSection) ? globalSection : {}, isRecord(projectSection) ? projectSection : {});

  if (raw.enabled === false) return null;

  const models = parseModels(raw, warn);
  if (models.length === 0) {
    if (globalSection !== undefined || projectSection !== undefined) {
      warn("compactionModel.models must name at least one provider/model; using Pi's active model.");
    }
    return null;
  }
  return parseConfig(raw, models, warn);
}

function parseConfig(raw: JsonObject, models: ModelEntry[], warn: Warn): CompactionModelConfig {
  let reasons: CompactionReason[] = [...COMPACTION_REASONS];
  if (raw.reasons !== undefined) {
    if (
      Array.isArray(raw.reasons) &&
      raw.reasons.every(
        (reason) =>
          typeof reason === "string" &&
          (COMPACTION_REASONS as readonly string[]).includes(reason),
      )
    ) {
      reasons = [...new Set(raw.reasons)] as CompactionReason[];
    } else {
      warn("reasons must contain only manual, threshold, or overflow; handling all reasons.");
    }
  }

  const hardThresholdPercent = parsePercent("hardThresholdPercent", raw.hardThresholdPercent ?? raw.thresholdPercent, "using Pi's own threshold", warn);
  let backgroundThresholdPercent = parsePercent("backgroundThresholdPercent", raw.backgroundThresholdPercent, "background summaries are off", warn);
  if (backgroundThresholdPercent !== undefined && hardThresholdPercent !== undefined && backgroundThresholdPercent >= hardThresholdPercent) {
    warn("backgroundThresholdPercent must be below hardThresholdPercent; background summaries are off.");
    backgroundThresholdPercent = undefined;
  }

  let attemptTimeoutSeconds = DEFAULT_ATTEMPT_TIMEOUT_SECONDS;
  if (raw.attemptTimeoutSeconds !== undefined) {
    if (typeof raw.attemptTimeoutSeconds === "number" && Number.isFinite(raw.attemptTimeoutSeconds) && raw.attemptTimeoutSeconds > 0) {
      attemptTimeoutSeconds = raw.attemptTimeoutSeconds;
    } else {
      warn(`attemptTimeoutSeconds must be a positive number; using ${DEFAULT_ATTEMPT_TIMEOUT_SECONDS}.`);
    }
  }

  let prompt = parseText("prompt", raw.prompt, warn);
  let promptFile = parseText("promptFile", raw.promptFile, warn);
  let promptPreset = parseText("promptPreset", raw.promptPreset, warn);
  if ([prompt, promptFile, promptPreset].filter((value) => value !== undefined).length > 1) {
    warn("Set only one of prompt, promptFile and promptPreset; using Pi's prompt.");
    prompt = undefined;
    promptFile = undefined;
    promptPreset = undefined;
  }
  if (promptPreset !== undefined && !findPromptPreset(promptPreset)) {
    warn(`Unknown promptPreset '${promptPreset}'; using Pi's prompt.`);
    promptPreset = undefined;
  }

  let compactOnExitMinTokens: number | undefined;
  if (raw.compactOnExitMinTokens !== undefined && raw.compactOnExitMinTokens !== null) {
    if (typeof raw.compactOnExitMinTokens === "number" && raw.compactOnExitMinTokens > 0) {
      compactOnExitMinTokens = raw.compactOnExitMinTokens;
    } else {
      warn("compactOnExitMinTokens must be a positive number; exit compaction is off.");
    }
  }

  let summaryMaxTokens = DEFAULT_SUMMARY_MAX_TOKENS;
  if (raw.summaryMaxTokens !== undefined) {
    if (typeof raw.summaryMaxTokens === "number" && Number.isInteger(raw.summaryMaxTokens) && raw.summaryMaxTokens >= 1000) {
      summaryMaxTokens = raw.summaryMaxTokens;
    } else {
      warn(`summaryMaxTokens must be an integer of at least 1000; using ${DEFAULT_SUMMARY_MAX_TOKENS}.`);
    }
  }

  return {
    models,
    summaryMaxTokens,
    reasons,
    attemptTimeoutSeconds,
    ...(backgroundThresholdPercent === undefined ? {} : { backgroundThresholdPercent }),
    ...(hardThresholdPercent === undefined ? {} : { hardThresholdPercent }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(promptFile === undefined ? {} : { promptFile }),
    ...(promptPreset === undefined ? {} : { promptPreset }),
    ...(compactOnExitMinTokens === undefined ? {} : { compactOnExitMinTokens }),
  };
}

/** Announces that the settings UI wrote or reset the override file. */
export const SETTINGS_CHANGED_EVENT = "compaction-model:settings-changed";

/**
 * The `compactionModel` fields chosen in the settings UI. A null turns off an
 * optional profile default: a threshold, exit compaction or the prompt.
 */
export type CompactionOverrides = JsonObject & { promptPreset?: string | null };

export function overridesPath(path?: string): string {
  return path || process.env.PI_COMPACTION_MODEL_CONFIG || join(getAgentDir(), "pi-compaction-model.json");
}

export function readOverrides(path?: string, warn?: Warn): CompactionOverrides {
  return readJsonObject(overridesPath(path), warn);
}

export function writeOverrides(overrides: CompactionOverrides, path?: string): void {
  writeJsonObject(overridesPath(path), overrides);
}

/** Change some fields and keep the rest. Setting `prompt` also removes `promptFile` and `promptPreset`, and so on for each key group. */
export function updateOverrides(patch: CompactionOverrides, path?: string): CompactionOverrides {
  const next = merge(readOverrides(path), patch);
  writeOverrides(next, path);
  return next;
}

export function resetOverrides(path?: string): void {
  removeJsonFile(overridesPath(path));
}

function withOverrides(globalSection: unknown, overrides: CompactionOverrides | undefined): unknown {
  if (!overrides || Object.keys(overrides).length === 0) return globalSection;
  // A profile that says `false` stays off until an override says `enabled: true`.
  const base = isRecord(globalSection) ? globalSection : globalSection === false ? { enabled: false } : {};
  return merge(base, overrides);
}

/** Profile defaults, then the user's overrides, then the project. Later layers win. */
export function resolveLayeredConfig(
  globalSettings: unknown,
  overrides: CompactionOverrides | undefined,
  projectSettings: unknown,
  warn?: Warn,
): CompactionModelConfig | null {
  return resolveConfig({ compactionModel: withOverrides(section(globalSettings), overrides) }, projectSettings, warn);
}

export interface LoadedConfig {
  config: CompactionModelConfig;
  /** Pi's own compaction settings for the session model. */
  compaction: ReturnType<SettingsManager["getCompactionSettings"]>;
}

type ConfigContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted" | "model">;

function openSettings(ctx: ConfigContext) {
  const trusted = ctx.isProjectTrusted();
  const manager = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: trusted });
  return { manager, global: manager.getGlobalSettings(), project: trusted ? manager.getProjectSettings() : undefined };
}

export function loadConfig(ctx: ConfigContext, warn?: Warn, path?: string): LoadedConfig | null {
  const { manager, global, project } = openSettings(ctx);
  const config = resolveLayeredConfig(global, readOverrides(path, warn), project, warn);
  return config && { config, compaction: manager.getCompactionSettings(ctx.model) };
}

export interface ConfigInspection {
  /** What compaction uses in this project. Null when it uses the session model. */
  effective: CompactionModelConfig | null;
  /** What the profile alone would give. */
  profileDefaults: CompactionModelConfig | null;
  userOverrides: CompactionOverrides;
  hasProjectOverride: boolean;
  /**
   * Profile plus overrides, without the project: the values the UI edits.
   * Filled in even while the custom model is off; `models` may be empty.
   */
  editable: CompactionModelConfig & { enabled: boolean };
}

export function inspectConfig(ctx: ConfigContext, path?: string): ConfigInspection {
  const quiet = () => {};
  const { global, project } = openSettings(ctx);
  const userOverrides = readOverrides(path);
  const layered = withOverrides(section(global), userOverrides);
  const raw = isRecord(layered) ? layered : {};
  const models = parseModels(raw, quiet);
  return {
    effective: resolveLayeredConfig(global, userOverrides, project, quiet),
    profileDefaults: resolveConfig(global, undefined, quiet),
    userOverrides,
    hasProjectOverride: section(project) !== undefined,
    editable: { ...parseConfig(raw, models, quiet), enabled: models.length > 0 && raw.enabled !== false },
  };
}

export function parseModelReference(reference: string): { provider: string; modelId: string } | null {
  const separator = reference.indexOf("/");
  if (separator <= 0 || separator === reference.length - 1) return null;

  const provider = reference.slice(0, separator).trim();
  const modelId = reference.slice(separator + 1).trim();
  return provider && modelId ? { provider, modelId } : null;
}
