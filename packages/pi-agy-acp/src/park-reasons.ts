// Why a parked pi tool round-trip can fail. Three reasons are routine (the turn
// ended, the session shut down, the user aborted): debug tier, never a toast.

export const FAIL_REASON_TURN_END = "antigravity turn ended with an unresolved pi tool call";
export const FAIL_REASON_SHUTDOWN = "antigravity session shut down";
/** The turn really was aborted (Esc, signal abort) while agy waited on the tool. */
export const FAIL_REASON_ABORTED = "pi tool call aborted with its turn";
/** agy closed the request while the turn was NOT aborted: a real drop, so it warns. */
export const FAIL_REASON_DISCONNECTED = "agy disconnected before the tool result arrived";

export function isRoutineParkReason(text: string): boolean {
	return text.includes(FAIL_REASON_TURN_END) || text.includes(FAIL_REASON_SHUTDOWN) || text.includes(FAIL_REASON_ABORTED);
}
