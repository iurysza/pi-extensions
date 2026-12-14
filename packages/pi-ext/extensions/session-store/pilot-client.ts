/**
 * Pilot session-index client.
 *
 * Herdr Pilot owns one cross-harness session index (`session-index.mjs`, schema v4) and serves it
 * from a warm loopback daemon. When Pilot is installed, Pi reads through it and stops writing its
 * own ~/.pi/agent/session-store.db. When it is not, callers get `{ kind: "unavailable" }` and use
 * the legacy db.ts index.
 *
 * Transport, in order:
 *   1. Warm daemon: daemon.json + daemon.token in ${XDG_CACHE_HOME:-~/.cache}/pilot, one NDJSON
 *      request over 127.0.0.1, close after the matching response.
 *   2. CLI: `node session-index.mjs <op> --flags`, and start `serve --detach` once in the
 *      background so the next call hits the daemon.
 *
 * Daemon params are the camelCase of the CLI flags (`maxChars` <-> `--max-chars`).
 * Zero dependencies: node built-ins only.
 */

import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { connect } from "node:net";
import { delimiter, dirname, join } from "node:path";

export const DAEMON_PROTOCOL_VERSION = 2;
export const MIN_SCHEMA_VERSION = 4;
export const DAEMON_TIMEOUT_MS = 2000;
export const CLI_TIMEOUT_MS = 6000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export type AgentId = "pi" | "claude" | "codex" | "cursor" | "agy" | "opencode";
export type PilotOp = "ping" | "search" | "list" | "read" | "facets" | "skill-counts" | "stats" | "sync";
export type PilotParams = Record<string, string | number | boolean | string[] | null | undefined>;

// ── Contract DTOs (spec "Shared DTOs") ─────────────────────────────────────

export type SessionTags = Record<string, string[]>;

export interface HighlightSpan {
  start: number;
  end: number;
}

export interface SessionSummary {
  key: string;
  id: string;
  agent: AgentId;
  title: string;
  titleSnippet?: string;
  preview: string;
  snippet?: string;
  snippetHighlights?: HighlightSpan[];
  matchedMsgIdx?: number | null;
  matchedRole?: "user" | "assistant" | null;
  matchCount?: number;
  cwd: string;
  project: string;
  branch: string;
  model: string;
  meta: string;
  file?: string;
  updatedAt: number;
  createdAt: number;
  messageCount: number;
  isSubagent: boolean;
  parentKey: string | null;
  score?: number;
  /** Session tags (Go engine, additive): `{ project: ["agent-infra"] }`. */
  tags?: SessionTags;
}

export interface MessageHit {
  sessionKey: string;
  sessionId: string;
  agent: AgentId;
  sessionTitle: string;
  cwd: string;
  project: string;
  branch: string;
  file?: string;
  msgIdx: number;
  role: "user" | "assistant";
  ts: number;
  snippet: string;
  highlights: HighlightSpan[];
  isSubagent: boolean;
  parentKey: string | null;
  score: number;
  tags?: SessionTags;
}

export interface SearchResponse {
  ok: true;
  ms?: number;
  query: string;
  sort: "best" | "newest";
  matchMode: "recent" | "fts_and" | "fts_or" | "trigram" | "substring" | string;
  relaxedFrom: string | null;
  indexing: boolean;
  remaining?: number;
  truncated: boolean;
  hiddenExcluded: number;
  totalSessionsMatched?: number;
  sessions: SessionSummary[];
  messages?: MessageHit[];
}

export interface ListResponse {
  ok: true;
  ms?: number;
  sessions: SessionSummary[];
  total?: number;
  indexing?: boolean;
  remaining?: number;
}

export interface ReadMessage {
  msgIdx: number;
  role: "user" | "assistant";
  ts: number;
  text: string;
  truncated: boolean;
  originalChars: number;
  isAnchor?: boolean;
}

export interface ReadResponse {
  ok: true;
  ms?: number;
  session: {
    key: string;
    id: string;
    agent: AgentId;
    title: string;
    cwd: string;
    project: string;
    branch: string;
    model: string;
    file?: string;
    updatedAt: number;
    messageCount: number;
    isSubagent: boolean;
    parentKey: string | null;
    resumeArgv?: string[];
    tags?: SessionTags;
  };
  totalMessages: number;
  range: { startIdx: number; endIdx: number };
  hasBefore: boolean;
  hasAfter: boolean;
  prevFrom: number | null;
  nextFrom: number | null;
  truncated: boolean;
  totalChars: number;
  messages: ReadMessage[];
}

// ── Call result: explicit states, no nullable soup ─────────────────────────

export type PilotVia = "daemon" | "cli";
export type PilotCall<T> =
  | { kind: "unavailable"; reason: string }
  | { kind: "ok"; via: PilotVia; data: T }
  | { kind: "error"; via: PilotVia | "none"; code: string; error: string };

// ── Paths & discovery ──────────────────────────────────────────────────────

export function pilotStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const cache = env.XDG_CACHE_HOME || join(env.HOME ?? "", ".cache");
  return join(cache, "pilot");
}

export interface PilotScript {
  /** Executable to run: a session-index.mjs file (run with node) or a wrapper binary. */
  path: string;
  /** true when `path` is a .mjs/.js file that must be run with node. */
  viaNode: boolean;
}

/** Read the first bytes of a file and return its INDEX_SCHEMA_VERSION, or 0. */
export function readSchemaVersion(scriptPath: string): number {
  let fd: number | undefined;
  try {
    fd = openSync(scriptPath, "r");
    const buf = Buffer.alloc(16 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const match = buf.toString("utf8", 0, n).match(/INDEX_SCHEMA_VERSION\s*=\s*["'](\d+)["']/);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** For a `pilot-sessions` wrapper in herdr/pilot/bin, the indexer it executes. */
function scriptBehindBin(binPath: string): string | null {
  try {
    const real = realpathSync(binPath);
    const candidate = join(dirname(real), "..", "mod", "pilot", "session-index.mjs");
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/** True for a regular file with any execute bit set. */
function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Where `herdr/pilot/scripts/build-native.sh` installs the Go engine (`pilot-sessions-native`). */
export function nativeBinPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME ?? "", ".local", "bin", "pilot-sessions-native");
}

export type ScriptDiscovery =
  | { kind: "found"; script: PilotScript; schemaVersion: number }
  | { kind: "disabled" }
  | { kind: "missing" };

/**
 * Discovery order (spec B1): PILOT_SESSIONS_SCRIPT / PILOT_SESSIONS_BIN, the Go native engine
 * (~/.local/bin/pilot-sessions-native), the live Herdr mod, the dev checkout, then
 * `pilot-sessions` on PATH. The native engine comes before the Node indexers so a cold call
 * (the warm daemon exits after its idle timeout) wakes the ~12 MB Go daemon, not the ~146 MB
 * Node one. It speaks the same CLI flags, `serve --detach`, daemon protocol v2 and schema v4. An indexer older than schema v4 does not
 * count: it lacks `read`, `facets` and the daemon, so Pi keeps its own index.
 * An env override set to "" disables Pilot (tests, or opting out on one machine).
 */
export function discoverPilotScript(env: NodeJS.ProcessEnv = process.env): ScriptDiscovery {
  for (const name of ["PILOT_SESSIONS_SCRIPT", "PILOT_SESSIONS_BIN"] as const) {
    const value = env[name];
    if (value === undefined) continue;
    if (value.trim() === "") return { kind: "disabled" };
    if (!existsSync(value)) return { kind: "missing" };
    const viaNode = /\.(mjs|cjs|js)$/.test(value);
    const indexer = viaNode ? value : scriptBehindBin(value);
    // An explicit override is trusted even when its version cannot be read (a custom wrapper).
    const schemaVersion = indexer ? readSchemaVersion(indexer) : MIN_SCHEMA_VERSION;
    if (schemaVersion < MIN_SCHEMA_VERSION) return { kind: "missing" };
    return { kind: "found", script: { path: value, viaNode }, schemaVersion };
  }

  const native = nativeBinPath(env);
  if (isExecutableFile(native)) {
    return { kind: "found", script: { path: native, viaNode: false }, schemaVersion: MIN_SCHEMA_VERSION };
  }

  const home = env.HOME ?? "";
  const files = [
    join(home, ".config", "herdr-app", "mods", "pilot", "session-index.mjs"),
    join(home, "dev", "personal", "tools", "herdr", "pilot", "mod", "pilot", "session-index.mjs"),
  ];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const schemaVersion = readSchemaVersion(file);
    if (schemaVersion >= MIN_SCHEMA_VERSION) return { kind: "found", script: { path: file, viaNode: true }, schemaVersion };
  }

  const bin = findOnPath("pilot-sessions", env);
  if (bin) {
    const indexer = scriptBehindBin(bin);
    const schemaVersion = indexer ? readSchemaVersion(indexer) : 0;
    if (schemaVersion >= MIN_SCHEMA_VERSION) return { kind: "found", script: { path: bin, viaNode: false }, schemaVersion };
  }
  return { kind: "missing" };
}

// ── Daemon state ───────────────────────────────────────────────────────────

export interface DaemonInfo {
  version: number;
  schemaVersion?: string;
  pid: number;
  port: number;
  dbPath?: string;
  startedAt?: number;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/** daemon.json + token when they describe a live v2 daemon, else null. Never connects. */
export function readDaemonState(env: NodeJS.ProcessEnv = process.env): { info: DaemonInfo; token: string } | null {
  const dir = pilotStateDir(env);
  try {
    const info = JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8")) as DaemonInfo;
    if (info?.version !== DAEMON_PROTOCOL_VERSION) return null;
    if (!Number.isInteger(info.port) || info.port <= 0) return null;
    if (!pidAlive(info.pid)) return null;
    const token = readFileSync(join(dir, "daemon.token"), "utf8").trim();
    if (!token) return null;
    return { info, token };
  } catch {
    return null;
  }
}

export type PilotBackend =
  | { kind: "pilot"; script: PilotScript | null; daemon: boolean }
  | { kind: "legacy"; reason: "disabled" | "missing" };

/**
 * Cheap, synchronous: a few stat calls and one 16 KB read. Never connects or spawns.
 * A live v2 daemon alone is enough (it was started by a v4 indexer).
 */
export function detectPilot(env: NodeJS.ProcessEnv = process.env): PilotBackend {
  const discovery = discoverPilotScript(env);
  if (discovery.kind === "disabled") return { kind: "legacy", reason: "disabled" };
  const daemon = readDaemonState(env) !== null;
  if (discovery.kind === "found") return { kind: "pilot", script: discovery.script, daemon };
  if (daemon) return { kind: "pilot", script: null, daemon };
  return { kind: "legacy", reason: "missing" };
}

export function isPilotAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return detectPilot(env).kind === "pilot";
}

// ── Transport: daemon ──────────────────────────────────────────────────────

export class PilotDaemonError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

let nextRequestId = 1;

/** One request, one response, then close. Rejects with PilotDaemonError. */
export function callDaemon<T>(
  op: PilotOp,
  params: PilotParams,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const state = readDaemonState(opts.env ?? process.env);
  if (!state) return Promise.reject(new PilotDaemonError("NO_DAEMON", "Pilot daemon is not running"));
  const id = nextRequestId++;
  const frame = `${JSON.stringify({ id, token: state.token, op, params: compactParams(params) })}\n`;

  return new Promise<T>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: state.info.port });
    let buffer = "";
    let settled = false;
    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (err) reject(err);
      else resolve(value as T);
    };
    const onAbort = () => finish(new PilotDaemonError("ABORTED", "aborted"));
    const timer = setTimeout(() => finish(new PilotDaemonError("TIMEOUT", `Pilot daemon timed out after ${opts.timeoutMs ?? DAEMON_TIMEOUT_MS} ms`)), opts.timeoutMs ?? DAEMON_TIMEOUT_MS);
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(frame));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_RESPONSE_BYTES) return finish(new PilotDaemonError("INVALID_RESPONSE", "Pilot response too large"));
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return finish(new PilotDaemonError("INVALID_RESPONSE", "Pilot sent invalid JSON"));
        }
        if (msg?.id !== id) continue;
        if (msg.ok === true) return finish(null, msg as T);
        return finish(new PilotDaemonError(String(msg.code ?? "INTERNAL"), String(msg.error ?? "Pilot error")));
      }
    });
    socket.on("error", (err) => finish(new PilotDaemonError("CONNECT", err.message)));
    socket.on("close", () => finish(new PilotDaemonError("CLOSED", "Pilot daemon closed the connection")));
  });
}

// ── Transport: CLI ─────────────────────────────────────────────────────────

function compactParams(params: PilotParams): PilotParams {
  const out: PilotParams = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

const kebab = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** `{ maxChars: 10, group: true, excludeSession: ["a","b"] }` -> `--max-chars 10 --group --exclude-session a --exclude-session b` */
export function paramsToArgv(params: PilotParams): string[] {
  const argv: string[] = [];
  for (const [key, value] of Object.entries(compactParams(params))) {
    const flag = `--${kebab(key)}`;
    if (value === true) argv.push(flag);
    else if (value === false) continue;
    else if (Array.isArray(value)) for (const item of value) argv.push(flag, String(item));
    else argv.push(flag, String(value));
  }
  return argv;
}

function commandFor(script: PilotScript, args: string[]): [string, string[]] {
  return script.viaNode ? [process.execPath, [script.path, ...args]] : [script.path, args];
}

export function callCli<T>(
  script: PilotScript,
  op: PilotOp,
  params: PilotParams,
  opts: { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<T> {
  const [cmd, args] = commandFor(script, [op, ...paramsToArgv(params)]);
  return new Promise<T>((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: opts.timeoutMs ?? CLI_TIMEOUT_MS, maxBuffer: MAX_RESPONSE_BYTES, signal: opts.signal, env: opts.env ?? process.env },
      (err, stdout) => {
        let parsed: any;
        try {
          parsed = JSON.parse(String(stdout || "").trim());
        } catch {
          parsed = undefined;
        }
        if (parsed && parsed.ok === false) return reject(new PilotDaemonError(String(parsed.code ?? "INTERNAL"), String(parsed.error ?? "Pilot error")));
        if (err && !parsed) return reject(new PilotDaemonError("CLI", err.message));
        if (!parsed) return reject(new PilotDaemonError("INVALID_RESPONSE", "Pilot CLI printed no JSON"));
        resolve(parsed as T);
      },
    );
  });
}

let serveKicked = false;

/** Start `serve --detach` once per process, in the background, detached. Never throws. */
export function ensureWarmDaemonAsync(env: NodeJS.ProcessEnv = process.env): boolean {
  if (serveKicked) return false;
  if (readDaemonState(env)) return false;
  const discovery = discoverPilotScript(env);
  if (discovery.kind !== "found") return false;
  serveKicked = true;
  try {
    const [cmd, args] = commandFor(discovery.script, ["serve", "--detach"]);
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", env });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Test hook: forget that `serve --detach` was already started. */
export function resetPilotClientForTests(): void {
  serveKicked = false;
}

// ── Public entry point ─────────────────────────────────────────────────────

export async function callPilot<T>(
  op: PilotOp,
  params: PilotParams = {},
  opts: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; daemonTimeoutMs?: number; cliTimeoutMs?: number } = {},
): Promise<PilotCall<T>> {
  const env = opts.env ?? process.env;
  const backend = detectPilot(env);
  if (backend.kind === "legacy") return { kind: "unavailable", reason: backend.reason };

  let daemonError: PilotDaemonError | null = null;
  if (backend.daemon) {
    try {
      const data = await callDaemon<T>(op, params, { env, timeoutMs: opts.daemonTimeoutMs, signal: opts.signal });
      return { kind: "ok", via: "daemon", data };
    } catch (err) {
      daemonError = err instanceof PilotDaemonError ? err : new PilotDaemonError("INTERNAL", String(err));
      // A real answer from the daemon (bad request, unknown session) is final: the CLI would say the same.
      if (["NOT_FOUND", "INVALID_REQUEST", "UNAUTHORIZED", "ABORTED"].includes(daemonError.code)) {
        return { kind: "error", via: "daemon", code: daemonError.code, error: daemonError.message };
      }
    }
  }

  if (!backend.script) {
    return { kind: "error", via: "daemon", code: daemonError?.code ?? "NO_DAEMON", error: daemonError?.message ?? "Pilot daemon is not running" };
  }
  ensureWarmDaemonAsync(env);
  try {
    const data = await callCli<T>(backend.script, op, params, { env, timeoutMs: opts.cliTimeoutMs, signal: opts.signal });
    return { kind: "ok", via: "cli", data };
  } catch (err) {
    const e = err instanceof PilotDaemonError ? err : new PilotDaemonError("INTERNAL", String(err));
    return { kind: "error", via: "cli", code: e.code, error: e.message };
  }
}

/** Fire-and-forget: ask the warm daemon to reindex one transcript. Daemon only; never spawns the CLI. */
export function nudgeSync(path: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!path) return Promise.resolve(false);
  return callDaemon("sync", { path }, { env, timeoutMs: 1500 }).then(
    () => true,
    () => {
      ensureWarmDaemonAsync(env);
      return false;
    },
  );
}
