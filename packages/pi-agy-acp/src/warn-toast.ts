// Which warn-tier log events become a user-facing toast. An allow list: the
// default file log keeps only errors, so a warn that never reaches the UI is
// lost, but raw internals (turn-end, mode-apply-failed, ...) are noise to a user
// and stay in the debug file trail (AGY_DEBUG=1).

import { formatAgyAuthError } from "./auth.js";

export function warnToastText(event: string, data: unknown): string | undefined {
	// Deliberate aborts (pi already shows "Operation aborted") and connection
	// exits (the turn's own error block carries real crashes) never toast.
	if (event.startsWith("abort:") || event === "connection-exited" || event === "models-auth-required") return undefined;
	const d = (data ?? {}) as Record<string, unknown>;
	if (event === "auth-required") return formatAgyAuthError();
	if (event === "round-trip-fail") {
		return `Bridge tool call failed: ${String(d.name ?? "tool")} (${String(d.reason ?? "unknown")})`;
	}
	// Names as the ACP driver logs them ("stall", "timeout"). Process exits are
	// debug-tier ("exit") or excluded ("connection-exited"): the turn's own error
	// block carries real crashes.
	if (event === "stall") return "Antigravity stalled with no output; the turn was stopped";
	if (event === "timeout") return "Antigravity turn timed out";
	if (event === "turn-error" && d.reason === "caller-scoped-tools-unsupported") return String(d.message);
	if (event === "turn-error") return `Antigravity turn issue: ${String(d.reason ?? "unknown")}`;
	return undefined;
}
