import { CYAN, MAGENTA } from "../../render.js";
import { agentLabel, agentName } from "../../../../shared/agent-names.js";
import { basename, firstLine, joinFacts, oneLine, rawExpanded, resultText, shellCommand, type CardArgs, type CardResult, type CardSpec } from "../spec.js";

export const HERDR_INCOMING_MSG_TYPE = "herdr-chat-incoming";

export interface ParsedHcSend {
  kind: "send";
  sub: "send";
  target: string;
  text: string;
  force: boolean;
  wait: boolean;
  ifStatus?: string;
}

export interface ParsedHcPut {
  kind: "put";
  sub: "put";
  target: string;
  filePath: string;
}

export interface ParsedHcGeneric {
  kind: "other";
  sub: string;
  args: string[];
  target?: string;
  name?: string;
}

export type ParsedHcCommand = ParsedHcSend | ParsedHcPut | ParsedHcGeneric;

export interface ParsedIncomingHc {
  fromAttr: string;
  fromAddress: string;
  fromName: string;
  body: string;
}

/**
 * Tokenize a single shell command (no unquoted compound operators like &&, ||, ;, |).
 * Returns null if the command is compound, malformed, or uses unsupported shell constructs.
 */
function tokenizeSimpleCommand(input: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          cur += next;
          i++;
        } else if (next === "n") {
          cur += "\n";
          i++;
        } else {
          cur += ch;
        }
      } else {
        cur += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      cur += input[i + 1];
      i++;
      inToken = true;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === ">" || ch === "<" || ch === "\n") {
      return null;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) tokens.push(cur);
  return tokens;
}

const GENERIC_VALUE_FLAGS = new Set([
  "--name", "--cwd", "--on", "--label", "--lines", "--timeout", "--output", "--children", "--children-of", "--old", "--new",
]);

/** Fast O(1) prefix check: rejects non-`hc` bash commands without touching the tokenizer. */
function looksLikeHcCommand(trimmed: string): boolean {
  const firstSpace = trimmed.search(/\s/);
  if (firstSpace < 2) return false;
  const first = trimmed.slice(0, firstSpace);
  return first === "hc" || first.endsWith("/hc");
}

/** Parse any standalone `hc <subcommand> ...` bash invocation into structured fields. */
export function parseHcCommand(command: unknown): ParsedHcCommand | undefined {
  if (typeof command !== "string") return undefined;
  const trimmed = command.trim();
  if (!trimmed || !looksLikeHcCommand(trimmed)) return undefined;
  const tokens = tokenizeSimpleCommand(trimmed);
  if (!tokens || tokens.length < 2) return undefined;

  const bin = tokens[0].split("/").pop();
  if (bin !== "hc") return undefined;

  let i = 1;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    if (tokens[i] === "-h" || tokens[i] === "--help" || tokens[i] === "-V" || tokens[i] === "--version") return undefined;
    i++;
  }
  const sub = tokens[i];
  if (!sub) return undefined;
  const rest = tokens.slice(i + 1);

  if (sub === "send") {
    let force = false;
    let wait = false;
    let ifStatus: string | undefined;
    let afterDoubleDash = false;
    const pos: string[] = [];
    for (let j = 0; j < rest.length; j++) {
      const t = rest[j];
      if (!afterDoubleDash && t === "--") { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && t.startsWith("-")) {
        if (t === "-h" || t === "--help") return undefined;
        if (t === "--force") { force = true; continue; }
        if (t === "--wait") { wait = true; continue; }
        if (t === "--json") continue;
        if (t === "--if" || t === "--timeout") {
          if (t === "--if" && j + 1 < rest.length) ifStatus = rest[j + 1];
          j++;
          continue;
        }
        if (t.startsWith("--if=")) { ifStatus = t.slice(5); continue; }
        if (t.startsWith("--timeout=")) continue;
        continue;
      }
      pos.push(t);
    }
    if (pos.length < 2) return undefined;
    return { kind: "send", sub: "send", target: pos[0], text: pos.slice(1).join(" "), force, wait, ifStatus };
  }

  if (sub === "put") {
    const pos = rest.filter((t) => !t.startsWith("-"));
    if (pos.length < 2) return undefined;
    return { kind: "put", sub: "put", target: pos[0], filePath: pos[1] };
  }

  // Generic `hc` subcommand (`wait`, `run`, `ls`, `get`, `read`, `kill`, `rm`, `keys`, `interrupt`, `exec`, `file`, ...).
  let name: string | undefined;
  let target: string | undefined;
  for (let j = 0; j < rest.length; j++) {
    const t = rest[j];
    if (t === "-h" || t === "--help") return undefined;
    if (t === "--name" && j + 1 < rest.length) { name = rest[++j]; continue; }
    if (t.startsWith("--name=")) { name = t.slice(7); continue; }
    if (t === "--children" && j + 1 < rest.length) { target = `children (${rest[++j]})`; continue; }
    if (GENERIC_VALUE_FLAGS.has(t)) { j++; continue; }
    if (t.startsWith("-")) continue;
    if (!target) target = t;
  }
  return { kind: "other", sub, args: rest, target, name };
}

/** Backwards-compatible helper for standalone `hc send` calls. */
export function parseHcSendCommand(command: unknown): Omit<ParsedHcSend, "kind" | "sub"> | undefined {
  const parsed = parseHcCommand(command);
  if (!parsed || parsed.kind !== "send") return undefined;
  const { kind: _kind, sub: _sub, ...fields } = parsed;
  return fields;
}

/** Parse a PTY-delivered `<hc from="t7 name">body</hc>` message. */
export function parseIncomingHc(text: unknown): ParsedIncomingHc | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  const m = /^<hc\s+from="([^"]+)">([\s\S]*?)<\/hc>$/.exec(trimmed);
  if (!m) return undefined;
  const fromAttr = m[1].trim();
  const body = m[2].trim();
  const spaceIdx = fromAttr.indexOf(" ");
  const fromAddress = spaceIdx >= 0 ? fromAttr.slice(0, spaceIdx).trim() : fromAttr;
  const fromName = spaceIdx >= 0 ? fromAttr.slice(spaceIdx + 1).trim() || fromAddress : fromAddress;
  return { fromAttr, fromAddress, fromName, body };
}

function targetLabel(target: string, result?: CardResult): string {
  const raw = resultText(result ?? {}).trim();
  if (raw.startsWith("{")) {
    try {
      const json = JSON.parse(raw);
      const addr = typeof json.address === "string" ? json.address : typeof json.terminal === "string" ? json.terminal : "";
      const name = typeof json.name === "string" ? json.name : "";
      if (addr) return agentLabel(addr, name);
    } catch { /* ignore non-JSON output */ }
  }
  return agentLabel(target);
}

// `wait @Agent Infra Lead (t2zw)` when the address has a human readable name, else `wait t2zw`.
const named = (target: string | undefined): string => (target && agentName(target) ? agentLabel(target) : target ?? "");

function chatThreadUrl(peer: string): string {
  const self = (process.env.HC_TERMINAL_ID || "human").trim() || "human";
  return `herdr-chat://${encodeURIComponent(self)}/${encodeURIComponent(peer)}`;
}

const GENERIC_VERB: Record<string, string> = {
  wait: "wait",
  run: "run terminal",
  ls: "list terminals",
  get: "inspect terminal",
  read: "read screen",
  kill: "kill terminal",
  rm: "remove terminal",
  keys: "send keys",
  interrupt: "interrupt",
  exec: "run command",
  file: "file op",
  label: "label terminal",
  templates: "list templates",
};

/** Tidy CardSpec for any standalone `hc` bash call (`herdr-chat` for send/put, `herdr` for other hc commands). */
export function hcToolSpec(args?: CardArgs): CardSpec | undefined {
  const rawCmd = args?.command;
  const parsed = parseHcCommand(rawCmd);
  if (!parsed) return undefined;

  if (parsed.kind === "send") {
    const sendCmd = parsed;
    const resolveSend = (a?: CardArgs): ParsedHcSend => {
      if (!a || a.command === rawCmd) return sendCmd;
      const p = parseHcCommand(a.command);
      return p?.kind === "send" ? p : sendCmd;
    };
    return {
      icon: "󰇮",
      color: MAGENTA,
      label: "herdr-chat",
      headline: (a) => `message ${agentLabel(resolveSend(a).target)}`,
      target: (a, r) => targetLabel(resolveSend(a).target, r),
      running: () => "sending",
      summary: (r, a) => {
        const p = resolveSend(a);
        if (r.isError) return firstLine(r) || "failed";
        return joinFacts("sent", p.wait ? "waited" : "", p.force ? "forced" : "");
      },
      link: (_r, a) => ({ label: "Open ↗", url: chatThreadUrl(resolveSend(a).target) }),
      expandedWhileRunning: true,
      expanded: (r, a) => {
        const text = resolveSend(a).text;
        const body = text ? text.split("\n") : [];
        const out = rawExpanded(r).filter((line) => line.trim() !== "");
        return out.length ? [...body, "", ...out] : body;
      },
      errorSummary: (r) => oneLine(firstLine(r)) || "send failed",
    };
  }

  if (parsed.kind === "put") {
    const putCmd = parsed;
    const resolvePut = (a?: CardArgs): ParsedHcPut => {
      if (!a || a.command === rawCmd) return putCmd;
      const p = parseHcCommand(a.command);
      return p?.kind === "put" ? p : putCmd;
    };
    return {
      icon: "󰇮",
      color: MAGENTA,
      label: "herdr-chat",
      headline: (a) => `attach ${basename(resolvePut(a).filePath)}`,
      target: (a, r) => {
        const p = resolvePut(a);
        return `${targetLabel(p.target, r)} ← ${basename(p.filePath)}`;
      },
      running: () => "attaching",
      summary: (r) => (r.isError ? firstLine(r) || "failed" : "attached"),
      link: (_r, a) => ({ label: "Open ↗", url: chatThreadUrl(resolvePut(a).target) }),
      expandedWhileRunning: true,
      expanded: (r, a) => {
        const file = resolvePut(a).filePath;
        const out = rawExpanded(r).filter((line) => line.trim() !== "");
        return out.length ? [file, "", ...out] : [file];
      },
      errorSummary: (r) => oneLine(firstLine(r)) || "put failed",
    };
  }

  const genericCmd = parsed;
  const resolveGeneric = (a?: CardArgs): ParsedHcGeneric => {
    if (!a || a.command === rawCmd) return genericCmd;
    const p = parseHcCommand(a.command);
    return p?.kind === "other" ? p : genericCmd;
  };
  return {
    icon: "󰆍",
    color: CYAN,
    label: "herdr",
    headline: (a) => {
      const p = resolveGeneric(a);
      const who = p.name || named(p.target);
      const verb = GENERIC_VERB[p.sub] ?? `hc ${p.sub}`;
      return who ? `${verb} ${who}` : verb;
    },
    target: (a) => {
      const p = resolveGeneric(a);
      const who = p.name || named(p.target);
      return who ? `${p.sub} ${who}` : p.sub;
    },
    running: () => (genericCmd.sub === "wait" ? "waiting" : "running"),
    summary: (r) => {
      if (r.isError) return firstLine(r) || "failed";
      const text = resultText(r).trim();
      if (!text) return "done";
      const lines = text.split("\n");
      if (genericCmd.sub === "read") return `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
      return oneLine(lines[0]) || "done";
    },
    command: shellCommand,
    expanded: rawExpanded,
    errorSummary: (r) => oneLine(firstLine(r)) || "failed",
  };
}

/** Backwards-compatible alias for `hcToolSpec`. */
export const hcSendSpec = hcToolSpec;

/** Tidy CardSpec for incoming `<hc from="...">...</hc>` messages intercepted by Pi. */
export const herdrChatIncomingSpec: CardSpec = {
  icon: "󰇮",
  color: MAGENTA,
  label: "herdr-chat",
  headline: (a) => {
    const addr = String(a?.fromAddress ?? "");
    return addr ? `from ${agentLabel(addr, a?.fromName)}` : "incoming message";
  },
  target: (a) => oneLine(a?.body ?? ""),
  summary: () => "received",
  link: (_r, a) => (a?.fromAddress ? { label: "Open ↗", url: chatThreadUrl(String(a.fromAddress)) } : undefined),
  expanded: (_r, a) => String(a?.body ?? "").split("\n"),
};
