// registerExitCleanup keeps ONE exit listener and one handler per signal, so
// every registered cleanup runs on every path (F6: the connection cleanup
// never ran on SIGINT when the bridge had registered first).

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vitest";
import { registerExitCleanup } from "../src/mcp-server.js";

const SIG = "SIGUSR2" as const;
// The real host-listener check: the bug only shows when a second registration
// mistakes the first one's handler for a host listener.
const opts = { signals: [SIG] };
const disposers: Array<() => void> = [];
// The worker may carry a listener of its own for this signal; start clean so
// the default host-listener check sees "no host".
beforeEach(() => void process.removeAllListeners(SIG));
afterEach(() => {
	for (const d of disposers.splice(0)) d();
	process.removeAllListeners(SIG);
});

test("a second registration joins the first: both cleanups run on a signal", async () => {
	const ran: string[] = [];
	disposers.push(registerExitCleanup(() => ran.push("bridge"), opts));
	disposers.push(registerExitCleanup(() => ran.push("connection"), opts));
	// A host listener appearing later keeps the handler from re-raising and
	// killing the test worker; it also proves the "ours" handler ran first.
	process.on(SIG, () => {});
	process.kill(process.pid, SIG);
	await new Promise((r) => setTimeout(r, 50));
	assert.deepEqual(ran.sort(), ["bridge", "connection"]);
});

test("one exit listener and one signal handler no matter how many registrations", () => {
	const base = { exit: process.listenerCount("exit"), sig: process.listenerCount(SIG) };
	const a = registerExitCleanup(() => {}, opts);
	const b = registerExitCleanup(() => {}, opts);
	const c = registerExitCleanup(() => {}, opts);
	assert.equal(process.listenerCount("exit"), base.exit + 1);
	assert.equal(process.listenerCount(SIG), base.sig + 1);
	a();
	b();
	assert.equal(process.listenerCount("exit"), base.exit + 1, "still needed by the last registration");
	c();
	assert.equal(process.listenerCount("exit"), base.exit, "removed with the last registration");
	assert.equal(process.listenerCount(SIG), base.sig);
});

test("a disposed cleanup no longer runs and one throwing cleanup does not skip the others", async () => {
	const ran: string[] = [];
	const gone = registerExitCleanup(() => ran.push("gone"), opts);
	disposers.push(registerExitCleanup(() => {
		throw new Error("boom");
	}, opts));
	disposers.push(registerExitCleanup(() => ran.push("kept"), opts));
	gone();
	process.on(SIG, () => {});
	process.kill(process.pid, SIG);
	await new Promise((r) => setTimeout(r, 50));
	assert.deepEqual(ran, ["kept"]);
});

test("a host listener that exists at registration time keeps the signal host-owned", () => {
	const base = process.listenerCount(SIG);
	const host = () => {};
	process.on(SIG, host);
	disposers.push(registerExitCleanup(() => {}, { signals: [SIG] }));
	assert.equal(process.listenerCount(SIG), base + 1, "only the host's listener");
	process.removeListener(SIG, host);
});
