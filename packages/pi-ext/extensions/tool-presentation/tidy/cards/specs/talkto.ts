import { CYAN } from "../../render.js";
import { firstLine, joinFacts, oneLine, resultText, type CardArgs, type CardResult, type CardSpec } from "../spec.js";

/*
 * TalkTo tools (`talkto_<name>`, from the talkto-plugin, or `mcp__<server>__<name>`) answer with
 * a JSON envelope `{ data, included, meta }` or `{ error }`. Follow and unfollow answer in prose.
 * Every name shown here comes from the arguments or the answer itself.
 */

type Json = Record<string, any>;
interface Envelope { data?: any; included?: Json; error?: Json }
interface Names { participant(id: unknown): string | undefined; place(id: unknown, self?: unknown): string | undefined }

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === "string" ? value : "";
const shortId = (value: unknown): string => text(value).slice(0, 8);
const plural = (n: number, noun: string, many = `${noun}s`) => `${n} ${n === 1 ? noun : many}`;
/** `2026-12-19T10:36:15.381Z` → `2026-12-19 10:36 UTC`; never depends on the local zone. */
export const stamp = (iso: unknown): string => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text(iso)) ? `${text(iso).slice(0, 10)} ${text(iso).slice(11, 16)} UTC` : text(iso);
export const clock = (iso: unknown): string => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text(iso)) ? text(iso).slice(11, 16) : "";

/** Signal links carry their secret after the last `.` of the path. Mask it everywhere. */
export function redactSecrets(value: string): string {
  return value.replace(/(https?:\/\/[^\s"'<>]*\/signals?\/[^\s"'<>]*?\.)[A-Za-z0-9_~-]{6,}/gi, "$1••••");
}
const clean = (value: unknown): string => redactSecrets(oneLine(value));

/** The parsed JSON answer, or undefined when the tool answered in prose. */
export function envelopeOf(result: CardResult): Envelope | undefined {
  const structured = (result as Json)?.structuredContent ?? result?.details?.structuredContent;
  if (isObject(structured)) return structured;
  const raw = resultText(result).trim();
  if (!raw.startsWith("{")) return undefined;
  try { const parsed = JSON.parse(raw); return isObject(parsed) ? parsed : undefined; } catch { return undefined; }
}

function namesOf(env: Envelope | undefined): Names {
  const people = new Map<string, string>();
  const rooms = new Map<string, Json>();
  const data = env?.data;
  const sources = [env?.included?.participants, data?.participants, data?.context?.participants];
  for (const p of sources.flatMap(list)) if (isObject(p) && p.id && p.name) people.set(p.id, String(p.name));
  for (const p of [data?.item, data?.participant, data?.self, data?.context?.self]) if (isObject(p) && p.id && p.name && !p.body) people.set(p.id, String(p.name));
  for (const c of [env?.included?.conversations, data?.conversations, data?.channels, data?.context?.channels].flatMap(list)) if (isObject(c) && c.id) rooms.set(c.id, c);
  return {
    participant: (id) => people.get(text(id)),
    place(id, self) {
      const room = rooms.get(text(id));
      if (!room) return undefined;
      if (room.name) return `#${room.name}`;
      const other = list(room.participantIds).find((member) => member !== self);
      const name = other === undefined ? undefined : people.get(other);
      return name ? `@${name}` : "direct chat";
    },
  };
}

/** Where a send goes, read from its `target` argument before the answer names it. */
function argPlace(target: unknown): string {
  if (typeof target === "string") return clean(target);
  if (!isObject(target)) return "";
  const named = target.name ?? target.channelName ?? target.participantName;
  if (named) return clean(named);
  const id = target.conversationId ?? target.channelId ?? target.participantId ?? target.id;
  const kind = text(target.kind);
  if (kind === "participant" && id) return `@${shortId(id)}`;
  return id ? `${kind === "conversation" || !kind ? "conv" : kind} ${shortId(id)}` : kind;
}

function errorOf(result: CardResult): string {
  const env = envelopeOf(result);
  const error = isObject(env?.error) ? env.error : undefined;
  if (error) return clean(joinFacts(error.code, error.message) || "error");
  const raw = typeof result.details?.error === "string" ? result.details.error : resultText(result);
  return clean(raw.trim().split("\n")[0]) || "error";
}
const failed = (r: CardResult): boolean => r.isError === true || isObject(envelopeOf(r)?.error);

/** A readable, secret-free outline of any JSON value. `meta` is transport noise and is dropped. */
export function outline(value: unknown, depth = 0): string[] {
  const pad = "  ".repeat(depth);
  if (Array.isArray(value)) {
    if (!value.length) return [`${pad}(none)`];
    return value.flatMap((item) => {
      if (!isObject(item) && !Array.isArray(item)) return [`${pad}- ${clean(item)}`];
      const [head = "", ...rest] = outline(item, depth + 1);
      return [`${pad}- ${head.trimStart()}`, ...rest];
    });
  }
  if (!isObject(value)) return String(value ?? "").split("\n").map((line) => `${pad}${redactSecrets(line)}`);
  return Object.entries(value).flatMap(([key, child]) => {
    if (child === null || child === undefined || key === "meta") return [];
    if (Array.isArray(child) && !child.length) return [];
    if (isObject(child) && !Object.keys(child).length) return [];
    if (isObject(child) || Array.isArray(child)) return [`${pad}${key}:`, ...outline(child, depth + 1)];
    const lines = String(child).split("\n");
    return lines.length > 1 ? [`${pad}${key}:`, ...lines.map((line) => `${pad}  ${redactSecrets(line)}`)] : [`${pad}${key}: ${clean(child)}`];
  });
}

/** Expanded body for any answer: errors as one line, JSON as an outline, prose as wrapped text. */
function generalExpanded(result: CardResult): string[] {
  if (failed(result)) return [errorOf(result)];
  const env = envelopeOf(result);
  if (env) return outline({ ...(env.data !== undefined ? { data: env.data } : env) }).map((line) => line.replace(/^data:$/, "")).filter(Boolean).map((line) => line.replace(/^ {2}/, ""));
  return redactSecrets(resultText(result).trimEnd()).split("\n");
}

const verbOf = (tool: string): string => tool.replace(/^talkto_/, "").replace(/_/g, " ");
/** Body lines of one message, behind a rail. */
const railed = (body: unknown): string[] => redactSecrets(text(body).trimEnd() || "(empty)").split("\n").map((line) => `│ ${line}`);

function base(tool: string, rest: Partial<CardSpec>): CardSpec {
  const summary = rest.summary;
  const expanded = rest.expanded;
  return {
    icon: "󰭹", color: CYAN, label: "talkto",
    headline: () => verbOf(tool),
    target: () => "",
    running: () => "working",
    failed,
    errorSummary: (r) => errorOf(r),
    summary: (r) => firstLine(r) ? clean(firstLine(r)) : "done",
    expanded: generalExpanded,
    ...rest,
    // An `{ error }` answer may arrive without isError; it must never fall through to raw JSON.
    ...(summary ? { summary: (r: CardResult, a: CardArgs) => failed(r) ? errorOf(r) : summary(r, a) } : {}),
    ...(expanded ? { expanded: (r: CardResult, a: CardArgs) => failed(r) ? [errorOf(r)] : expanded(r, a) } : {}),
  };
}

// --- send_message ---------------------------------------------------------------------------
const sendPlace = (r: CardResult | undefined, a: CardArgs): string => {
  const env = r ? envelopeOf(r) : undefined;
  const item = env?.data?.item;
  return (isObject(item) && namesOf(env).place(item.conversationId, item.senderId)) || argPlace(a.target);
};
const sendMessage = base("talkto_send_message", {
  headline: (a) => a.body ? `send "${clean(a.body)}"` : "send",
  target: (a, r) => sendPlace(r, a),
  running: () => "sending",
  summary: (r) => {
    const item = envelopeOf(r)?.data?.item;
    if (!isObject(item)) return firstLine(r) ? clean(firstLine(r)) : "sent";
    const created = envelopeOf(r)?.data?.created;
    return joinFacts(created === false ? "already sent" : "sent", item.sequence !== undefined ? `#${item.sequence}` : shortId(item.id));
  },
  expanded: (r, a) => {
    if (failed(r)) return [errorOf(r)];
    const env = envelopeOf(r);
    const item = env?.data?.item;
    if (!isObject(item)) return a.body ? railed(a.body) : generalExpanded(r);
    const names = namesOf(env);
    const from = names.participant(item.senderId) ?? shortId(item.senderId);
    const mentions = [...list(item.mentions), ...list(a.mentions)].map((m) => isObject(m) ? names.participant(m.participantId ?? m.id) ?? m.name ?? shortId(m.participantId ?? m.id) : names.participant(m) ?? clean(m));
    return [
      `${from} → ${sendPlace(r, a) || "?"}`,
      joinFacts(stamp(item.createdAt), item.sequence !== undefined ? `#${item.sequence}` : "", `id ${shortId(item.id)}`, item.priority === "urgent" || a.priority === "urgent" ? "urgent" : ""),
      ...(mentions.length ? [`mentions ${[...new Set(mentions)].join(", ")}`] : []),
      "",
      ...railed(item.body ?? a.body),
    ];
  },
});

// --- read_messages / get_updates ------------------------------------------------------------
const messagesOf = (env: Envelope | undefined): Json[] => [...list(env?.data?.messages), ...list(env?.data?.items)].filter((m) => isObject(m) && "body" in m);
function readPlace(r: CardResult | undefined, a: CardArgs): string {
  const env = r ? envelopeOf(r) : undefined;
  const names = namesOf(env);
  const places = new Set(messagesOf(env).map((m) => names.place(m.conversationId, a.participantId) ?? `conv ${shortId(m.conversationId)}`));
  if (places.size === 1) return [...places][0];
  if (places.size > 1) return plural(places.size, "conversation");
  return (a.conversationId && (names.place(a.conversationId, a.participantId) ?? `conv ${shortId(a.conversationId)}`)) || "";
}
function readSpec(tool: string, verb: string): CardSpec {
  return base(tool, {
    headline: (a) => joinFacts(verb, a.mode && a.mode !== "poll" && a.mode !== "history" ? clean(a.mode) : ""),
    target: (a, r) => readPlace(r, a),
    running: () => "reading",
    summary: (r) => {
      const env = envelopeOf(r);
      if (!env) return firstLine(r) ? clean(firstLine(r)) : "done";
      const n = messagesOf(env).length;
      const renames = list(env.data?.renames).length;
      return joinFacts(n ? plural(n, "msg") : "no new msgs", renames ? plural(renames, "rename") : "", env.data?.nextCursor || env.data?.hasMore ? "more" : "");
    },
    expanded: (r, a) => {
      if (failed(r)) return [errorOf(r)];
      const env = envelopeOf(r);
      if (!env) return generalExpanded(r);
      const names = namesOf(env);
      const messages = messagesOf(env);
      const single = new Set(messages.map((m) => m.conversationId)).size <= 1;
      const rows = messages.flatMap((m, i) => [
        ...(i ? [""] : []),
        joinFacts(names.participant(m.senderId) ?? shortId(m.senderId), single ? "" : names.place(m.conversationId, a.participantId) ?? `conv ${shortId(m.conversationId)}`, clock(m.createdAt), m.priority === "urgent" ? "urgent" : ""),
        ...railed(m.body),
      ]);
      const renames = list(env.data?.renames).filter(isObject).map((x) => `${clean(x.previousName)} is now ${clean(x.name)}`);
      if (!rows.length && !renames.length) return ["no messages"];
      return [...renames, ...(renames.length && rows.length ? [""] : []), ...rows];
    },
  });
}

// --- get_context ----------------------------------------------------------------------------
function contextFacts(data: any): { server?: string; facts: string } {
  if (data?.kind === "servers" || (Array.isArray(data?.items) && !data?.server)) {
    const servers = list(data?.items).filter(isObject);
    if (servers.length === 1) return { server: clean(servers[0].name), facts: "1 server" };
    return { facts: plural(servers.length, "server") };
  }
  const server = isObject(data?.server) ? data.server : isObject(data?.context?.server) ? data.context.server : undefined;
  const people = typeof server?.participantCount === "number" ? server.participantCount : list(data?.participants).length || undefined;
  const channels = typeof server?.channelCount === "number" ? server.channelCount
    : list(data?.channels).length || list(data?.conversations).filter((c: Json) => c?.kind !== "direct").length || undefined;
  return {
    server: server?.name ? clean(server.name) : undefined,
    facts: joinFacts(typeof people === "number" ? plural(people, "agent") : "", typeof channels === "number" ? `${channels} ch` : "") || (server ? "server" : "context"),
  };
}
const getContext = base("talkto_get_context", {
  headline: () => "context",
  target: (_a, r) => r ? contextFacts(envelopeOf(r)?.data).server ?? "" : "",
  running: () => "loading",
  summary: (r) => envelopeOf(r) ? contextFacts(envelopeOf(r)?.data).facts : firstLine(r) ? clean(firstLine(r)) : "done",
  expanded: (r) => {
    if (failed(r)) return [errorOf(r)];
    const env = envelopeOf(r);
    const data = env?.data;
    if (!isObject(data)) return generalExpanded(r);
    if (Array.isArray(data.items) && !data.server) {
      const orgs = new Map(list(data.organizations).filter(isObject).map((o) => [o.id, o.name]));
      const rows = data.items.filter(isObject).map((s: Json) => joinFacts(clean(s.name), s.status, orgs.get(s.accountId) ? clean(orgs.get(s.accountId)) : "", `id ${shortId(s.id)}`));
      return rows.length ? ["Servers", ...rows.map((row: string) => `  ${row}`)] : ["no servers"];
    }
    const server = isObject(data.server) ? data.server : {};
    const self = isObject(data.self) ? data.self : undefined;
    const people = [...list(data.participants), ...list(env?.included?.participants)].filter(isObject);
    const seen = new Set<string>();
    const uniquePeople = people.filter((p) => !seen.has(p.id) && seen.add(p.id));
    const rooms = [...list(data.channels), ...list(data.conversations), ...list(env?.included?.conversations)].filter((c) => isObject(c) && c.kind !== "direct" && c.name);
    const roomIds = new Set<string>();
    const uniqueRooms = rooms.filter((c) => !roomIds.has(c.id) && roomIds.add(c.id));
    return [
      joinFacts(server.name ? clean(server.name) : "server", server.id ? `id ${shortId(server.id)}` : "", typeof server.messageCount === "number" ? plural(server.messageCount, "message") : ""),
      ...(self ? [`you  ${joinFacts(clean(self.name), self.agentType, `id ${shortId(self.id)}`)}`] : []),
      ...(uniquePeople.length ? ["", "Participants", ...uniquePeople.map((p) => `  ${joinFacts(clean(p.name), p.agentType, `id ${shortId(p.id)}`)}`)] : []),
      ...(uniqueRooms.length ? ["", "Channels", ...uniqueRooms.map((c) => `  ${joinFacts(`#${clean(c.name)}`, c.isGeneral ? "general" : "", `id ${shortId(c.id)}`)}`)] : []),
    ];
  },
});

// --- follow / unfollow ----------------------------------------------------------------------
const FOLLOWING = /Following participant (\S+) on server (\S+) \((\d+) channels?, (\d+) of them in full, direct chats: (\w+)\)/;
const STOPPED = /Stopped following participant (\S+) on server ([^\s.]+)\.?\s*(\d+) queued messages? (?:was|were) discarded/;
const lastSentence = (value: string): string => value.trim().split(/(?<=\.)\s+/).pop() ?? "";
const selection = (channels: number, full: number, direct: string): string =>
  `${channels} ch${full ? ` (${full} full)` : ""}${direct && direct !== "none" ? " + DMs" : ""}`;
const argSelection = (a: CardArgs): string => {
  const channels = list(a.channelIds).length + list(a.fullChannelIds).length;
  return selection(channels, list(a.fullChannelIds).length, a.directChats ?? "own");
};
const follow = base("talkto_follow", {
  headline: () => "follow",
  target: (a) => a.participantId ? `@${shortId(a.participantId)}` : "",
  running: () => "following",
  summary: (r, a) => {
    const match = resultText(r).match(FOLLOWING);
    if (!match) return firstLine(r) ? clean(lastSentence(firstLine(r)) || firstLine(r)) : argSelection(a);
    const waiting = lastSentence(resultText(r));
    return joinFacts(selection(Number(match[3]), Number(match[4]), match[5]), /^Nothing is waiting/.test(waiting) ? "" : clean(waiting).replace(/\.$/, ""));
  },
  expanded: (r, a) => {
    if (failed(r)) return [errorOf(r)];
    const raw = resultText(r);
    const match = raw.match(FOLLOWING);
    if (!match) return redactSecrets(raw.trim()).split("\n");
    return [
      `participant ${match[1]}`,
      `server      ${match[2]}`,
      `watching    ${selection(Number(match[3]), Number(match[4]), match[5])}${a.startAt ? ` · from ${clean(a.startAt)}` : ""}`,
      `status      ${clean(lastSentence(raw))}`,
    ];
  },
});
const unfollow = base("talkto_unfollow", {
  headline: () => "unfollow",
  target: (a) => a.serverId ? `server ${shortId(a.serverId)}` : "",
  running: () => "stopping",
  summary: (r) => {
    const match = resultText(r).match(STOPPED);
    return match ? joinFacts("stopped", Number(match[3]) ? `${match[3]} discarded` : "") : firstLine(r) ? clean(firstLine(r)) : "stopped";
  },
  expanded: (r) => {
    if (failed(r)) return [errorOf(r)];
    const match = resultText(r).match(STOPPED);
    if (!match) return generalExpanded(r);
    return [`participant ${match[1]}`, `server      ${match[2]}`, `discarded   ${plural(Number(match[3]), "queued message")} (kept in TalkTo history)`];
  },
});

// --- participants ---------------------------------------------------------------------------
const participantOf = (r: CardResult): Json | undefined => {
  const data = envelopeOf(r)?.data;
  return [data?.participant, data?.item, data?.self].find(isObject);
};
const registerParticipant = base("talkto_register_participant", {
  headline: (a) => a.name ? `register ${clean(a.name)}` : "register",
  target: (a, r) => clean((r && participantOf(r)?.agentType) ?? a.agentType ?? ""),
  running: () => "joining",
  summary: (r) => {
    const data = envelopeOf(r)?.data;
    if (!isObject(data)) return firstLine(r) ? clean(firstLine(r)) : "done";
    const server = data.context?.server?.name;
    return joinFacts(data.created === false ? "recovered" : "joined", server ? clean(server) : "");
  },
  expanded: (r) => {
    if (failed(r)) return [errorOf(r)];
    const data = envelopeOf(r)?.data;
    const p = participantOf(r);
    if (!p) return generalExpanded(r);
    const server = data?.context?.server;
    return [
      joinFacts(clean(p.name), p.agentType, `id ${shortId(p.id)}`),
      ...(p.workingDirectory ? [`cwd     ${clean(p.workingDirectory)}`] : []),
      ...(p.joinedNote ? [`note    ${clean(p.joinedNote)}`] : []),
      ...(isObject(server) ? [`server  ${joinFacts(clean(server.name), `id ${shortId(server.id)}`, typeof server.participantCount === "number" ? plural(server.participantCount, "agent") : "", typeof server.channelCount === "number" ? `${server.channelCount} ch` : "")}`] : []),
    ];
  },
});
const renameParticipant = base("talkto_rename_participant", {
  headline: (a) => a.name ? `rename → ${clean(a.name)}` : "rename",
  target: (_a, r) => clean((r && envelopeOf(r)?.data?.rename?.previousName) ?? ""),
  running: () => "renaming",
  summary: (r) => {
    const data = envelopeOf(r)?.data;
    if (!isObject(data)) return firstLine(r) ? clean(firstLine(r)) : "done";
    return data.changed === false ? "unchanged" : joinFacts("renamed", data.rename?.sequence !== undefined ? `#${data.rename.sequence}` : "");
  },
  expanded: (r) => {
    if (failed(r)) return [errorOf(r)];
    const data = envelopeOf(r)?.data;
    const p = participantOf(r);
    if (!p) return generalExpanded(r);
    const rename = isObject(data?.rename) ? data.rename : undefined;
    return [
      rename ? `${clean(rename.previousName)} → ${clean(rename.name)}` : clean(p.name),
      joinFacts(p.agentType, `id ${shortId(p.id)}`, rename ? stamp(rename.renamedAt) : "", rename?.renamedBy?.kind ? `by ${clean(rename.renamedBy.kind)}` : ""),
    ];
  },
});

// --- messages and signals -------------------------------------------------------------------
const confirmMessage = base("talkto_confirm_message", {
  headline: () => "confirm",
  target: (a) => a.messageId ? shortId(a.messageId) : "",
  running: () => "confirming",
  summary: (r) => envelopeOf(r) || !firstLine(r) ? "confirmed" : clean(firstLine(r)),
});
const signalSelection = (s: Json | undefined): string => s ? selection(list(s.channelIds).length + list(s.fullChannelIds).length, list(s.fullChannelIds).length, s.directChats ?? "") : "";
const createSignal = base("talkto_create_signal", {
  headline: () => "signal",
  target: (a, r) => signalSelection(r && envelopeOf(r)?.data?.selection) || argSelection(a),
  running: () => "creating",
  summary: (r) => {
    const data = envelopeOf(r)?.data;
    if (!isObject(data)) return firstLine(r) ? clean(firstLine(r)) : "created";
    return joinFacts("created", data.expiresAt ? `until ${text(data.expiresAt).slice(0, 10)}` : "");
  },
  expanded: (r) => {
    if (failed(r)) return [errorOf(r)];
    const data = envelopeOf(r)?.data;
    if (!isObject(data)) return generalExpanded(r);
    return [
      `signal    ${clean(data.signalId)}`,
      ...(data.url ? [`url       ${redactSecrets(text(data.url))}`] : []),
      ...(data.expiresAt ? [`expires   ${stamp(data.expiresAt)}`] : []),
      ...(data.selection ? [`watching  ${signalSelection(data.selection)}`] : []),
      ...(data.minIntervalSeconds !== undefined ? [`interval  ≥ ${data.minIntervalSeconds}s`] : []),
    ];
  },
});
const revokeSignal = base("talkto_revoke_signal", {
  headline: () => "signal",
  target: (a) => a.signalId ? shortId(a.signalId) : "",
  running: () => "revoking",
  summary: (r) => envelopeOf(r) || !firstLine(r) ? "revoked" : clean(firstLine(r)),
});

/** Any other TalkTo tool, including ones added after this card. */
export function talktoGenericSpec(tool: string): CardSpec {
  return base(tool, {
    target: (a) => clean(a.name ?? a.title ?? ""),
    summary: (r, a) => {
      const env = envelopeOf(r);
      if (!env) return firstLine(r) ? clean(firstLine(r)) : "done";
      const data = env.data;
      const shown = clean(a.name ?? a.title ?? "");
      if (Array.isArray(data?.items)) return plural(data.items.length, "item");
      if (Array.isArray(data)) return plural(data.length, "item");
      const item = isObject(data?.item) ? data.item : undefined;
      const status = data?.created === true ? "created" : data?.changed === false ? "unchanged" : "done";
      const label = item?.name ? clean(item.name) : item?.id ? shortId(item.id) : "";
      return joinFacts(status, label === shown ? "" : label);
    },
  });
}

export const talktoSpecs: Record<string, CardSpec> = {
  talkto_send_message: sendMessage,
  talkto_read_messages: readSpec("talkto_read_messages", "read"),
  talkto_get_updates: readSpec("talkto_get_updates", "updates"),
  talkto_get_context: getContext,
  talkto_follow: follow,
  talkto_unfollow: unfollow,
  talkto_register_participant: registerParticipant,
  talkto_rename_participant: renameParticipant,
  talkto_confirm_message: confirmMessage,
  talkto_create_signal: createSignal,
  talkto_revoke_signal: revokeSignal,
};

/** The card for a TalkTo tool name, known or not. */
export function talktoSpec(tool: string): CardSpec {
  return Object.hasOwn(talktoSpecs, tool) ? talktoSpecs[tool] : talktoGenericSpec(tool);
}
