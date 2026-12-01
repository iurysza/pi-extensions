// agy state dirs ("brain" trees).
//
// agy keeps per-conversation state in the native CLI tree:
//   ~/.gemini/antigravity-cli/brain/<conversationId>/
// with .system_generated/tasks/ and .system_generated/steps/ underneath;
// the tasks and artifacts scans read from there. Conversation ids are the
// raw ids agy reports, no hashing; the ids our session store persists match
// these dir names.

import os from "node:os";
import path from "node:path";

/** Brain root. `home` injectable for tests. */
export function agyBrainRoot(home: string = os.homedir()): string {
	return path.join(home, ".gemini", "antigravity-cli", "brain");
}

/** Per-conversation state dir. `conversationId` is the raw id agy reports
 *  (and what the session store persists). */
export function agyConversationDir(
	conversationId: string,
	home: string = os.homedir(),
): string {
	return path.join(agyBrainRoot(home), conversationId);
}
