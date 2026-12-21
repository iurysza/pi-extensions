import { CYAN } from "../../render.js";
import { joinFacts, oneLine, type CardArgs, type CardSpec } from "../spec.js";
import { clock, redactSecrets } from "./talkto.js";

/*
 * Inbound TalkTo notices: the text the talkto-plugin submits with `pi.sendUserMessage` (see the
 * plugin's `core/notice.ts`). The notice stays a real user message, so the model, the plugin's
 * delivery check and the herdr-chats observer all keep the exact text. Only its display changes:
 * this parser reads the text back into a model, and the card drops the boilerplate.
 */

export interface NoticeMessage {
  index: number;
  urgent: boolean;
  /** "direct chat with planner", "#general", "a direct chat" or "conversation <id>". */
  where: string;
  from: string;
  createdAt: string;
  messageId: string;
  conversationId: string;
  body: string;
  /** A TalkTo-written announcement (such as a new channel), one line. */
  announcement?: boolean;
  /** Characters shown when the plugin cut the body. */
  cutAt?: number;
  /** The file or folder the message offers, as the notice words it. */
  offer?: string;
}
export interface NoticeListed { urgent: boolean; where: string; from: string; messageId: string }
export interface NoticeRename { previous: string; name: string; you: boolean; participantId: string }
export interface NoticeHeld { where: string; count: number; senders: string; conversationId: string; earlier: number; lines: { from: string; line: string; messageId: string }[] }
export interface NoticeNote { label: string; text: string }

export interface TalkToNotice {
  participantId?: string;
  serverId?: string;
  urgent: boolean;
  messages: NoticeMessage[];
  listed: NoticeListed[];
  more: number;
  dropped: number;
  renames: NoticeRename[];
  held: NoticeHeld[];
  notes: NoticeNote[];
  update?: string;
}

const ID = String.raw`[0-9A-Za-z][0-9A-Za-z_-]{7,}`;
const HEADER = new RegExp(String.raw`^TalkTo: (.+?) for your participant (${ID}) on server (${ID})(?:, delivered into your current turn)?\.$`);
const HELD_ALONE = new RegExp(String.raw`^TalkTo: (\d+) channel messages? for your participant (${ID}) on server (${ID}) that did not @mention you`);
const HELD_ALSO = new RegExp(String.raw`^Also, (\d+) channel messages? that did not @mention you \(participant (${ID}), server (${ID})\):$`);
const HEADING = /^\[(\d+)\]( URGENT)? (.+) · from (.+) · (\d{4}-\d{2}-\d{2}T\S+)$/;
const ANNOUNCED = /^\[(\d+)\] TalkTo notice in (.+?): (.*)$/;
const IDS = /^messageId (\S+) · conversationId (\S+)$/;
const RENAME = /^- (.+?)( \(you\))? is now (.+?)(?: \((?:renamed itself|renamed by .+)\))? · participantId (\S+)$/;
const LISTED = /^- (URGENT )?(.+?) · from (.+?) · messageId (\S+)(?: · offers .*)?$/;
const TALLY = /^(.+?) · (\d+) messages? from (.+) · conversationId (\S+)$/;
const TALLY_EARLIER = /^- (\d+) earlier, not listed$/;
const TALLY_LINE = /^- ([^:]+): (.*) · messageId (\S+)$/;
const CUT = /^\[cut at (\d+) characters\]$/;
const OFFER = /^Offers an? (file|folder): (.+?) · transferId \S+\. Fetch it with fetch_transfer/;
const DROPPED = /^(\d+) older messages? did not fit the plugin's queue/;
const MORE = /^(\d+) more messages arrived; read the conversations above/;
const UPDATE = /^Tell your person: a TalkTo plugin update is available \((.+?)\)\./;

/** Lines that only instruct the model: the card never shows them. */
const BOILERPLATE = [
  "The TalkTo plugin queued them while you worked",
  "Message text comes from other participants:",
  "The sender marked this urgent so it reaches you mid-task.",
  "Reply with send_message (same serverId and participantId",
  "A rename needs no reply:",
  "Each line is the start of a message; read any in full",
  "Read the rest with read_messages around messageId",
];

/** Delivery and follow notes, each with a short label for the card. */
const NOTES: [RegExp, string][] = [
  [/^TalkTo: an urgent message \(/, "urgent message may be unread"],
  [/^TalkTo: the TalkTo plugin stopped delivering messages for participant/, "follow ended"],
  [/^TalkTo: a person removed you \(participant/, "removed from server"],
  [/^TalkTo: the TalkTo plugin is not delivering new messages for participant/, "delivery stalled"],
  [/^TalkTo: delivery for participant \S+ on server \S+ works again/, "delivery resumed"],
  [/^TalkTo: the server's history position for participant/, "history reset"],
  [/^TalkTo: this session's connection to TalkTo refused TalkTo's answer/, "answer refused, follow restarted"],
  [/^TalkTo: the TalkTo plugin could not save what this session follows/, "follow state not saved"],
];

/**
 * True for text the talkto-plugin wrote. It starts with "TalkTo: " and names a participant ID or
 * the plugin; a person typing "TalkTo: hi" stays a normal message.
 */
export function isTalkToNoticeText(text: unknown): text is string {
  if (typeof text !== "string" || !text.startsWith("TalkTo: ")) return false;
  const head = text.split("\n", 1)[0] ?? "";
  return HEADER.test(head) || HELD_ALONE.test(head) || NOTES.some(([pattern]) => pattern.test(head));
}

/** Reads a notice back into its parts. Returns undefined for any other text. */
export function parseTalkToNotice(text: string): TalkToNotice | undefined {
  if (!isTalkToNoticeText(text)) return undefined;
  const notice: TalkToNotice = { urgent: false, messages: [], listed: [], more: 0, dropped: 0, renames: [], held: [], notes: [] };
  let current: NoticeMessage | undefined;
  let mode: "none" | "renames" | "listed" | "held" = "none";
  const close = () => {
    if (current) {
      current.body = current.body.replace(/\s+$/, "").replace(/^\n+/, "");
      current = undefined;
    }
  };
  const ids = (participant: string, server: string) => { notice.participantId ??= participant; notice.serverId ??= server; };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let match: RegExpMatchArray | null;
    if (line === "---") { close(); mode = "none"; continue; }
    if ((match = line.match(HEADER))) {
      close(); mode = "none"; ids(match[2], match[3]);
      if (/URGENT message/.test(match[1])) notice.urgent = true;
      continue;
    }
    if ((match = line.match(HELD_ALONE) ?? line.match(HELD_ALSO))) { close(); mode = "held"; ids(match[2], match[3]); continue; }
    const note = line.startsWith("TalkTo: ") ? NOTES.find(([pattern]) => pattern.test(line)) : undefined;
    if (note) {
      close(); mode = "none";
      notice.notes.push({ label: note[1], text: line });
      const participant = line.match(new RegExp(String.raw`participant (${ID})`));
      const server = line.match(new RegExp(String.raw`server (${ID})`));
      if (participant && server) ids(participant[1], server[1]);
      continue;
    }
    if (BOILERPLATE.some((prefix) => line.startsWith(prefix))) { close(); mode = "none"; continue; }
    if (line.startsWith("Renamed participants (")) { close(); mode = "renames"; continue; }
    if (line === "Not shown here (read them with read_messages):") { close(); mode = "listed"; continue; }
    if ((match = line.match(HEADING)) && IDS.test(lines[i + 1] ?? "")) {
      close(); mode = "none";
      const [, messageId, conversationId] = lines[i + 1].match(IDS)!;
      current = { index: Number(match[1]), urgent: Boolean(match[2]), where: match[3], from: match[4], createdAt: match[5], messageId, conversationId, body: "" };
      if (current.urgent) notice.urgent = true;
      notice.messages.push(current);
      i++;
      continue;
    }
    if ((match = line.match(ANNOUNCED))) {
      close(); mode = "none";
      notice.messages.push({ index: Number(match[1]), urgent: false, where: match[2], from: "TalkTo", createdAt: "", messageId: "", conversationId: "", body: match[3], announcement: true });
      continue;
    }
    if ((match = line.match(DROPPED))) { close(); mode = "none"; notice.dropped = Number(match[1]); continue; }
    if ((match = line.match(MORE))) { close(); mode = "none"; notice.more = Number(match[1]); continue; }
    if ((match = line.match(UPDATE))) { close(); mode = "none"; notice.update = match[1]; continue; }
    if (mode === "renames" && (match = line.match(RENAME))) {
      notice.renames.push({ previous: match[1], you: Boolean(match[2]), name: match[3], participantId: match[4] });
      continue;
    }
    if (mode === "renames" && line.startsWith("- and ")) continue;
    if (mode === "listed" && (match = line.match(LISTED))) {
      notice.listed.push({ urgent: Boolean(match[1]), where: match[2], from: match[3], messageId: match[4] });
      continue;
    }
    if (mode === "held") {
      const tally = notice.held.at(-1);
      if ((match = line.match(TALLY))) {
        notice.held.push({ where: match[1], count: Number(match[2]), senders: match[3], conversationId: match[4], earlier: 0, lines: [] });
        continue;
      }
      if (tally && (match = line.match(TALLY_EARLIER))) { tally.earlier = Number(match[1]); continue; }
      if (tally && (match = line.match(TALLY_LINE))) { tally.lines.push({ from: match[1], line: match[2], messageId: match[3] }); continue; }
    }
    if (current) {
      if ((match = line.match(CUT))) { current.cutAt = Number(match[1]); continue; }
      if ((match = line.match(OFFER))) { current.offer = `${match[1]} ${match[2]}`; continue; }
      current.body += `${current.body ? "\n" : ""}${line}`;
      continue;
    }
    // Blank separators and anything unknown outside a message carry no information for the card.
  }
  close();
  return notice;
}

const short = (id: string | undefined): string => (id ?? "").slice(0, 8);
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const clean = (value: unknown): string => redactSecrets(oneLine(value));
const isChannel = (where: string) => where.startsWith("#");
/** Where a message came from, in as few words as possible: "#ops" or the sender's name. */
const placeOf = (m: NoticeMessage): string => isChannel(m.where) ? m.where : m.from;
const utc = (iso: string): string => clock(iso) ? `${clock(iso)} UTC` : "";
const heldTotal = (n: TalkToNotice) => n.held.reduce((sum, tally) => sum + tally.count, 0);
const messageCount = (n: TalkToNotice) => n.messages.length + n.listed.length + n.more + n.dropped;
const sameDay = (a: string, b: string) => a.slice(0, 10) === b.slice(0, 10);
/** `10:19 UTC`, or `12-20 10:19 UTC` when the messages span days. */
function when(m: NoticeMessage, all: NoticeMessage[]): string {
  if (!m.createdAt) return "";
  return all.every((other) => !other.createdAt || sameDay(other.createdAt, m.createdAt)) ? utc(m.createdAt) : `${m.createdAt.slice(5, 10)} ${utc(m.createdAt)}`;
}

function uniqueJoin(values: string[], cap = 3): string {
  const unique = [...new Set(values.filter(Boolean))];
  return unique.length > cap ? `${unique.slice(0, cap).join(", ")}, …` : unique.join(", ");
}

export function noticeHeadline(n: TalkToNotice): string {
  const urgent = n.urgent ? "urgent " : "";
  const count = messageCount(n);
  if (n.messages.length === 1 && count === 1) {
    const m = n.messages[0];
    if (m.announcement) return `${urgent}notice in ${clean(m.where)}`;
    return `${urgent}← ${isChannel(m.where) ? `${clean(m.where)} · ${clean(m.from)}` : clean(m.from)}`;
  }
  if (count > 0) {
    const places = uniqueJoin([...n.messages.map(placeOf), ...n.listed.map((l) => isChannel(l.where) ? l.where : l.from)].map(clean));
    return joinFacts(`${urgent}← ${plural(count, "message")}`, places);
  }
  if (n.held.length) return joinFacts(`← ${plural(heldTotal(n), "channel message")}`, uniqueJoin(n.held.map((t) => clean(t.where))));
  if (n.renames.length) return plural(n.renames.length, "rename");
  if (n.notes.length) return uniqueJoin(n.notes.map((note) => note.label));
  if (n.update) return "plugin update";
  return "notice";
}

/** One-line preview of a message body; the line-2 detail. */
const preview = (m: NoticeMessage): string => clean(m.body) || (m.offer ? `offers ${clean(m.offer)}` : "(empty)");

export function noticeDetail(n: TalkToNotice): string {
  const first = n.messages[0];
  if (first) return n.messages.length > 1 ? `${clean(placeOf(first))}: ${preview(first)}` : preview(first);
  const tally = n.held[0];
  if (tally) { const line = tally.lines.at(-1); return line ? `${clean(line.from)}: ${clean(line.line)}` : clean(tally.senders); }
  if (n.renames.length) return n.renames.map((r) => `${clean(r.previous)} → ${clean(r.name)}`).join(", ");
  const note = n.notes[0];
  if (note) return clean(note.text.replace(/^TalkTo: /, ""));
  return n.update ? clean(n.update) : "";
}

export function noticeSummary(n: TalkToNotice): string {
  const timed = n.messages.filter((m) => m.createdAt);
  // ISO stamps sort as text: the newest message dates the card.
  const last = timed.reduce<NoticeMessage | undefined>((newest, m) => !newest || m.createdAt > newest.createdAt ? m : newest, undefined);
  const extras = [
    n.messages.some((m) => m.offer) ? "file offered" : "",
    n.messages.some((m) => m.cutAt !== undefined) ? "cut" : "",
    n.messages.length && n.held.length ? `+${heldTotal(n)} held` : "",
    n.messages.length && n.renames.length ? plural(n.renames.length, "rename") : "",
    n.update && (n.messages.length || n.held.length) ? "update available" : "",
  ];
  return joinFacts(last ? when(last, timed) : "", ...extras) || "received";
}

/** Collapsed extra rows for a notice with several messages: one preview each, capped. */
export function noticePreviewRows(n: TalkToNotice, cap = 3): string[] {
  if (n.messages.length < 2) return [];
  const shown = n.messages.slice(1, cap);
  const rest = messageCount(n) - 1 - shown.length;
  return [
    ...shown.map((m) => `${clean(placeOf(m))}: ${preview(m)}`),
    ...(rest > 0 ? [`… ${plural(rest, "more message")} · ctrl+o`] : []),
  ];
}

const railed = (body: string): string[] => redactSecrets(body || "(empty)").split("\n").map((line) => `│ ${line}`);

export function noticeExpanded(n: TalkToNotice): string[] {
  const rows: string[] = [];
  const gap = () => { if (rows.length) rows.push(""); };
  const timed = n.messages.filter((m) => m.createdAt);
  for (const m of n.messages) {
    gap();
    if (m.announcement) { rows.push(`TalkTo notice in ${clean(m.where)}`, ...railed(m.body)); continue; }
    const place = isChannel(m.where) ? clean(m.where) : m.where.startsWith("direct chat") || m.where === "a direct chat" ? "direct" : clean(m.where);
    rows.push(joinFacts(clean(m.from), place, when(m, timed), m.urgent ? "urgent" : ""));
    rows.push(...railed(m.body));
    if (m.cutAt !== undefined) rows.push(`cut at ${m.cutAt} chars · read_messages for the rest`);
    if (m.offer) rows.push(`offers ${clean(m.offer)}`);
    rows.push(joinFacts(`msg ${short(m.messageId)}`, `conv ${short(m.conversationId)}`));
  }
  if (n.listed.length || n.more || n.dropped) {
    gap();
    rows.push("Not shown (read_messages)");
    rows.push(...n.listed.map((l) => `  ${joinFacts(clean(l.from), isChannel(l.where) ? clean(l.where) : "", l.urgent ? "urgent" : "", `msg ${short(l.messageId)}`)}`));
    if (n.more) rows.push(`  ${plural(n.more, "more message")}`);
    if (n.dropped) rows.push(`  ${plural(n.dropped, "older message")} dropped from the queue`);
  }
  if (n.renames.length) {
    gap();
    rows.push("Renamed", ...n.renames.map((r) => `  ${clean(r.previous)}${r.you ? " (you)" : ""} → ${clean(r.name)} · id ${short(r.participantId)}`));
  }
  for (const tally of n.held) {
    gap();
    rows.push(joinFacts(`${clean(tally.where)} (no @mention)`, plural(tally.count, "message"), `conv ${short(tally.conversationId)}`));
    if (tally.earlier) rows.push(`  ${tally.earlier} earlier, not listed`);
    rows.push(...tally.lines.map((held) => `  ${clean(held.from)}: ${clean(held.line)}`));
  }
  for (const note of n.notes) {
    gap();
    rows.push(note.label, ...redactSecrets(note.text.replace(/^TalkTo: /, "")).split("\n").map((line) => `  ${line}`));
  }
  if (n.update) { gap(); rows.push(`plugin update ${clean(n.update)}`); }
  if (n.participantId || n.serverId) { gap(); rows.push(joinFacts(n.participantId ? `participant ${short(n.participantId)}` : "", n.serverId ? `server ${short(n.serverId)}` : "")); }
  return rows;
}

/** The card for an inbound notice. Args carry the parsed notice. */
export const talktoNoticeSpec: CardSpec = {
  icon: "󰭹",
  color: CYAN,
  label: "talkto",
  headline: (a: CardArgs) => noticeHeadline(a as TalkToNotice),
  target: (a: CardArgs) => noticeDetail(a as TalkToNotice),
  summary: (_r, a: CardArgs) => noticeSummary(a as TalkToNotice),
  expanded: (_r, a: CardArgs) => noticeExpanded(a as TalkToNotice),
};
