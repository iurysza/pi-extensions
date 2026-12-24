// Quota-exhaustion notice detection (issue #16). agy streams the account's
// quota notice as agent text and ends the turn with end_turn, so the bridge
// must reclassify the settled response into a retryable pi error. The
// errorMessage wording is load-bearing: pi-ai's isRetryableAssistantError
// gates provider failover and treats "quota exceeded"/"billing" wording as
// fail-fast, so the message must carry a retryable marker while staying
// clear of every non-retryable pattern.
// Run: npm test

import assert from "node:assert/strict";
import { test } from "vitest";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { detectQuotaNotice, quotaErrorMessage } from "../src/quota-notice.js";

const ISSUE_NOTICE =
	"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 153h38m14s";

function errorOf(errorMessage: string): AssistantMessage {
	return { stopReason: "error", errorMessage } as AssistantMessage;
}

test("detectQuotaNotice: recognizes notices and parses the reset interval", () => {
	for (const [text, resetsIn] of [
		[ISSUE_NOTICE, "153h38m14s"],
		[`\n ${ISSUE_NOTICE} \n`, "153h38m14s"],
		["⚠ Quota exhausted. Resets in 2h5s", "2h5s"],
		["Daily quota reached for this model. Try again tomorrow.", undefined],
	] as const) {
		const notice = detectQuotaNotice(text);
		assert.ok(notice, text);
		assert.equal(notice.resetsIn, resetsIn, text);
	}
});

test("detectQuotaNotice: real answers and empty responses do not match", () => {
	for (const text of [
		// A long answer that ends in notice wording.
		`${"Your account quota resets daily. ".repeat(30)}⚠ Individual quota reached. Resets in 153h38m14s`,
		"The quota resets every week; here is how to check it.",
		"",
		"   \n",
	]) {
		assert.equal(detectQuotaNotice(text), undefined, text.slice(0, 40));
	}
});

test("quotaErrorMessage: satisfies pi's retryable classifier, with or without a reset interval", () => {
	const timed = quotaErrorMessage(detectQuotaNotice(ISSUE_NOTICE)!);
	assert.equal(isRetryableAssistantError(errorOf(timed)), true);
	assert.match(timed, /153h38m14s/);
	const untimed = quotaErrorMessage(detectQuotaNotice("Daily quota reached.")!);
	assert.equal(isRetryableAssistantError(errorOf(untimed)), true);
	assert.doesNotMatch(untimed, /resets in/);
});
