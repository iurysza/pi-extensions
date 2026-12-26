import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import {
	CURSOR_APPROX_CHARS_PER_TOKEN,
	CURSOR_IMAGE_TOKEN_ESTIMATE,
	estimateCursorContextTokens,
	estimateCursorTextTokens,
	type CursorPromptOptions,
} from "./context.js";
import { asRecord, getNumber } from "./cursor-record-utils.js";
import type { CursorRuntime } from "./cursor-config.js";

export interface CursorUsagePromptOptions extends CursorPromptOptions {
	maxInputTokens: number;
	charsPerToken: number;
	imageTokenEstimate: number;
}

export interface CursorSdkTurnUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

function getPromptInputTokenBudget(model: Model<Api>): number {
	const outputReserveTokens = Math.min(model.maxTokens, Math.max(1, Math.floor(model.contextWindow * 0.2)));
	return Math.max(1, model.contextWindow - outputReserveTokens);
}

export function getCursorPromptOptions(model: Model<Api>): CursorUsagePromptOptions {
	return {
		maxInputTokens: getPromptInputTokenBudget(model),
		charsPerToken: CURSOR_APPROX_CHARS_PER_TOKEN,
		imageTokenEstimate: CURSOR_IMAGE_TOKEN_ESTIMATE,
	};
}

function getNonNegativeTokenCount(record: Record<string, unknown> | undefined, key: string): number | undefined {
	const value = getNumber(record, key);
	return value === undefined || value < 0 ? undefined : Math.floor(value);
}

export function readCursorSdkTurnUsage(value: unknown): CursorSdkTurnUsage | undefined {
	const record = asRecord(value);
	const inputTokens = getNonNegativeTokenCount(record, "inputTokens");
	const outputTokens = getNonNegativeTokenCount(record, "outputTokens");
	const cacheReadTokens = getNonNegativeTokenCount(record, "cacheReadTokens");
	const cacheWriteTokens = getNonNegativeTokenCount(record, "cacheWriteTokens");
	if (inputTokens === undefined || outputTokens === undefined || cacheReadTokens === undefined || cacheWriteTokens === undefined) return undefined;
	return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

export function readCursorSdkTurnUsageFromUpdate(update: unknown): CursorSdkTurnUsage | undefined {
	const record = asRecord(update);
	return record?.type === "turn-ended" ? readCursorSdkTurnUsage(record.usage) : undefined;
}

function stringifyUsageValue(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return String(value);
	}
}

export function estimateCursorAssistantSessionOutputTokens(message: AssistantMessage): number {
	const parts = message.content
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return block.thinking;
			if (block.type === "toolCall") {
				return `Tool call (${block.name}, call ${block.id}): ${stringifyUsageValue(block.arguments)}`;
			}
			return "";
		})
		.filter(Boolean);
	return estimateCursorTextTokens(parts.join("\n"), { charsPerToken: CURSOR_APPROX_CHARS_PER_TOKEN });
}

function withAssistantMessage(context: Context, partial: AssistantMessage): Context {
	return { ...context, messages: [...context.messages, partial] };
}

export function estimateCursorContextTotalTokens(partial: AssistantMessage, model: Model<Api>, context: Context): number {
	return estimateCursorContextTokens(withAssistantMessage(context, partial), getCursorPromptOptions(model));
}

function getCursorSdkUncachedInputTokens(turnUsage: CursorSdkTurnUsage): number {
	// Observed raw local turn-ended.usage: inputTokens is the full prompt; cache fields partition it.
	// SDK 1.0.37 summed all four fields into totalTokens; 1.2.0 totals input plus output.
	// Pi still needs the uncached remainder because its prompt components are disjoint.
	return turnUsage.inputTokens - turnUsage.cacheReadTokens - turnUsage.cacheWriteTokens;
}

export function isCursorSdkUsageSafeForPiMessage(turnUsage: CursorSdkTurnUsage, model: Model<Api>): boolean {
	const counts = [turnUsage.inputTokens, turnUsage.outputTokens, turnUsage.cacheReadTokens, turnUsage.cacheWriteTokens];
	const uncachedInput = getCursorSdkUncachedInputTokens(turnUsage);
	return (
		counts.every((count) => Number.isFinite(count) && count >= 0) &&
		Number.isFinite(uncachedInput) &&
		uncachedInput >= 0 &&
		turnUsage.outputTokens <= model.maxTokens &&
		turnUsage.inputTokens + turnUsage.outputTokens <= model.contextWindow
	);
}

export function applyCursorSdkUsage(partial: AssistantMessage, turnUsage: CursorSdkTurnUsage): void {
	// Pi treats input/cacheRead/cacheWrite as disjoint additive prompt components.
	partial.usage.input = getCursorSdkUncachedInputTokens(turnUsage);
	partial.usage.output = turnUsage.outputTokens;
	partial.usage.cacheRead = turnUsage.cacheReadTokens;
	partial.usage.cacheWrite = turnUsage.cacheWriteTokens;
	// totalTokens is context occupancy (full prompt + output), not the sum of spend components alone.
	partial.usage.totalTokens = turnUsage.inputTokens + turnUsage.outputTokens;
}

function isCompatibleCursorAssistantMeasurement(assistant: AssistantMessage, model: Model<Api>): boolean {
	return assistant.api === model.api && assistant.provider === model.provider && assistant.model === model.id;
}

// Text Pi's convertToLlm puts in front of a compaction summary. Not exported from the package
// root; test/cursor-usage-accounting.test.ts pins it against the real convertToLlm output.
const COMPACTION_SUMMARY_MARKER = "The conversation history before this point was compacted into the following summary:";

function getFiniteTimestamp(message: Context["messages"][number]): number | undefined {
	const { timestamp } = message as { timestamp?: unknown };
	return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : undefined;
}

function isCompactionSummary(message: Context["messages"][number]): boolean {
	const { role, content } = message as { role?: unknown; content?: unknown };
	if (role === "compactionSummary") return true;
	if (role !== "user") return false;
	if (typeof content === "string") return content.startsWith(COMPACTION_SUMMARY_MARKER);
	if (!Array.isArray(content)) return false;
	const first = content[0] as { type?: unknown; text?: unknown } | undefined;
	return first?.type === "text" && typeof first.text === "string" && first.text.startsWith(COMPACTION_SUMMARY_MARKER);
}

/**
 * Pi puts a compaction summary, stamped with the compaction time, in front of the older messages it keeps.
 * A reply that follows a strictly newer summary measured the pre-compaction context. Both timestamps must
 * be finite; anything else keeps the floor.
 */
function predatesCompaction(context: Context, index: number): boolean {
	const replyTime = getFiniteTimestamp(context.messages[index]);
	if (replyTime === undefined) return false;
	for (let before = 0; before < index; before += 1) {
		const message = context.messages[before];
		if (!isCompactionSummary(message)) continue;
		const summaryTime = getFiniteTimestamp(message);
		if (summaryTime !== undefined && summaryTime > replyTime) return true;
	}
	return false;
}

function getLastAcceptedContextOccupancy(context: Context, model: Model<Api>): number {
	for (let index = context.messages.length - 1; index >= 0; index -= 1) {
		const message = context.messages[index];
		if (message.role !== "assistant" || !("usage" in message)) continue;
		const assistant = message as AssistantMessage;
		if (assistant.stopReason === "aborted" || assistant.stopReason === "error" || !assistant.usage) continue;
		if (!isCompatibleCursorAssistantMeasurement(assistant, model)) continue;
		const { usage } = assistant;
		const total =
			usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		if (!Number.isFinite(total) || total <= 0 || total > model.contextWindow) continue;
		// Checked once, for the selected measurement only. Earlier replies predate the same summary.
		return predatesCompaction(context, index) ? 0 : total;
	}
	return 0;
}

export function applyCursorApproximateUsage(partial: AssistantMessage, model: Model<Api>, context: Context, sessionInputTokens: number): void {
	const outputTokens = estimateCursorAssistantSessionOutputTokens(partial);
	partial.usage.input = Math.max(0, sessionInputTokens);
	partial.usage.output = outputTokens;
	partial.usage.cacheRead = 0;
	partial.usage.cacheWrite = 0;
	// Never report less occupancy than the last compatible same-model in-window assistant measurement.
	partial.usage.totalTokens = Math.max(
		partial.usage.input + partial.usage.output,
		estimateCursorContextTotalTokens(partial, model, context),
		getLastAcceptedContextOccupancy(context, model),
	);
}

export function applyCursorUsage(
	partial: AssistantMessage,
	model: Model<Api>,
	context: Context,
	sessionInputTokens: number,
	sdkUsage?: { runtime: CursorRuntime; turn?: CursorSdkTurnUsage },
): void {
	// Only local raw turn-ended usage has a captured full-prompt/cache-partition contract.
	// Cloud raw usage remains display-only until its field semantics are independently observed.
	const usage = sdkUsage?.runtime === "local" ? sdkUsage.turn : undefined;
	if (usage && isCursorSdkUsageSafeForPiMessage(usage, model)) {
		applyCursorSdkUsage(partial, usage);
		return;
	}
	applyCursorApproximateUsage(partial, model, context, sessionInputTokens);
}
