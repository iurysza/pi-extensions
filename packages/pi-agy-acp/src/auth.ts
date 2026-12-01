// Antigravity ACP auth error detection and user-facing guidance.
//
// The extension never signs in on the user's behalf and never reads token
// files. When `agy acp` rejects an RPC with JSON-RPC code -32000
// ("Authentication required", captured live from agy 1.5.21), we surface one
// clear Pi error telling the user to run `agy` and sign in.

export const ACP_AUTH_REQUIRED_CODE = -32000;

export const AGY_SIGN_IN_INSTRUCTION =
	"Antigravity is not signed in. Run agy in your terminal and complete Google sign-in, then retry.";

export interface JsonRpcErrorShape {
	code?: unknown;
	message?: unknown;
	data?: unknown;
}

/** Typed error thrown when `agy acp` reports that no Google sign-in is active. */
export class AgyAuthRequiredError extends Error {
	readonly code = ACP_AUTH_REQUIRED_CODE;
	readonly method?: string;

	constructor(message: string = AGY_SIGN_IN_INSTRUCTION, method?: string) {
		super(message);
		this.name = "AgyAuthRequiredError";
		this.method = method;
	}
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** True when a JSON-RPC error object or thrown Error represents an `agy acp`
 *  unauthenticated response (-32000 / "Authentication required"). Note that
 *  -32000 is also used by agy for "unknown session" on session/load or
 *  session/prompt, so non-auth messages like "unknown session" are excluded. */
export function isAgyAuthError(err: unknown): boolean {
	if (err instanceof AgyAuthRequiredError) return true;
	const rec = asRecord(err);
	if (!rec) return false;

	if (rec.name === "AcpAuthError" || rec.name === "AgyAuthRequiredError") return true;

	// JSON-RPC error envelope: { error: { code, message, data } }
	const nested = asRecord(rec.error);
	if (nested) return isAgyAuthError(nested);

	const code = typeof rec.code === "number" ? rec.code : undefined;
	const message = typeof rec.message === "string" ? rec.message : "";
	const data = asRecord(rec.data);
	const dataMessage = typeof data?.message === "string" ? data.message : "";
	const combined = `${message} ${dataMessage}`.trim();

	if (code === ACP_AUTH_REQUIRED_CODE) {
		// Distinguish auth-required from dropped-session -32000 errors.
		if (/unknown session|session not found/i.test(combined)) return false;
		return combined.length === 0 || /auth|sign[\s-]?in|log[\s-]?in|unauthenticated|credential/i.test(combined);
	}

	return /authentication required|not signed in|acp authentication required/i.test(combined);
}

/** Format one clear, consistent Pi error message for an unauthenticated agy. */
export function formatAgyAuthError(err?: unknown): string {
	if (err instanceof AgyAuthRequiredError && err.message) return err.message;
	return AGY_SIGN_IN_INSTRUCTION;
}

/** Convert a JSON-RPC error payload into an AgyAuthRequiredError when it
 *  indicates missing sign-in, or return null for other errors. */
export function toAgyAuthError(rpcError: JsonRpcErrorShape | unknown, method?: string): AgyAuthRequiredError | null {
	if (!isAgyAuthError(rpcError)) return null;
	return new AgyAuthRequiredError(AGY_SIGN_IN_INSTRUCTION, method);
}

/** One-shot deduping reporter so repeated background refreshes or picker opens
 *  show a single clear Pi error instead of spamming the user. Only latches when
 *  `notify` confirms delivery (returns anything other than `false`), so a cold
 *  probe before the UI mounts never swallows the later `session_start` toast.
 *  Resets once a live discovery succeeds. */
export class AuthNoticeGate {
	#reported = false;

	report(message: string, notify: (msg: string) => unknown): boolean {
		if (this.#reported) return false;
		if (notify(message) === false) return false;
		this.#reported = true;
		return true;
	}

	reset(): void {
		this.#reported = false;
	}

	get reported(): boolean {
		return this.#reported;
	}
}
