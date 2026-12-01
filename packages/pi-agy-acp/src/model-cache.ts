// On-disk cache for Antigravity ACP model catalogs.
//
// Stored at `<agentDir>/pi-agy-acp/models-cache.json` (mode 0o600, atomic
// temp-file + rename). Pi startup reads this synchronously (< 1 ms) so warm
// boots never spawn `agy`. Stale caches are refreshed asynchronously via Pi's
// `refreshModels` hook.

import fs from "node:fs";
import path from "node:path";
import { bridgeDir } from "./config.js";
import {
	isAgyEffort,
	type AgyEffort,
	type AgyModelEntry,
	type AgyPromptCapabilities,
} from "./models.js";

export const MODEL_CACHE_VERSION = 2;
export const DEFAULT_MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const MODEL_CACHE_DISABLE_ENV = "PI_AGY_ACP_DISABLE_MODEL_CACHE";
export const MODEL_CACHE_TTL_ENV = "PI_AGY_ACP_MODELS_CACHE_TTL_MS";

export interface ModelCacheData {
	version: typeof MODEL_CACHE_VERSION;
	fetchedAt: number;
	agentVersion?: string;
	promptCapabilities: AgyPromptCapabilities;
	entries: AgyModelEntry[];
}

export function modelCachePath(): string {
	return path.join(bridgeDir(), "models-cache.json");
}

export function isModelCacheDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[MODEL_CACHE_DISABLE_ENV]?.trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function getModelCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[MODEL_CACHE_TTL_ENV];
	if (raw === undefined) return DEFAULT_MODEL_CACHE_TTL_MS;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MODEL_CACHE_TTL_MS;
	return parsed;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function isValidPromptCapabilities(value: unknown): value is AgyPromptCapabilities {
	const rec = asRecord(value);
	return (
		rec !== null &&
		typeof rec.image === "boolean" &&
		typeof rec.audio === "boolean" &&
		typeof rec.embeddedContext === "boolean"
	);
}

function isValidModelEntry(value: unknown): value is AgyModelEntry {
	const rec = asRecord(value);
	if (!rec) return false;
	if (typeof rec.id !== "string" || rec.id.length === 0) return false;
	if (typeof rec.full !== "string" || rec.full.length === 0) return false;
	if (rec.displayName !== undefined && typeof rec.displayName !== "string") return false;
	if (rec.efforts !== undefined) {
		if (!Array.isArray(rec.efforts) || !rec.efforts.every(isAgyEffort)) return false;
	}
	if (rec.contextWindow !== undefined && (typeof rec.contextWindow !== "number" || !Number.isSafeInteger(rec.contextWindow) || rec.contextWindow <= 0)) {
		return false;
	}
	if (rec.maxTokens !== undefined && (typeof rec.maxTokens !== "number" || !Number.isSafeInteger(rec.maxTokens) || rec.maxTokens <= 0)) {
		return false;
	}
	return true;
}

/** Validate a parsed JSON object against the v2 cache schema. Returns null on
 *  corrupt, empty, legacy v1, or clock-skewed payloads. */
export function parseModelCacheData(value: unknown, now: number = Date.now()): ModelCacheData | null {
	const rec = asRecord(value);
	if (!rec) return null;
	if (rec.version !== MODEL_CACHE_VERSION) return null;
	if (
		typeof rec.fetchedAt !== "number" ||
		!Number.isSafeInteger(rec.fetchedAt) ||
		rec.fetchedAt < 0 ||
		rec.fetchedAt > now + MAX_CACHE_CLOCK_SKEW_MS
	) {
		return null;
	}
	if (rec.agentVersion !== undefined && typeof rec.agentVersion !== "string") return null;
	if (!isValidPromptCapabilities(rec.promptCapabilities)) return null;
	if (!Array.isArray(rec.entries) || rec.entries.length === 0 || !rec.entries.every(isValidModelEntry)) {
		return null;
	}
	return {
		version: MODEL_CACHE_VERSION,
		fetchedAt: rec.fetchedAt,
		...(rec.agentVersion ? { agentVersion: rec.agentVersion } : {}),
		promptCapabilities: {
			image: rec.promptCapabilities.image,
			audio: rec.promptCapabilities.audio,
			embeddedContext: rec.promptCapabilities.embeddedContext,
		},
		entries: rec.entries.map((entry) => ({
			full: entry.full,
			id: entry.id,
			...(entry.displayName ? { displayName: entry.displayName } : {}),
			...(entry.efforts && entry.efforts.length > 0 ? { efforts: [...entry.efforts] as AgyEffort[] } : {}),
			...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
			...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
		})),
	};
}

/** Read and validate the on-disk model cache. Returns null when disabled,
 *  missing, corrupt, legacy v1, or empty. */
export function readModelCache(
	cachePath: string = modelCachePath(),
	opts: { now?: number; env?: NodeJS.ProcessEnv } = {},
): ModelCacheData | null {
	if (isModelCacheDisabled(opts.env)) return null;
	try {
		const raw = fs.readFileSync(cachePath, "utf8");
		return parseModelCacheData(JSON.parse(raw), opts.now);
	} catch {
		return null;
	}
}

/** True when `cache` is within `ttlMs` of `now`. */
export function isModelCacheFresh(
	cache: Pick<ModelCacheData, "fetchedAt">,
	now: number = Date.now(),
	ttlMs: number = getModelCacheTtlMs(),
): boolean {
	if (ttlMs <= 0) return false;
	return now - cache.fetchedAt < ttlMs;
}

/** Atomically persist a non-empty ACP model catalog (temp file + rename, mode
 *  0o600). Returns false when disabled, empty, or on I/O error. */
export function writeModelCache(
	input: Omit<ModelCacheData, "version" | "fetchedAt"> & { fetchedAt?: number },
	cachePath: string = modelCachePath(),
	opts: { env?: NodeJS.ProcessEnv } = {},
): boolean {
	if (isModelCacheDisabled(opts.env)) return false;
	if (!Array.isArray(input.entries) || input.entries.length === 0) return false;
	const data: ModelCacheData = {
		version: MODEL_CACHE_VERSION,
		fetchedAt: input.fetchedAt ?? Date.now(),
		...(input.agentVersion ? { agentVersion: input.agentVersion } : {}),
		promptCapabilities: input.promptCapabilities,
		entries: input.entries,
	};
	const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
	try {
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
		fs.chmodSync(tmp, 0o600);
		fs.renameSync(tmp, cachePath);
		return true;
	} catch {
		try {
			fs.unlinkSync(tmp);
		} catch {
			/* best effort */
		}
		return false;
	}
}
