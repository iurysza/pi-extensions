import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InteractionUpdateSchema, TurnEndedUpdateSchema } from "@cursor/sdk";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { calculateContextTokens, convertToLlm } from "@earendil-works/pi-coding-agent";
import {
	applyCursorApproximateUsage,
	applyCursorUsage,
	estimateCursorAssistantSessionOutputTokens,
	estimateCursorContextTotalTokens,
	isCursorSdkUsageSafeForPiMessage,
	readCursorSdkTurnUsage,
	readCursorSdkTurnUsageFromUpdate,
} from "../src/cursor-usage-accounting.js";
import { makeModel } from "./helpers/pi-harness.js";
import { readCursorSdkUsageModule } from "./helpers/installed-package.js";

function makeAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "cursor-sdk",
		provider: "cursor",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

describe("cursor usage accounting", () => {
	it("counts assistant session output from text, thinking, and tool calls", () => {
		const textOnly = makeAssistantMessage([{ type: "text", text: "Done." }]);
		const withThinking = makeAssistantMessage([
			{ type: "thinking", thinking: "Inspecting the repository." },
			{ type: "text", text: "Done." },
		]);
		const withToolCall = makeAssistantMessage([
			{ type: "text", text: "I will inspect it." },
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
		]);

		expect(estimateCursorAssistantSessionOutputTokens(textOnly)).toBeGreaterThan(0);
		expect(estimateCursorAssistantSessionOutputTokens(withThinking)).toBeGreaterThan(estimateCursorAssistantSessionOutputTokens(textOnly));
		expect(estimateCursorAssistantSessionOutputTokens(withToolCall)).toBeGreaterThan(estimateCursorAssistantSessionOutputTokens(textOnly));
	});

	it("applies real SDK usage when a turn reports usage within the model window", () => {
		const model = makeModel();
		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		};
		const partial = makeAssistantMessage([{ type: "text", text: "Hello back." }]);

		applyCursorUsage(partial, model, context, 7, {
			runtime: "local",
			turn: { inputTokens: 25_432, outputTokens: 612, cacheReadTokens: 24_000, cacheWriteTokens: 123 },
		});

		expect(partial.usage.input).toBe(25_432 - 24_000 - 123);
		expect(partial.usage.output).toBe(612);
		expect(partial.usage.cacheRead).toBe(24_000);
		expect(partial.usage.cacheWrite).toBe(123);
		expect(partial.usage.totalTokens).toBe(25_432 + 612);
		expect(partial.usage.input + partial.usage.cacheRead + partial.usage.cacheWrite + partial.usage.output).toBe(
			partial.usage.totalTokens,
		);
	});

	it("maps SDK cache fields to disjoint pi components and occupancy totalTokens", () => {
		const model = makeModel();
		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		};
		const partial = makeAssistantMessage([{ type: "text", text: "A" }]);
		// Observed raw local turn-ended.usage (issue #196): inputTokens is full prompt; cache fields partition it.
		// Distinct from the historical 1.0.37 additive total; 1.2.0 now also totals input plus output.
		const turn = {
			inputTokens: 46_965,
			outputTokens: 3,
			cacheReadTokens: 42_036,
			cacheWriteTokens: 4_927,
		};

		expect(isCursorSdkUsageSafeForPiMessage(turn, model)).toBe(true);
		applyCursorUsage(partial, model, context, 7, { runtime: "local", turn });
		expect(partial.usage).toMatchObject({
			input: 46_965 - 42_036 - 4_927,
			output: 3,
			cacheRead: 42_036,
			cacheWrite: 4_927,
			totalTokens: 46_968,
		});
		expect(partial.usage.input + partial.usage.cacheRead + partial.usage.cacheWrite + partial.usage.output).toBe(
			partial.usage.totalTokens,
		);
	});

	it("rejects SDK usage whose cache partition exceeds inputTokens", () => {
		const model = makeModel();
		expect(
			isCursorSdkUsageSafeForPiMessage(
				{ inputTokens: 100, outputTokens: 1, cacheReadTokens: 80, cacheWriteTokens: 30 },
				model,
			),
		).toBe(false);
	});

	it("rejects SDK usage whose input+output would exceed the selected model window", () => {
		const model = makeModel();
		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		};
		const partial = makeAssistantMessage([{ type: "text", text: "Hello back." }]);
		const overWindowUsage = {
			inputTokens: model.contextWindow - 10,
			outputTokens: 11,
			cacheReadTokens: 9,
			cacheWriteTokens: 1,
		};

		expect(isCursorSdkUsageSafeForPiMessage(overWindowUsage, model)).toBe(false);
		expect(isCursorSdkUsageSafeForPiMessage({ ...overWindowUsage, inputTokens: -1 }, model)).toBe(false);
		expect(isCursorSdkUsageSafeForPiMessage({ ...overWindowUsage, inputTokens: Number.NaN }, model)).toBe(false);

		applyCursorUsage(partial, model, context, 7, { runtime: "local", turn: overWindowUsage });

		expect(partial.usage.input).toBe(7);
		expect(partial.usage.totalTokens).toBeLessThan(model.contextWindow);
	});

	it("rejects full-run-sized SDK usage before it can poison compaction totals", () => {
		const fixturePath = new URL("./fixtures/cursor-run-usage-compaction-poison.jsonl", import.meta.url);
		const poisonedMessage = readFileSync(fixturePath, "utf8")
			.trim()
			.split(/\r?\n/)
			.map((line) => JSON.parse(line) as { message?: { usage?: { input: number; output: number; cacheRead: number; cacheWrite: number } } })
			.find((entry) => entry.message?.usage)?.message?.usage;
		expect(poisonedMessage).toMatchObject({ input: 1_125_429, cacheRead: 1_015_493 });

		const model = makeModel();
		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		};
		const partial = makeAssistantMessage([{ type: "text", text: "Hello back." }]);
		const poisonedSdkUsage = {
			inputTokens: poisonedMessage!.input,
			outputTokens: poisonedMessage!.output,
			cacheReadTokens: poisonedMessage!.cacheRead,
			cacheWriteTokens: poisonedMessage!.cacheWrite,
		};

		expect(isCursorSdkUsageSafeForPiMessage(poisonedSdkUsage, model)).toBe(false);

		applyCursorUsage(partial, model, context, 7, { runtime: "local", turn: poisonedSdkUsage });

		expect(partial.usage.cacheRead).toBe(0);
		expect(partial.usage.cacheWrite).toBe(0);
		expect(partial.usage.input).toBe(7);
		expect(partial.usage.totalTokens).toBeLessThan(model.contextWindow);
	});

	it("reads the installed Cursor SDK turn-ended usage update contract", () => {
		const update = {
			type: "turn-ended",
			usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 5 },
		};

		expect(TurnEndedUpdateSchema.safeParse(update).success).toBe(true);
		expect(InteractionUpdateSchema.safeParse(update).success).toBe(true);
		expect(readCursorSdkTurnUsageFromUpdate(update)).toEqual({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 });
		// Published 1.2.0 toTokenUsage and sumTokenUsage exclude cache and reasoning from the total.
		const usageModule = readCursorSdkUsageModule();
		expect(usageModule.match(/\{inputTokens:(\w+),outputTokens:(\w+),cacheReadTokens:\w+,cacheWriteTokens:\w+,totalTokens:\1\+\2,/g)).toHaveLength(2);
		expect(calculateContextTokens({
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		})).toBe(10);
		expect(readCursorSdkTurnUsage({ inputTokens: -1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 })).toBeUndefined();
		expect(readCursorSdkTurnUsage({ inputTokens: 1, outputTokens: Number.POSITIVE_INFINITY, cacheReadTokens: 3, cacheWriteTokens: 4 })).toBeUndefined();
		expect(InteractionUpdateSchema.safeParse({
			type: "usage",
			usage: { inputTokens: 5, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 8, totalTokens: 11 },
		}).success).toBe(false);
	});

	it("ignores returned RunResult usage for pi context totals when turn usage is absent", () => {
		const model = makeModel();
		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		};
		const partial = makeAssistantMessage([{ type: "text", text: "Hello back." }]);

		applyCursorUsage(partial, model, context, 7);

		expect(partial.usage.input).toBe(7);
		expect(partial.usage.cacheRead).toBe(0);
		expect(partial.usage.cacheWrite).toBe(0);
		expect(partial.usage.totalTokens).toBe(estimateCursorContextTotalTokens(partial, model, context));
		expect(partial.usage.totalTokens).toBeLessThan(1_125_429);
	});

	it("uses turn-ended usage when present", () => {
		const model = makeModel();
		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		};
		const partial = makeAssistantMessage([{ type: "text", text: "Hello back." }]);

		applyCursorUsage(partial, model, context, 7, {
			runtime: "local",
			turn: { inputTokens: 25, outputTokens: 6, cacheReadTokens: 24, cacheWriteTokens: 1 },
		});

		expect(partial.usage).toMatchObject({ input: 0, output: 6, cacheRead: 24, cacheWrite: 1, totalTokens: 31 });
		expect(partial.usage.input + partial.usage.cacheRead + partial.usage.cacheWrite + partial.usage.output).toBe(31);
	});

	it("keeps the prompt/output estimate fallback when SDK usage is absent", () => {
		const model = makeModel();
		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		};
		const partial = makeAssistantMessage([
			{ type: "thinking", thinking: "Need a concise answer." },
			{ type: "text", text: "Hello back." },
		]);
		const sessionInputTokens = 7;

		applyCursorApproximateUsage(partial, model, context, sessionInputTokens);

		expect(partial.usage.output).toBe(estimateCursorAssistantSessionOutputTokens(partial));
		expect(partial.usage.cacheRead).toBe(0);
		expect(partial.usage.cacheWrite).toBe(0);
		expect(partial.usage.input).toBe(sessionInputTokens);
		expect(partial.usage.totalTokens).toBe(estimateCursorContextTotalTokens(partial, model, context));
		expect(partial.usage.totalTokens).toBeGreaterThan(partial.usage.input + partial.usage.output);
	});

	it("floors approximate totalTokens at the last accepted assistant occupancy", () => {
		const model = makeModel();
		const prior = makeAssistantMessage([{ type: "text", text: "Prior." }]);
		prior.usage = {
			input: 10_000,
			output: 50,
			cacheRead: 40_000,
			cacheWrite: 100,
			totalTokens: 50_150,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [
				{ role: "user", content: "Hello", timestamp: 1 },
				prior,
				{ role: "user", content: "Again", timestamp: 3 },
			],
		};
		const partial = makeAssistantMessage([{ type: "text", text: "Hi." }]);
		applyCursorUsage(partial, model, context, 7);
		expect(partial.usage.cacheRead).toBe(0);
		expect(partial.usage.totalTokens).toBeGreaterThanOrEqual(50_150);
	});

	describe("after compaction", () => {
		// Shapes mirror what Pi sends a provider: convertToLlm turns compactionSummary into a user
		// message stamped with the compaction time, placed before older kept messages.
		type ContextMessage = Context["messages"][number];
		const user = (timestamp: number, content = "Next."): ContextMessage => ({ role: "user", content, timestamp });
		const summary = (timestamp: number): ContextMessage => ({
			role: "user",
			content: [{ type: "text", text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nWork so far.\n</summary>" }],
			timestamp,
		});
		const reply = (timestamp: number, totalTokens: number, text = "Reply."): AssistantMessage => {
			const message = makeAssistantMessage([{ type: "text", text }]);
			return { ...message, timestamp, usage: { ...message.usage, totalTokens } };
		};
		const usageFor = (messages: ContextMessage[], timestamp = 10_000): AssistantMessage => {
			const partial = { ...makeAssistantMessage([{ type: "text", text: "Hi." }]), timestamp };
			applyCursorUsage(partial, makeModel(), { systemPrompt: "Be helpful.", messages }, 7);
			return partial;
		};

		it("does not floor on a reply kept from before the compaction", () => {
			const messages = [summary(500), user(100), reply(110, 90_000), user(120)];
			expect(usageFor(messages).usage.totalTokens).toBeLessThan(1_000);
		});

		it("floors again from the first fresh reply after compaction", () => {
			const kept = [summary(500), user(100), reply(110, 90_000)];
			const first = usageFor([...kept, user(600)], 610);
			expect(first.usage.totalTokens).toBeLessThan(1_000);
			// A fresh measurement after the summary is trusted as a floor.
			const measured = reply(610, 30_000);
			expect(usageFor([...kept, user(600), measured, user(700)]).usage.totalTokens).toBe(30_000);
			// Estimates copied forward stay at the fresh size instead of the pre-compaction size.
			const estimated = { ...first, stopReason: "stop" as const };
			const next = usageFor([...kept, user(600), estimated, user(700)]).usage.totalTokens;
			expect(next).toBeGreaterThanOrEqual(first.usage.totalTokens);
			expect(next).toBeLessThan(1_000);
		});

		it("ignores replies kept across a repeated compaction", () => {
			// Compaction 1 at 500, compaction 2 at 900. The 610 reply was fresh after 1 but predates 2.
			const messages = [summary(900), user(600), reply(610, 60_000), user(700), reply(710, 70_000), user(950)];
			expect(usageFor(messages).usage.totalTokens).toBeLessThan(1_000);
			expect(usageFor([...messages, reply(960, 20_000), user(970)]).usage.totalTokens).toBe(20_000);
		});

		it("matches the summary text Pi's convertToLlm produces", () => {
			const [converted] = convertToLlm([{ role: "compactionSummary", summary: "Work.", tokensBefore: 90_000, timestamp: 500 }]);
			expect(converted).toMatchObject({ role: "user", timestamp: 500 });
			expect(usageFor([converted as ContextMessage, user(100), reply(110, 90_000), user(120)]).usage.totalTokens).toBeLessThan(1_000);
		});

		it("detects an unconverted compactionSummary role", () => {
			const raw = { role: "compactionSummary", summary: "Work.", tokensBefore: 90_000, timestamp: 500 } as unknown as ContextMessage;
			expect(usageFor([raw, user(100), reply(110, 90_000), user(120)]).usage.totalTokens).toBeLessThan(1_000);
		});

		it("keeps the floor when an unrelated newer message is injected ahead of replies", () => {
			const checkpoint = { role: "system", content: "Be helpful.", timestamp: 500 } as ContextMessage;
			const custom = { role: "custom", customType: "ext", content: "Note.", display: false, timestamp: 500 } as unknown as ContextMessage;
			for (const injected of [checkpoint, custom, user(500, "Extension note.")]) {
				expect(usageFor([injected, user(100), reply(110, 90_000), user(120)]).usage.totalTokens).toBe(90_000);
			}
		});

		it("keeps the floor unless both timestamps are finite and the summary is strictly newer", () => {
			const at = (timestamp: unknown) => ({ ...reply(0, 90_000), timestamp }) as unknown as AssistantMessage;
			const undatedSummary = { ...summary(0), timestamp: undefined } as unknown as ContextMessage;
			const cases: Array<[string, ContextMessage[]]> = [
				["absent reply time", [summary(500), user(100), at(undefined), user(120)]],
				["NaN reply time", [summary(500), user(100), at(Number.NaN), user(120)]],
				["absent summary time", [undatedSummary, user(100), reply(110, 90_000), user(120)]],
				["NaN summary time", [summary(Number.NaN), user(100), reply(110, 90_000), user(120)]],
				["equal times", [summary(110), user(100), reply(110, 90_000), user(120)]],
			];
			for (const [name, messages] of cases) {
				expect(usageFor(messages).usage.totalTokens, name).toBe(90_000);
			}
		});

		it("still reports a genuinely large kept context", () => {
			const big = "x".repeat(4 * 100_000);
			const messages = [summary(500), user(100, big), reply(110, 120_000), user(120)];
			expect(usageFor(messages).usage.totalTokens).toBeGreaterThan(100_000);
		});

		it("keeps the floor when no newer message precedes the reply", () => {
			// Leading timestamp-0 injections (system checkpoint, optmem wake view) are not compactions.
			const wake: ContextMessage = { role: "user", content: "Memory view.", timestamp: 0 };
			const messages = [wake, user(100), reply(110, 90_000), user(120), reply(130, 95_000, "Tool."), user(140)];
			expect(usageFor(messages).usage.totalTokens).toBe(95_000);
		});
	});

	it("rejects over-window prior assistant occupancy from the compaction poison fixture", () => {
		const fixturePath = new URL("./fixtures/cursor-run-usage-compaction-poison.jsonl", import.meta.url);
		const poisonedAssistant = readFileSync(fixturePath, "utf8")
			.trim()
			.split(/\r?\n/)
			.map((line) => JSON.parse(line) as { message?: AssistantMessage })
			.find((entry) => entry.message?.role === "assistant")?.message;
		expect(poisonedAssistant?.usage.totalTokens).toBe(1_132_478);

		// Same api/provider/model as the fixture so rejection is only over-window poison.
		const model = makeModel("cursor/composer-2-5");
		expect(poisonedAssistant).toMatchObject({
			api: model.api,
			provider: model.provider,
			model: model.id,
		});
		expect(poisonedAssistant!.usage.totalTokens).toBeGreaterThan(model.contextWindow);

		const context: Context = {
			systemPrompt: "Be helpful.",
			messages: [
				{ role: "user", content: "Hello", timestamp: 1 },
				poisonedAssistant!,
				{ role: "user", content: "Again", timestamp: 3 },
			],
		};
		const partial = makeAssistantMessage([{ type: "text", text: "Hi." }]);
		partial.model = model.id;

		applyCursorUsage(partial, model, context, 7);

		expect(partial.usage.cacheRead).toBe(0);
		expect(partial.usage.totalTokens).toBeLessThan(model.contextWindow);
		expect(partial.usage.totalTokens).not.toBe(1_132_478);
	});
});
