import { DIM, RESET } from "../../render.js";
import { basename, joinFacts, oneLine, type CardArgs, type CardSpec } from "../spec.js";
import { agentLabel, agentName } from "../../../../shared/agent-names.js";
import { parseIncomingHc } from "./herdr.js";

/*
 * Incoming Plannotator text, read back into a model so the card can drop the boilerplate.
 *
 * Three shapes reach a Pi session (formats from @plannotator/pi-extension `generated/inbox/connection.ts`
 * `inboxWakeText`, `generated/plannotator-tool.ts` `plannotatorDecisionHeading` and `generated/prompts.ts`):
 * - Inbox wakes: `Plannotator Inbox: <subject> (<id>)`, an instruction line, `[Thread …]` facts, the
 *   person's words, then fixed closing lines.
 * - Decisions: `Plannotator: <subject> (<session>) — <outcome>.`, optional `Target:` lines, then feedback.
 * - Bare feedback markdown (`# File Feedback`, `# Code Review`, …), which Herdr's file browser
 *   delivers wrapped in `<hc from="…">…</hc>` after `plannotator annotate|review --json`.
 *
 * Inbox wakes and decisions stay real user messages (the Inbox confirms delivery by matching the
 * first line in `message_start`); only the `<hc>`-wrapped form becomes a custom message.
 */

export const PLANNOTATOR_INCOMING_MSG_TYPE = "plannotator-incoming";

export type PlannotatorIncomingKind = "inbox" | "decision" | "feedback";

export interface PlannotatorAnswer {
  number: number;
  prompt: string;
  answer: string;
  note?: string;
  skipped?: boolean;
}

export interface PlannotatorComment {
  /** Where the comment points: a quote, a line, a file or "general". */
  on: string;
  comment: string;
}

export interface PlannotatorIncoming {
  kind: PlannotatorIncomingKind;
  /** Inbox: reply, message, new thread, re-ask, tagged, added, handoff, handed away, reaction, follow-up, tidy. */
  event: string;
  subject: string;
  /** Reply id (`msg_…`) or review session id (`pn-…`). */
  id?: string;
  outcome?: string;
  title?: string;
  target?: string;
  threadId?: string;
  threadFacts?: string;
  replyingTo?: string;
  reaction?: string;
  checklist?: string;
  remote?: boolean;
  answers: PlannotatorAnswer[];
  unanswered: string[];
  comments: PlannotatorComment[];
  feedbackCount?: number;
  attachments: string[];
  /** The person's own words that are neither answers nor comments. */
  words: string[];
  /** The text with the boilerplate removed, for the expanded view. */
  body: string[];
  /** Set when the text arrived inside `<hc from="…">`. */
  via?: { fromAddress: string; fromName: string };
}

const FEEDBACK_TITLES = [
  "Plan Feedback", "File Feedback", "Folder Document Feedback", "Folder Feedback", "Message Feedback",
  "Linked Document Feedback", "Message Annotations", "Markdown Annotations", "Annotation Feedback",
  "Code Review", "Code Review Feedback", "Code Review — Approved with Notes", "Approved with Notes",
  "Multi-PR Review", "PR Description Feedback", "PR Comment Feedback",
];
const FEEDBACK_TITLE = new RegExp(`^# (${FEEDBACK_TITLES.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\s*$`);
const INBOX_HEAD = /^Plannotator Inbox: (.*) \(([^()\s]+)\)\s*$/;
const DECISION_HEAD = /^Plannotator: (.+?)(?: \(([^()\s]+)\))? — (.+?)\.?\s*$/;

/** Second-line and fact lines of a wake: never the person's words. */
const META_LINE = [
  /^This is a user reply from Plannotator Inbox\./,
  /^The person (wrote to you|started a new thread|asked, from the Plannotator Inbox|tagged you|added you|handed (you|this thread))/,
  /^The person's (reply|message) above \(/,
  /^The person reacted /,
  /^This reply (was written to another|also tags)/,
  /^This continues a thread/,
  /^(This question|This action item|These questions|These action items|These questions and action items) (was|were) asked by another/,
  /^Name this thread in your reply:/,
  /^Another session \(.*\) had this thread before/,
  /^The thread belongs to another session/,
  /^The thread's owner is /,
  /^\[Thread msg_/,
  /^\[thread msg_/,
  /^\[Replying to your message/,
  /^You joined the person's Plannotator Inbox/,
  /^Other agents may be working in this folder\./,
];
/** Whole paragraphs Plannotator appends for the agent. */
const BOILER_PARAGRAPH = [
  /^\[for context: read_thread/,
  /^\(They sent this from another device over Tailscale/,
  /^An answer that asks something back or thinks out loud is not a pick/,
  /^If these answers start work with several steps, start a checklist/,
  /^Your checklist here: /,
  /^Another agent works in this thread too\./,
  /^\[thread msg_[^\]]*\]$/,
  /^The following feedback (is on|spans) /,
  /^This feedback applies to the earlier assistant response/,
  /^Please address the (annotation|review)? ?feedback above\./,
  /^Treat the findings above as unverified review input\./,
  /^Do not revise or reopen the (artifact|reviewed changes) solely/,
  /^The (artifact|changes) (is|are) approved\. The notes below are non-blocking/,
  /^Code review completed — the changes are approved\./,
  /^The user approved your plan but added the following notes/,
  /^Proceed with implementation, incorporating these notes/,
  /^You MUST revise the plan to address ALL of the feedback below/,
  /^Rules:\n/,
  /^Revise the plan so each answered question becomes a decision/,
  /^Their rules changed since this session started\./,
  /^You joined the person's Plannotator Inbox/,
  /^Other agents may be working in this folder\./,
];
const COUNT_LINE = /^(Answered \d+ questions?\.|Skipped \d+ questions?\.|Answered \d+ questions?(?: and skipped \d+)?\.|\d+ of \d+ questions? answered\.)$/;
const REVIEWED_LINE = /^I've reviewed this .* and have (\d+) pieces? of feedback:$/;

const clean = (value: string): string => oneLine(value);
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const cut = (value: string, max: number) => {
  const chars = [...value];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : value;
};

/** The `<hc from>` wrapper, when the payload inside it is Plannotator's. */
function unwrap(text: string): { inner: string; via?: PlannotatorIncoming["via"] } {
  const hc = parseIncomingHc(text);
  if (!hc) return { inner: text };
  return { inner: hc.body, via: { fromAddress: hc.fromAddress, fromName: hc.fromName } };
}

function firstContentLine(text: string): string {
  return text.replace(/^\s+/, "").split("\n", 1)[0]?.trimEnd() ?? "";
}

function headKind(text: string): PlannotatorIncomingKind | undefined {
  const first = firstContentLine(text);
  if (INBOX_HEAD.test(first)) return "inbox";
  if (/^Plannotator: /.test(first) && / — /.test(first) && DECISION_HEAD.test(first)) return "decision";
  if (FEEDBACK_TITLE.test(first)) return "feedback";
  return undefined;
}

/** True for every Plannotator payload this card draws, bare or inside `<hc>`. */
export function isPlannotatorIncomingText(text: unknown): text is string {
  if (typeof text !== "string") return false;
  return headKind(unwrap(text).inner) !== undefined;
}

function inboxEvent(line2: string, hasHeader: boolean): string {
  if (!hasHeader) return "tidy";
  if (/^The person reacted /.test(line2)) return "reaction";
  if (/^The person handed this thread to another session/.test(line2)) return "handed away";
  if (/^The person handed you this/.test(line2)) return "handoff";
  if (/^The person added you/.test(line2)) return "added";
  if (/^The person tagged you/.test(line2)) return "tagged";
  if (/^The person asked, from the Plannotator Inbox, for the open/.test(line2)) return "re-ask";
  if (/^The person started a new thread/.test(line2)) return "new thread";
  if (/^The person wrote to you/.test(line2)) return "message";
  if (/^The person's (reply|message) above/.test(line2)) return "follow-up";
  return "reply";
}

/** Fenced blocks stay one paragraph even with blank lines inside. */
function paragraphs(text: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const marker = /^(`{3,}|~{3,})/.exec(line.trimStart())?.[1];
    if (fence) {
      current.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      continue;
    }
    if (marker) { fence = marker; current.push(line); continue; }
    if (line.trim() === "") { if (current.length) out.push(current.join("\n")); current = []; continue; }
    current.push(line);
  }
  if (current.length) out.push(current.join("\n"));
  return out;
}

/** Long fenced excerpts of the agent's own messages shrink to a few lines in the expanded view. */
function shrinkFences(lines: string[], keep = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const marker = /^(`{3,}|~{3,})/.exec(lines[i].trimStart())?.[1];
    if (!marker) { out.push(lines[i]); continue; }
    let end = i + 1;
    while (end < lines.length && lines[end].trim() !== marker) end++;
    const inner = lines.slice(i + 1, end);
    if (inner.length <= keep + 2) { out.push(...lines.slice(i, end + 1)); i = end; continue; }
    out.push(lines[i], ...inner.slice(0, keep), `… ${plural(inner.length - keep, "more line")}`, lines[end] ?? marker);
    i = end;
  }
  return out;
}

function parseAnswers(lines: string[]): { answers: PlannotatorAnswer[]; unanswered: string[]; used: Set<number> } {
  const answers: PlannotatorAnswer[] = [];
  const unanswered: string[] = [];
  const used = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const q = /^#{2,4} Q(\d+)\. (.*?)(?: \(line \d+\))?$/.exec(lines[i]);
    if (q) {
      used.add(i);
      const entry: PlannotatorAnswer = { number: Number(q[1]), prompt: q[2].trim(), answer: "" };
      const picks: string[] = [];
      let j = i + 1;
      for (; j < lines.length && !/^#{1,4} /.test(lines[j]) && lines[j].trim() !== ""; j++) {
        const line = lines[j];
        used.add(j);
        const single = /^Answer(?: \(your recommendation\))?(?: \(already settled in the document\))?: (.+)$/.exec(line);
        if (single) { picks.push(single[1]); continue; }
        if (/^Answer.*:$/.test(line)) continue;
        if (/^Skipped( by the person)?$/.test(line)) { entry.skipped = true; continue; }
        const note = /^Note: (.+)$/.exec(line);
        if (note) { entry.note = note[1]; continue; }
        if (/^Note:$/.test(line)) { entry.note = ""; continue; }
        const quoted = /^> ?(.*)$/.exec(line);
        if (quoted) { if (entry.note !== undefined) entry.note = joinWords(entry.note, quoted[1]); else picks.push(quoted[1]); continue; }
        const listed = /^- (.+)$/.exec(line);
        if (listed) { picks.push(listed[1]); continue; }
        picks.push(line);
      }
      entry.answer = picks.join(" · ") || (entry.skipped ? "skipped" : "");
      answers.push(entry);
      i = j - 1;
      continue;
    }
    if (/^#{2,4} Unanswered$/.test(lines[i])) {
      used.add(i);
      let j = i + 1;
      for (; j < lines.length && /^- /.test(lines[j]); j++) { used.add(j); unanswered.push(lines[j].replace(/^- /, "").replace(/ \(line \d+\)$/, "")); }
      i = j - 1;
    }
  }
  return { answers, unanswered, used };
}

const joinWords = (a: string, b: string) => (a ? `${a} ${b}` : b).trim();

function parseComments(lines: string[]): PlannotatorComment[] {
  const comments: PlannotatorComment[] = [];
  let on: string | undefined;
  let quoteFromFence = false;
  let fenceLines: string[] | undefined;
  let fenceMarker = "";
  let text: string[] = [];
  const flush = () => {
    if (on !== undefined && text.length) comments.push({ on, comment: text.join(" ").replace(/\s+/g, " ").trim() });
    text = [];
  };
  for (const line of lines) {
    if (fenceLines) {
      if (line.trim() === fenceMarker) {
        if (quoteFromFence && on === "") on = clean(fenceLines.find((l) => l.trim()) ?? "");
        fenceLines = undefined;
        quoteFromFence = false;
      } else fenceLines.push(line);
      continue;
    }
    const fence = /^(`{3,}|~{3,})/.exec(line.trimStart())?.[1];
    if (fence) { fenceLines = []; fenceMarker = fence; continue; }
    const heading = /^#{2,4} (.*)$/.exec(line);
    if (heading) {
      flush();
      const h = heading[1];
      const numbered = /^(\d+)\. (?:\(line (\d+)\) )?(.*)$/.exec(h);
      const lineRef = /^Line (\d+(?:-\d+)?)(?: \((\w+)\))?/.exec(h);
      if (numbered) {
        const rest = numbered[3];
        const quoted = /^Feedback on: "(.*)"$/.exec(rest);
        if (quoted) on = `"${quoted[1]}"`;
        else if (/^Feedback on:$/.test(rest)) { on = ""; quoteFromFence = true; }
        else if (/^General feedback/.test(rest)) on = "general";
        else on = numbered[2] ? `line ${numbered[2]}: ${rest}` : rest;
        if (numbered[2] && quoted) on = `line ${numbered[2]} ${on}`;
      } else if (lineRef) on = `line ${lineRef[1]}${lineRef[2] ? ` (${lineRef[2]})` : ""}`;
      else if (/^(File Comment|Comment on the rendered Markdown|General|Global comments)/.test(h)) on = h.toLowerCase();
      else on = undefined;
      continue;
    }
    if (on === undefined) continue;
    const quote = /^> ?(.*)$/.exec(line);
    if (quote) { text.push(quote[1]); continue; }
    if (/^(In question \d+:|Feedback on:)/.test(line) && on === "") { on = clean(line); continue; }
    // Plannotator quotes every comment line; anything else (attachments, meta) is not the comment.
  }
  flush();
  return comments;
}

function findTarget(lines: string[]): string | undefined {
  for (const line of lines.slice(0, 12)) {
    const m = /^(?:Target|File|Folder|Document|URL|Path): (.+)$/.exec(line);
    if (m) return m[1].trim();
  }
  return undefined;
}

/** Parses any incoming Plannotator payload (bare or `<hc>`-wrapped); undefined for anything else. */
export function parsePlannotatorIncoming(text: unknown): PlannotatorIncoming | undefined {
  if (typeof text !== "string") return undefined;
  const { inner, via } = unwrap(text);
  const kind = headKind(inner);
  if (!kind) return undefined;
  const lines = inner.replace(/\r\n/g, "\n").replace(/^\s+/, "").split("\n");
  const first = lines[0].trimEnd();
  const model: PlannotatorIncoming = {
    kind, event: kind === "inbox" ? "reply" : kind === "decision" ? "decision" : "feedback", subject: "",
    answers: [], unanswered: [], comments: [], attachments: [], words: [], body: [], ...(via ? { via } : {}),
  };

  let rest: string;
  if (kind === "inbox") {
    const m = INBOX_HEAD.exec(first)!;
    model.subject = m[1].trim();
    model.id = m[2];
    let i = 1;
    const meta: string[] = [];
    for (; i < lines.length && lines[i].trim() !== ""; i++) {
      if (!META_LINE.some((re) => re.test(lines[i]))) break;
      meta.push(lines[i]);
    }
    model.event = inboxEvent(meta[0] ?? "", meta.length > 0);
    for (const line of meta) {
      const thread = /^\[Thread (msg_\w+)(?:: (.*))?\]$/.exec(line);
      if (thread) { model.threadId = thread[1]; if (thread[2]) model.threadFacts = threadFacts(thread[2]); continue; }
      const replying = /^\[Replying to your message from (.*?) \((msg_\w+)\)(?:: "(.*)"|, with (.*))?\]$/.exec(line);
      if (replying) { model.replyingTo = replying[3] ? `"${replying[3]}"` : `your message from ${replying[1]}`; continue; }
      const reacted = /^The person reacted (.+) to your message \((msg_\w+)\)\./.exec(line);
      if (reacted) model.reaction = reacted[1];
      const handedAway = /^The person handed this thread to another session \((.*?)\)/.exec(line);
      if (handedAway) model.target = handedAway[1];
      const from = /^Another session \((.*?)\) had this thread before|^The thread belongs to another session \((.*?)\)|^The thread's owner is (.*?)\. /.exec(line);
      if (from) model.target = from[1] ?? from[2] ?? from[3];
    }
    rest = lines.slice(i).join("\n");
    const lastThread = /\n\n\[thread (msg_\w+)\]\s*$/.exec(inner);
    if (lastThread) model.threadId ??= lastThread[1];
  } else if (kind === "decision") {
    const m = DECISION_HEAD.exec(first)!;
    model.subject = m[1].trim();
    model.id = m[2];
    model.outcome = m[3].trim();
    const count = /(\d+) comments?/.exec(model.outcome);
    if (count) model.feedbackCount = Number(count[1]);
    let i = 1;
    const targets: string[] = [];
    if (/^Targets?:/.test(lines[1] ?? "")) {
      const single = /^Target: (.+)$/.exec(lines[1]);
      if (single) { targets.push(single[1]); i = 2; } else { for (i = 2; i < lines.length && /^- /.test(lines[i]); i++) targets.push(lines[i].slice(2)); }
    }
    if (targets.length) model.target = targets.length > 1 ? `${targets[0]} +${targets.length - 1}` : targets[0];
    rest = lines.slice(i).join("\n");
  } else {
    rest = lines.join("\n");
  }

  // Paragraph pass: drop boilerplate, collect facts.
  const kept: string[] = [];
  for (const para of paragraphs(rest)) {
    const trimmed = para.trim();
    const checklist = /^Your checklist here: (.*?)\.(?: If you're still working on this, keep it current\.)?$/.exec(trimmed.split("\n")[0]);
    if (checklist) { model.checklist = checklist[1]; const after = trimmed.split("\n").slice(1).join("\n").trim(); if (after) kept.push(after); continue; }
    if (/^\(They sent this from another device over Tailscale/.test(trimmed)) { model.remote = true; continue; }
    if (BOILER_PARAGRAPH.some((re) => re.test(trimmed))) continue;
    if (/^(---|___+|______)$/.test(trimmed)) continue;
    kept.push(para);
  }

  const keptLines = kept.join("\n\n").split("\n");
  const titleLine = keptLines.find((l) => FEEDBACK_TITLE.test(l));
  if (titleLine) model.title = FEEDBACK_TITLE.exec(titleLine)![1];
  if (kind === "feedback") {
    model.subject = model.title ?? "Feedback";
    model.target = findTarget(keptLines);
  } else if (!model.target) model.target = findTarget(keptLines);

  const { answers, unanswered, used } = parseAnswers(keptLines);
  model.answers = answers;
  model.unanswered = unanswered;
  model.comments = parseComments(keptLines);
  let reviewed = 0;
  for (const line of keptLines) {
    const m = REVIEWED_LINE.exec(line);
    if (m) reviewed += Number(m[1]);
    const att = /^Attached: (.+?)(?: \((.*)\))?$/.exec(line);
    if (att) model.attachments.push(att[1]);
  }
  if (model.feedbackCount === undefined && (reviewed || model.comments.length)) model.feedbackCount = reviewed || model.comments.length;

  // The person's free words: the paragraphs before any structured section.
  const words: string[] = [];
  let inStructure = false;
  keptLines.forEach((line, index) => {
    if (used.has(index)) return;
    if (/^#{1,4} /.test(line)) { inStructure = true; return; }
    if (inStructure || COUNT_LINE.test(line) || REVIEWED_LINE.test(line) || /^Attached: /.test(line)) return;
    if (/^Message excerpt:$/.test(line)) { inStructure = true; return; }
    if (model.kind === "inbox" && (model.event === "reaction")) return;
    if (line.trim()) words.push(line);
  });
  model.words = words;

  model.body = shrinkFences(keptLines.filter((line) => !COUNT_LINE.test(line) && !/^## Answers to your questions$/.test(line)))
    .reduce<string[]>((acc, line) => (line.trim() === "" && (acc.length === 0 || acc[acc.length - 1].trim() === "") ? acc : [...acc, line]), []);
  while (model.body.length && model.body[model.body.length - 1].trim() === "") model.body.pop();
  return model;
}

/** `3 messages, 1 question open, don't re-ask it; …. Your last message was 2 minutes ago` → `3 messages · 1 question open`. */
function threadFacts(raw: string): string {
  const head = raw.split(/;|\. /)[0];
  return head.split(", ").filter((part) => !/^don't re-ask/.test(part)).join(" · ");
}

// ── Card ──────────────────────────────────────────────────────────────────────

const EVENT_LABEL: Record<string, string> = {
  reply: "inbox reply", message: "inbox message", "new thread": "inbox new thread", "re-ask": "inbox re-ask",
  tagged: "inbox tag", added: "inbox added you", handoff: "inbox handoff", "handed away": "inbox handed away",
  reaction: "inbox reaction", "follow-up": "inbox follow-up", tidy: "inbox tidy",
};

const shortTarget = (value: string | undefined): string => {
  if (!value) return "";
  if (/^https?:\/\//.test(value)) return value.replace(/^https?:\/\/(www\.)?/, "");
  return /[\\/]/.test(value) ? basename(value) : value;
};

function headline(m: PlannotatorIncoming): string {
  if (m.kind === "inbox") return `${EVENT_LABEL[m.event] ?? "inbox"} · ${m.subject}`;
  if (m.kind === "decision") return joinFacts(oneLine(m.outcome?.replace(/ · \d+ comments?$/, "") ?? "decision").toLowerCase(), m.subject);
  return joinFacts(m.subject.toLowerCase(), shortTarget(m.target));
}

/** The second row's lead: the most useful thing the person said. */
function detail(m: PlannotatorIncoming): string {
  const a = m.answers[0];
  if (m.kind === "inbox" && m.event === "reaction") return m.reaction ?? "reacted";
  if (m.kind === "inbox" && m.event === "handed away") return `handed to ${m.target ?? "another session"}`;
  if (a) return `Q${a.number} ${clean(a.prompt)}`;
  if (m.words.length) return clean(m.words[0]);
  const c = m.comments[0];
  if (c) return clean(c.comment);
  if (m.kind === "decision" && m.target) return shortTarget(m.target);
  if (m.unanswered.length) return `unanswered: ${clean(m.unanswered[0])}`;
  if (m.attachments.length) return `attached ${m.attachments[0]}`;
  return "";
}

// The sender's human readable name: the one its `<hc from>` carries, else the Herdr sidebar's, else its address.
const viaName = (v: NonNullable<PlannotatorIncoming["via"]>): string =>
  v.fromName && v.fromName !== v.fromAddress ? v.fromName : agentName(v.fromAddress) ?? v.fromAddress;

function summary(m: PlannotatorIncoming): string {
  const a = m.answers[0];
  const via = m.via ? `via ${viaName(m.via)}` : "";
  if (m.kind === "inbox" && m.event === "reaction") return "go";
  if (m.kind === "inbox" && m.event === "handed away") return "stop work";
  if (a && !m.words.length) return joinFacts(clean(a.answer), a.note ? `note: ${clean(a.note)}` : "") || "answered";
  const comments = m.feedbackCount ? plural(m.feedbackCount, "comment") : "";
  const answers = m.answers.length ? plural(m.answers.length, "answer") : "";
  if (m.kind === "decision") return joinFacts(comments || oneLine(m.outcome ?? "").toLowerCase(), via);
  if (m.kind === "feedback") return joinFacts(comments || "feedback", via);
  return joinFacts(answers, comments, m.attachments.length ? plural(m.attachments.length, "attachment") : "", via) || "reply";
}

/** Extra collapsed rows in default mode: further answers, comments or words, capped. */
export function plannotatorPreviewRows(m: PlannotatorIncoming, cap = 3): string[] {
  const rows: string[] = [];
  const answers = m.answers.slice(m.words.length ? 0 : 1);
  for (const a of answers) rows.push(`Q${a.number} ${cut(clean(a.prompt), 60)} → ${joinFacts(clean(a.answer), a.note ? `note: ${clean(a.note)}` : "")}`);
  if (!m.answers.length) {
    const lead = m.words.length ? m.words.slice(1).map(clean) : [];
    rows.push(...lead);
    const comments = m.words.length ? m.comments : m.comments.slice(1);
    for (const c of comments) rows.push(c.on ? `${cut(clean(c.on), 40)} → ${clean(c.comment)}` : clean(c.comment));
  } else if (m.comments.length) for (const c of m.comments) rows.push(c.on ? `${cut(clean(c.on), 40)} → ${clean(c.comment)}` : clean(c.comment));
  if (rows.length <= cap) return rows;
  return [...rows.slice(0, cap - 1), `… ${plural(rows.length - (cap - 1), "more item")} · ctrl+o`];
}

export function plannotatorExpanded(m: PlannotatorIncoming): string[] {
  const facts = joinFacts(
    m.id,
    m.threadId && m.threadId !== m.id ? `thread ${m.threadId}` : "",
    m.threadFacts,
    m.checklist ? `checklist ${m.checklist}` : "",
    m.remote ? "sent over tailnet" : "",
    m.via ? `via ${agentLabel(m.via.fromAddress, m.via.fromName)}` : "",
  );
  const rows: string[] = [];
  if (facts) rows.push(`${DIM}${facts}${RESET}`);
  if (m.target && m.kind !== "inbox") rows.push(`${DIM}target ${m.target}${RESET}`);
  if (m.replyingTo) rows.push(`${DIM}replying to ${m.replyingTo}${RESET}`);
  if (m.reaction) rows.push(`reacted ${m.reaction}`);
  if (rows.length && m.body.length) rows.push("");
  rows.push(...m.body);
  if (m.unanswered.length && !m.body.some((l) => /Unanswered/.test(l))) rows.push("", "Unanswered:", ...m.unanswered.map((q) => `- ${q}`));
  return rows;
}

/** Plannotator's blue, with the icon of the `plannotator` tool card. */
export const plannotatorIncomingSpec: CardSpec = {
  icon: "󰍡",
  color: "\x1b[34m",
  label: "plannotator",
  headline: (a: CardArgs) => headline(a as PlannotatorIncoming),
  target: (a: CardArgs) => detail(a as PlannotatorIncoming),
  summary: (_r, a: CardArgs) => summary(a as PlannotatorIncoming),
  expanded: (_r, a: CardArgs) => plannotatorExpanded(a as PlannotatorIncoming),
};
