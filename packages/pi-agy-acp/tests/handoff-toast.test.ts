import assert from "node:assert/strict";
import { test } from "vitest";
import { sessionKey } from "../src/provider.js";
import { handoffToast } from "../src/handoff-toast.js";

// The toast fires when the user lands on an antigravity bridge model with no
// bound agy conversation and the digest enabled: the next turn opens a fresh
// conversation and the digest re-delivers pi-side context into it. Every
// other shape stays silent.

const announces = { api: "agy-bridge", digestEnabled: true, bound: false, hasContext: true, source: "set" } as const;

test("handoff toast: an unbound bridge model with digest on announces the handoff", () => {
	assert.match(handoffToast(announces) ?? "", /handoff context/);
	assert.match(handoffToast({ ...announces, source: "cycle" }) ?? "", /handoff context/);
});

test("handoff toast: every other shape stays silent", () => {
	for (const [why, change] of [
		["non-bridge model", { api: "anthropic-messages" }],
		["no model api", { api: undefined }],
		["digest off would make the message a lie", { digestEnabled: false }],
		["a bound conversation continues as-is", { bound: true }],
		["an empty session has nothing to hand off", { hasContext: false }],
		["session restore is not a switch", { source: "restore" }],
	] as const) {
		assert.equal(handoffToast({ ...announces, ...change }), null, why);
	}
});

// The handler reproduces the provider's binding key from ctx data; these pin
// the exported derivation it depends on.
test("sessionKey export: sid-scoped, @acp-suffixed, cwd fallback", () => {
	assert.equal(sessionKey({ sessionId: "s1" }, "/tmp/x"), "sid:s1@acp");
	assert.equal(sessionKey(undefined, "/tmp/x"), "cwd:/tmp/x@acp");
});
