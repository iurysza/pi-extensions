/** Tries each configured model in order, with a time limit per attempt. */

export interface Attempt { model: string; ms: number; error?: string }

export type RunOutcome<T> =
  | { kind: "done"; value: T; model: string; attempts: Attempt[] }
  | { kind: "failed"; error: string; attempts: Attempt[] }
  | { kind: "aborted"; attempts: Attempt[] };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Rejects as soon as the signal aborts, even when the provider ignores it. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function runModels<M extends { model: string }, T>(
  models: readonly M[],
  options: { timeoutMs: number; signal: AbortSignal },
  attempt: (entry: M, signal: AbortSignal) => Promise<T>,
): Promise<RunOutcome<T>> {
  const attempts: Attempt[] = [];
  for (const entry of models) {
    if (options.signal.aborted) return { kind: "aborted", attempts };
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(new Error(`timed out after ${options.timeoutMs / 1000}s`)), options.timeoutMs);
    const signal = AbortSignal.any([options.signal, limit.signal]);
    const started = Date.now();
    try {
      const value = await untilAborted(attempt(entry, signal), signal);
      attempts.push({ model: entry.model, ms: Date.now() - started });
      return { kind: "done", value, model: entry.model, attempts };
    } catch (error) {
      if (options.signal.aborted) return { kind: "aborted", attempts };
      const cause = limit.signal.aborted ? limit.signal.reason : error;
      attempts.push({ model: entry.model, ms: Date.now() - started, error: messageOf(cause) });
    } finally {
      clearTimeout(timer);
    }
  }
  const error = attempts.length === 1 ? attempts[0].error : attempts.map((a) => `${a.model}: ${a.error}`).join("; ");
  return { kind: "failed", error, attempts };
}
