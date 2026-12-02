// Approval-gate startup through the real factory: the shadow bash replaces
// pi's bash for every model, so it must keep pi's shell settings, and the
// gate must stage even when bridgeTools hides every pi tool. Runs via the
// shared helper (tests/helpers/gate-session.ts): real session_start handlers
// in a scratch HOME, agent dir, and workspace with a stub agy (AGY_BIN).

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { globalBridgeEntry, probeModel, startSession } from "./helpers/gate-session.js";
import type { AnyToolDefinition } from "../src/approval-gate.js";

async function runBash(tool: AnyToolDefinition, command: string): Promise<string> {
	const result = await tool.execute("call-1", { command }, undefined, undefined, undefined as never);
	return result.content.map((c: { type: string; text?: string }) => (c.type === "text" ? c.text : "")).join("");
}

const gateOn = { approvals: { gateMode: "shadow", mode: "allow" } };

test("gate startup: shadow bash keeps pi's shellCommandPrefix", { timeout: 30000 }, async () => {
	const session = await startSession(gateOn, { shellCommandPrefix: "export AGY_GATE_PROBE=prefixed" });
	try {
		const bash = session.tools.get("bash");
		assert.ok(bash, "gate on must register the bash shadow");
		assert.equal((await runBash(bash, 'printf %s "$AGY_GATE_PROBE"')).trim(), "prefixed");
	} finally {
		await session.shutdown();
	}
});

test("gate startup: shadow bash keeps pi's shellPath", { timeout: 30000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-shell-"));
	const shell = path.join(dir, "probe-shell");
	// A shell wrapper that marks every command it runs.
	fs.writeFileSync(shell, '#!/bin/sh\nexport AGY_SHELL_PROBE=wrapped\nexec /bin/sh "$@"\n', { mode: 0o755 });
	const session = await startSession(gateOn, { shellPath: shell });
	try {
		const bash = session.tools.get("bash");
		assert.ok(bash, "gate on must register the bash shadow");
		assert.equal((await runBash(bash, 'printf %s "$AGY_SHELL_PROBE"')).trim(), "wrapped");
	} finally {
		await session.shutdown();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("gate startup: shadow bash accepts a file:// shellPath like pi", { timeout: 30000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-shell-"));
	const shell = path.join(dir, "probe-shell");
	fs.writeFileSync(shell, '#!/bin/sh\nexport AGY_SHELL_PROBE=wrapped\nexec /bin/sh "$@"\n', { mode: 0o755 });
	const session = await startSession(gateOn, { shellPath: pathToFileURL(shell).href });
	try {
		const bash = session.tools.get("bash");
		assert.ok(bash, "gate on must register the bash shadow");
		assert.equal((await runBash(bash, 'printf %s "$AGY_SHELL_PROBE"')).trim(), "wrapped");
	} finally {
		await session.shutdown();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("gate startup: bridgeTools none still stages a forced gate", { timeout: 30000 }, async () => {
	const session = await startSession({ ...gateOn, bridgeTools: "none" }, {});
	try {
		for (const name of ["bash", "write", "edit"]) {
			assert.ok(session.tools.has(name), `bridgeTools none must not drop the ${name} shadow`);
		}
	} finally {
		await session.shutdown();
	}
});

test("gate startup: bridgeTools none with the gate off registers no shadows", { timeout: 30000 }, async () => {
	const session = await startSession(
		{ bridgeTools: "none", approvals: { gateMode: "off" } },
		{},
	);
	try {
		for (const name of ["bash", "write", "edit"]) assert.ok(!session.tools.has(name), `unexpected ${name} shadow`);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: a throwing getSettings still stages the gate", { timeout: 30000 }, async () => {
	// Shell fidelity is cosmetic; the gate must survive a host whose
	// getSettings throws (the twin falls back to default shell options).
	const session = await startSession(gateOn, () => {
		throw new Error("host skew: settings unavailable");
	});
	try {
		for (const name of ["bash", "write", "edit"]) {
			assert.ok(session.tools.has(name), `a throwing getSettings must not drop the ${name} shadow`);
		}
		const bash = session.tools.get("bash");
		assert.ok(bash, "gate on must register the bash shadow");
		assert.equal((await runBash(bash, "printf %s ok")).trim(), "ok");
	} finally {
		await session.shutdown();
	}
});

test("gate startup: the listener is never registered globally", { timeout: 30000 }, async () => {
	// agy acp receives the bridge through per-session mcpServers; no startup
	// path may write a per-pid entry into the user's global mcp_config.json,
	// with or without pi tools exposed.
	for (const config of [gateOn, { ...gateOn, bridgeTools: "none" }]) {
		const session = await startSession(config, {});
		try {
			assert.ok(session.tools.has("bash"), "the gate must still stage");
			assert.equal(
				globalBridgeEntry(session.home).includes(`pi-bridge-${process.pid}`),
				false,
				`bridgeTools ${JSON.stringify((config as { bridgeTools?: string }).bridgeTools ?? "default")} must not write a global pi-bridge entry`,
			);
		} finally {
			await session.shutdown();
		}
	}
});

test("gate startup: a staged gate clears the turn refusal", { timeout: 30000 }, async () => {
	// The success-path counterpart to the provider refusal: after a clean
	// stage, gateUnavailable must be cleared, or every gated session refuses
	// every turn until restart.
	const session = await startSession(gateOn, {});
	try {
		assert.ok(session.providerDef?.streamSimple, "session_start must register the provider");
		const stream = session.providerDef.streamSimple(
			{ ...probeModel },
			normalizeContext({
				systemPrompt: undefined,
				messages: [{ role: "user", content: "gate probe", timestamp: Date.now() }],
			}),
			{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
		);
		const events: unknown[] = [];
		for await (const ev of stream) events.push(ev);
		assert.equal(
			events.some((e) => JSON.stringify(e).includes("approval gate is required but not active")),
			false,
			"a staged gate must not refuse turns",
		);
	} finally {
		await session.shutdown();
	}
});

async function turnError(session: Awaited<ReturnType<typeof startSession>>): Promise<string> {
	assert.ok(session.providerDef?.streamSimple, "session_start must register the provider");
	const stream = session.providerDef.streamSimple(
		{ ...probeModel },
		normalizeContext({
			systemPrompt: undefined,
			messages: [{ role: "user", content: "gate probe", timestamp: Date.now() }],
		}),
		{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
	);
	let text = "";
	for await (const ev of stream) text += JSON.stringify(ev);
	return text;
}

test("gate startup: tool-presentation loaded first owns bash/write/edit, so the gate stays unavailable", { timeout: 30000 }, async () => {
	// Pi keeps the FIRST registration of a tool name. With tool-presentation
	// ahead of us the shadows are discarded; an approval toolUse would run the
	// real builtin locally. Every turn must refuse instead.
	const session = await startSession(gateOn, {}, { foreignTools: ["bash", "write", "edit"] });
	try {
		const text = await turnError(session);
		assert.match(text, /approval gate is required but not active/);
		assert.match(text, /another extension owns the pi bash\/write\/edit tool/);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: one foreign tool is enough to keep the gate unavailable", { timeout: 30000 }, async () => {
	const session = await startSession(gateOn, {}, { foreignTools: ["edit"] });
	try {
		assert.match(await turnError(session), /owns the pi edit tool/);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: our shadows loaded first own the names, so the gate activates", { timeout: 30000 }, async () => {
	const session = await startSession(gateOn, {}, { foreignTools: [] });
	try {
		assert.doesNotMatch(await turnError(session), /approval gate is required but not active/);
	} finally {
		await session.shutdown();
	}
});

test("gate state does not outlive the session: gate on, then /new with the gate and the bridge off (M4)", { timeout: 40000 }, async () => {
	const { gateHooksStaged } = await import("../src/approval-hook.js");
	const session = await startSession({ bridgeTools: "none", approvals: { gateMode: "shadow", mode: "allow" } }, {});
	try {
		assert.equal(gateHooksStaged(), true, "gate on stages the hook");
		await session.restart({ bridgeTools: "none", approvals: { gateMode: "off" } });
		assert.equal(gateHooksStaged(), false, "gate off removes the staged hook, even with the bridge off");
		// Nothing says the gate is required or pending any more.
		const text = await turnError(session);
		assert.doesNotMatch(text, /approval gate is required but not active/);
	} finally {
		await session.shutdown();
	}
});

test("gate unavailability is cleared by session_shutdown (M4)", { timeout: 40000 }, async () => {
	const session = await startSession(gateOn, {}, { foreignTools: ["bash", "write", "edit"] });
	try {
		assert.match(await turnError(session), /approval gate is required but not active/, "refused while the session is live");
		await session.endSession();
		// The provider now refuses earlier ("no live session"), never with the stale gate refusal.
		assert.doesNotMatch(await turnError(session), /approval gate is required but not active/, "stale flag cleared");
	} finally {
		await session.shutdown();
	}
});
