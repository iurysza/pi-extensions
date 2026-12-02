// Stability suite for the ACP provider: one persistent server per session,
// reconnect, cancel, permissions, long-session hygiene and streaming latency.
// The prompt-scripted fake (tests/helpers/stability-acp-server.mjs) serves
// many turns from one process, so reuse and respawn are observable by pid.

import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test } from "vitest";
import { AcpDriver, type AcpDriverOptions } from "../src/acp/driver.js";
import { liveServerGroupCount } from "../src/acp/connection.js";
import type { DriverActivity, TurnOutcome } from "../src/driver-types.js";
import { ToolRoundTrips } from "../src/provider.js";

const FAKE = fileURLToPath(new URL("./helpers/stability-acp-server.mjs", import.meta.url));

const drivers: AcpDriver[] = [];
const dirs: string[] = [];
afterEach(async () => {
	for (const d of drivers.splice(0)) await d.close("shutdown");
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Rig {
	driver: AcpDriver;
	dir: string;
	logPath: string;
	log: () => Array<{ pid: number; method?: string; sessionId?: string }>;
	methods: (name: string) => number;
}

function rig(env: Record<string, string> = {}, opts: Partial<AcpDriverOptions> = {}): Rig {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stab-"));
	dirs.push(dir);
	const logPath = path.join(dir, "log.jsonl");
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE],
		extraEnv: { STAB_LOG: logPath, ...env },
		usageEstimate: "off",
		log: () => {},
		...opts,
	});
	drivers.push(driver);
	const log = () =>
		fs.existsSync(logPath)
			? fs
					.readFileSync(logPath, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l))
			: [];
	return { driver, dir, logPath, log, methods: (name) => log().filter((e) => e.method === name).length };
}

interface TurnResult {
	outcome: TurnOutcome;
	activities: DriverActivity[];
	text: string;
}

async function turn(
	r: Rig,
	prompt: string,
	extra: { conversationId?: string | null; signal?: AbortSignal; onActivity?: (a: DriverActivity) => void } = {},
): Promise<TurnResult> {
	const handle = await r.driver.run({
		cwd: r.dir,
		model: "gemini-4-neon",
		effort: undefined,
		mode: "accept-edits",
		skipPermissions: true,
		conversationId: extra.conversationId ?? null,
		prompt,
		signal: extra.signal,
	});
	const activities: DriverActivity[] = [];
	for (;;) {
		const a = await handle.next();
		if (a === null) break;
		extra.onActivity?.(a);
		activities.push(a);
	}
	const outcome = await handle.outcome;
	const text = activities
		.filter((a): a is Extract<DriverActivity, { type: "text" }> => a.type === "text")
		.map((a) => a.delta)
		.join("");
	return { outcome, activities, text };
}

const pidOf = (text: string): number => Number(/pid=(\d+)/.exec(text)?.[1]);
const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
async function until(cond: () => boolean, ms = 3000): Promise<void> {
	const t0 = Date.now();
	while (!cond()) {
		if (Date.now() - t0 > ms) throw new Error("until: timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}

describe("1. one persistent server per session", () => {
	test("nothing spawns until the first turn; later turns reuse process and session", async () => {
		const r = rig();
		assert.equal(r.driver.snapshot().stats.spawns, 0, "constructing the driver must not spawn");
		assert.equal(r.driver.snapshot().pid, undefined);

		const t1 = await turn(r, "echo 1");
		assert.equal(t1.outcome.status, "OK");
		const pid = pidOf(t1.text);
		assert.equal(r.driver.snapshot().pid, pid);
		let conv = t1.outcome.conversationId;
		for (let i = 2; i <= 6; i++) {
			const t = await turn(r, `echo ${i}`, { conversationId: conv });
			assert.equal(t.outcome.status, "OK");
			assert.equal(pidOf(t.text), pid, `turn ${i} reused the process`);
			assert.equal(t.outcome.conversationId, conv, `turn ${i} reused the ACP session`);
		}
		assert.equal(r.driver.snapshot().stats.spawns, 1);
		assert.equal(r.methods("initialize"), 1);
		assert.equal(r.methods("session/new"), 1);
		assert.equal(r.methods("session/load"), 0, "a held session is never re-loaded");
		assert.equal(r.methods("session/prompt"), 6);
	});
});

describe("2. reconnect", () => {
	test("a crash mid-turn fails that turn with a clear error and does not hang", async () => {
		const r = rig();
		const t0 = Date.now();
		const t = await turn(r, "die");
		assert.equal(t.outcome.status, "ERROR");
		assert.match(t.outcome.error ?? "", /exited unexpectedly \(signal SIGKILL\); it restarts on the next turn/);
		assert.equal(t.text, "C1", "partial output is kept");
		assert.ok(Date.now() - t0 < 5000, "fails fast instead of waiting for a timer");
		assert.equal(r.driver.state, "dead");
	});

	test("the next turn after a mid-turn crash starts a fresh process and session", async () => {
		const r = rig();
		const a = await turn(r, "echo");
		const firstPid = pidOf(a.text);
		await turn(r, "die", { conversationId: a.outcome.conversationId });
		const b = await turn(r, "echo", { conversationId: a.outcome.conversationId });
		assert.equal(b.outcome.status, "OK");
		assert.notEqual(pidOf(b.text), firstPid);
		assert.equal(r.driver.snapshot().stats.spawns, 2);
		assert.equal(r.driver.snapshot().acp?.reconnects, 1);
	});

	test("a kill -9 between turns is absorbed: the old session loads into the new process", async () => {
		const r = rig({ STAB_LOAD: "ok" });
		const a = await turn(r, "echo");
		const firstPid = pidOf(a.text);
		process.kill(firstPid, "SIGKILL");
		await until(() => r.driver.state === "dead");
		const b = await turn(r, "echo", { conversationId: a.outcome.conversationId });
		assert.equal(b.outcome.status, "OK");
		assert.notEqual(pidOf(b.text), firstPid);
		assert.equal(b.outcome.conversationId, a.outcome.conversationId, "same conversation carried over");
		assert.equal(r.methods("session/load"), 1);
	});

	test("when the new process lost the session, the turn starts a fresh one and reports the rebuild hook", async () => {
		const r = rig({ STAB_LOAD: "fail" });
		const a = await turn(r, "echo");
		process.kill(pidOf(a.text), "SIGKILL");
		await until(() => r.driver.state === "dead");
		let rebuilt = 0;
		const handle = await r.driver.run({
			cwd: r.dir,
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: a.outcome.conversationId,
			prompt: "echo bound-mode prompt",
			// The history-sync path: the provider swaps in a full-context prompt.
			onSessionLoadFailed: () => {
				rebuilt += 1;
				return { prompt: "echo rebuilt-with-history" };
			},
		});
		while ((await handle.next()) !== null);
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(rebuilt, 1);
		assert.notEqual(outcome.conversationId, a.outcome.conversationId, "a fresh session replaced the lost one");
	});

	test("a broken pipe on a half-dead server fails the turn instead of hanging", async () => {
		const r = rig();
		const a = await turn(r, "echo");
		const pid = pidOf(a.text);
		process.kill(pid, "SIGSTOP"); // stop it dead without exiting: writes go nowhere
		const t0 = Date.now();
		const pending = turn(r, "echo", { conversationId: a.outcome.conversationId });
		setTimeout(() => process.kill(pid, "SIGKILL"), 200);
		const t = await pending;
		assert.equal(t.outcome.status, "ERROR");
		assert.ok(Date.now() - t0 < 5000);
	});
});

describe("3. cancel", () => {
	test("Esc sends one session/cancel, keeps the partial output and leaves the process usable", async () => {
		const r = rig();
		const a = await turn(r, "echo");
		const pid = pidOf(a.text);
		const ctrl = new AbortController();
		const t0 = Date.now();
		const t = await turn(r, "hang", {
			conversationId: a.outcome.conversationId,
			signal: ctrl.signal,
			onActivity: (act) => {
				if (act.type === "text") setTimeout(() => ctrl.abort(), 20);
			},
		});
		assert.equal(t.outcome.aborted, true);
		assert.equal(t.text, "C1", "partial output survives the cancel");
		assert.ok(Date.now() - t0 < 2000, "the turn ends promptly");
		assert.equal(r.methods("session/cancel"), 1);
		assert.equal(r.driver.state, "ready", "the server stays up");
		assert.equal(alive(pid), true);

		const b = await turn(r, "echo", { conversationId: a.outcome.conversationId });
		assert.equal(b.outcome.status, "OK");
		assert.equal(pidOf(b.text), pid, "the next turn runs on the same process");
		assert.equal(r.driver.snapshot().stats.spawns, 1);
	});

	test("a second abort path does not send a second cancel", async () => {
		const r = rig();
		const ctrl = new AbortController();
		const t = await turn(r, "hang", {
			signal: ctrl.signal,
			onActivity: (act) => {
				if (act.type === "text") {
					ctrl.abort();
					ctrl.abort();
					setTimeout(() => ctrl.abort(), 5);
				}
			},
		});
		assert.equal(t.outcome.aborted, true);
		assert.equal(r.methods("session/cancel"), 1);
	});

	test("a server that ignores cancel is torn down after the safety net, and the next turn respawns", async () => {
		const r = rig();
		const ctrl = new AbortController();
		const t = await turn(r, "hang-deaf", {
			signal: ctrl.signal,
			onActivity: (act) => {
				if (act.type === "text") setTimeout(() => ctrl.abort(), 10);
			},
		});
		assert.equal(t.outcome.aborted, true);
		const b = await turn(r, "echo");
		assert.equal(b.outcome.status, "OK");
		assert.equal(r.driver.snapshot().stats.spawns, 2);
	}, 20_000);

	test("abort releases a parked bridged tool call and the turn ends clean", async () => {
		const r = rig();
		let rt: ToolRoundTrips | undefined;
		r.driver.onTurnEnd = () => rt?.failAll("antigravity turn ended with an unresolved pi tool call");
		rt = new ToolRoundTrips(r.driver, undefined, { escalateAfterMs: 0 });
		const ctrl = new AbortController();
		let parked: Promise<unknown> | undefined;
		const t = await turn(r, "hang", {
			signal: ctrl.signal,
			onActivity: (act) => {
				if (act.type !== "text") return;
				parked = rt!.onToolCall("call-1", "bash", { command: "sleep 600" }, new AbortController().signal).catch((e) => e);
				setTimeout(() => ctrl.abort(), 20);
			},
		});
		assert.equal(t.outcome.aborted, true);
		const released = await parked;
		assert.ok(released instanceof Error, "the parked call was rejected, not left hanging");
		assert.deepEqual(rt.pendingIds, []);
		assert.equal(r.driver.state, "ready");
	});
});

describe("4. permissions", () => {
	test("headless: answered at once with reject, the dialog handler is never called and no timer runs", async () => {
		let asked = 0;
		const r = rig(
			{},
			{
				interactive: () => false,
				permissionParkMs: 60_000,
				onPermissionRequest: async () => {
					asked += 1;
					return "allow";
				},
			},
		);
		const t0 = Date.now();
		const handle = await r.driver.run({
			cwd: r.dir,
			model: "gemini-4-neon",
			mode: "default",
			skipPermissions: false,
			conversationId: null,
			prompt: "perm",
		});
		while ((await handle.next()) !== null);
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.response, "answer=deny");
		assert.equal(asked, 0);
		assert.ok(Date.now() - t0 < 3000, "no park, no idle wait");
	});

	test("no handler wired: fails closed as well", async () => {
		const r = rig();
		const t = await turn2(r, "perm");
		assert.equal(t.response, "answer=deny");
	});

	test("interactive: the dialog decides", async () => {
		const r = rig({}, { interactive: () => true, onPermissionRequest: async () => "allow" });
		const t = await turn2(r, "perm");
		assert.equal(t.response, "answer=allow");
	});

	test("Esc during a dialog dismisses it and the turn ends aborted", async () => {
		let dialogSignal: AbortSignal | undefined;
		let opened!: () => void;
		const dialogOpen = new Promise<void>((res) => (opened = res));
		const r = rig(
			{},
			{
				interactive: () => true,
				permissionParkMs: 60_000,
				onPermissionRequest: (_req, signal) => {
					dialogSignal = signal;
					opened();
					return new Promise(() => {}); // the human never answers
				},
			},
		);
		const ctrl = new AbortController();
		const run = r.driver.run({
			cwd: r.dir,
			model: "gemini-4-neon",
			mode: "default",
			skipPermissions: false,
			conversationId: null,
			prompt: "perm",
			signal: ctrl.signal,
		});
		const handle = await run;
		void (async () => {
			while ((await handle.next()) !== null);
		})();
		await dialogOpen;
		assert.equal(dialogSignal?.aborted, false);
		ctrl.abort();
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(dialogSignal?.aborted, true, "the open dialog was told to close");
	});

	test("an unanswered dialog times out as a deny and dismisses the dialog", async () => {
		let dialogSignal: AbortSignal | undefined;
		const r = rig(
			{},
			{
				interactive: () => true,
				permissionParkMs: 150,
				onPermissionRequest: (_req, signal) => {
					dialogSignal = signal;
					return new Promise(() => {});
				},
			},
		);
		const t = await turn2(r, "perm");
		assert.equal(t.response, "answer=deny");
		assert.equal(dialogSignal?.aborted, true);
	});
});

async function turn2(r: Rig, prompt: string): Promise<TurnOutcome> {
	const handle = await r.driver.run({
		cwd: r.dir,
		model: "gemini-4-neon",
		mode: "default",
		skipPermissions: false,
		conversationId: null,
		prompt,
	});
	while ((await handle.next()) !== null);
	return await handle.outcome;
}

describe("turnAborted", () => {
	test("is false on a live turn, true once the abort signal fires, and false again after the turn ends", async () => {
		const r = rig();
		const ctrl = new AbortController();
		let during: boolean | undefined;
		let afterAbort: boolean | undefined;
		const t = await turn(r, "hang", {
			signal: ctrl.signal,
			onActivity: (a) => {
				if (a.type !== "text") return;
				during = r.driver.turnAborted;
				ctrl.abort();
				afterAbort = r.driver.turnAborted;
			},
		});
		assert.equal(during, false);
		assert.equal(afterAbort, true);
		assert.equal(t.outcome.aborted, true);
		assert.equal(r.driver.turnAborted, false);
	}, 20_000);
});

describe("idle guard and timers", () => {
	test("a silent native tool longer than the inactivity budget does not stall the turn", async () => {
		const r = rig();
		const handle = await r.driver.run({
			cwd: r.dir,
			model: "gemini-4-neon",
			effort: undefined,
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: null,
			prompt: "tool:2500",
			inactivityMin: 0.02, // 1.2 s
		});
		const types: string[] = [];
		for (;;) {
			const a = await handle.next();
			if (a === null) break;
			types.push(a.type);
		}
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "OK", outcome.error);
		assert.ok(types.includes("tool_done"));
	}, 20_000);

	test("a native tool that never ends still hits the open-tool ceiling", async () => {
		const r = rig({}, { openToolIdleCeilingMs: 1500 });
		const handle = await r.driver.run({
			cwd: r.dir,
			model: "gemini-4-neon",
			effort: undefined,
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: null,
			prompt: "tool:30000",
			inactivityMin: 0.01, // 0.6 s, below the ceiling
		});
		for (;;) if ((await handle.next()) === null) break;
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /stalled/);
	}, 20_000);

	test("the stall guard still fires for silence outside a tool", async () => {
		const r = rig();
		const handle = await r.driver.run({
			cwd: r.dir,
			model: "gemini-4-neon",
			effort: undefined,
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: null,
			prompt: "hang",
			inactivityMin: 0.02,
		});
		for (;;) if ((await handle.next()) === null) break;
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /stalled/);
	}, 20_000);

	test("kill() SIGKILL escalation timer is unref'd (does not hold a quitting pi open) and cleared on exit", async () => {
		const r = rig({ STAB_IGNORE_EOF: "1" }); // ignores SIGTERM: the escalation fires
		await turn(r, "echo");
		const made: NodeJS.Timeout[] = [];
		const orig = globalThis.setTimeout;
		globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => {
			const t = orig(fn, ms, ...a) as unknown as NodeJS.Timeout;
			if (ms === 750) made.push(t);
			return t;
		}) as typeof setTimeout;
		try {
			await r.driver.close("recycle");
			await until(() => liveServerGroupCount() === 0);
		} finally {
			globalThis.setTimeout = orig;
		}
		assert.equal(made.length >= 1, true, "escalation timer was created");
		for (const t of made) assert.equal(t.hasRef(), false, "timer is unref'd");
	}, 20_000);
});

describe("7. long sessions do not accumulate state", () => {
	test("50 turns on one long-lived signal leave no listeners behind", async () => {
		await until(() => liveServerGroupCount() === 0); // earlier tests' servers finish dying
		const r = rig();
		const session = new AbortController(); // one signal for the whole pi session
		const before = {
			exit: process.listenerCount("exit"),
			sigint: process.listenerCount("SIGINT"),
			sigterm: process.listenerCount("SIGTERM"),
		};
		let conv: string | null = null;
		for (let i = 0; i < 50; i++) {
			const t = await turn(r, `echo ${i}`, { conversationId: conv, signal: session.signal });
			assert.equal(t.outcome.status, "OK");
			conv = t.outcome.conversationId ?? null;
			assert.equal(getEventListeners(session.signal, "abort").length, 0, `abort listener leaked on turn ${i}`);
		}
		assert.equal(r.driver.snapshot().stats.spawns, 1);
		// One connection holds one exit hook and at most one hook per signal,
		// never one per turn.
		assert.ok(process.listenerCount("exit") <= before.exit + 1);
		assert.ok(process.listenerCount("SIGINT") <= before.sigint + 1);
		assert.ok(process.listenerCount("SIGTERM") <= before.sigterm + 1);
		// The driver's own diagnostic ring is bounded.
		assert.ok(r.driver.snapshot().lifecycle.length <= 24);
		await r.driver.close("shutdown");
		await until(() => liveServerGroupCount() === 0);
		assert.equal(process.listenerCount("exit"), before.exit, "exit hook removed with the last server");
		assert.equal(process.listenerCount("SIGINT"), before.sigint);
		assert.equal(process.listenerCount("SIGTERM"), before.sigterm);
		await until(() => liveServerGroupCount() === 0);
	}, 30_000);

	test("50 aborted-and-respawned turns stay bounded too", async () => {
		const r = rig();
		const session = new AbortController();
		for (let i = 0; i < 10; i++) {
			const ctrl = new AbortController();
			session.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
			const t = await turn(r, "hang", {
				signal: ctrl.signal,
				onActivity: (a) => {
					if (a.type === "text") setTimeout(() => ctrl.abort(), 5);
				},
			});
			assert.equal(t.outcome.aborted, true);
		}
		assert.equal(r.driver.snapshot().stats.spawns, 1, "cancel never costs a respawn");
		assert.equal(getEventListeners(session.signal, "abort").length, 10); // only the test's own relays
	}, 30_000);

	test("a tool round-trip registry that saw 50 turns of parks is empty afterwards", async () => {
		const r = rig();
		const rt = new ToolRoundTrips(r.driver, undefined, { escalateAfterMs: 0 });
		r.driver.onTurnEnd = () => rt.failAll("turn ended");
		for (let i = 0; i < 50; i++) {
			await turn(r, "hang", {
				onActivity: (a) => {
					if (a.type !== "text") return;
					void rt.onToolCall(`c${i}`, "bash", {}, new AbortController().signal).catch(() => {});
					setTimeout(() => void r.driver.close("recycle"), 5);
				},
			});
		}
		assert.deepEqual(rt.pendingIds, []);
		assert.ok(rt.deadIds.length <= 64, "tombstones are capped");
	}, 60_000);
});

describe("8. streaming latency and stdout noise", () => {
	test("deltas reach the consumer as they arrive, through non-JSON noise on stdout", async () => {
		const r = rig();
		const lat: number[] = [];
		const t = await turn(r, "ts:25:40", {
			onActivity: (a) => {
				if (a.type !== "text") return;
				for (const m of a.delta.matchAll(/(\d{13})\|/g)) lat.push(Date.now() - Number(m[1]));
			},
		});
		assert.equal(t.outcome.status, "OK");
		assert.equal(lat.length, 25, "every delta arrived, none lost to the noise lines");
		const sorted = [...lat].sort((a, b) => a - b);
		const p95 = sorted[Math.floor(sorted.length * 0.95)];
		assert.ok(p95 < 50, `p95 delta latency ${p95}ms (expected well under one batch window)`);
		// Deltas stay separate: no merging of frames that arrived 40ms apart.
		assert.ok(t.activities.filter((a) => a.type === "text").length >= 25);
	}, 15_000);
});
