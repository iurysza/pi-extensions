import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderCard } from "../../../extensions/tool-presentation/tidy/cards/card.js";
import { isPlannotatorIncomingText, parsePlannotatorIncoming, plannotatorIncomingSpec, PLANNOTATOR_INCOMING_MSG_TYPE } from "../../../extensions/tool-presentation/tidy/cards/specs/plannotator-incoming.js";
import { HERDR_INCOMING_MSG_TYPE } from "../../../extensions/tool-presentation/tidy/cards/specs/herdr.js";
import { installPlannotatorIncomingView, type PlannotatorViewSettings } from "../../../extensions/tool-presentation/tidy/plannotator-incoming-view.js";
import { installTalkToNoticeView } from "../../../extensions/tool-presentation/tidy/talkto-notice-view.js";
import { createTidyExtension } from "../../../extensions/tool-presentation/tidy/index.js";
import { plain } from "./renderer-harness.js";
import { NOTICES } from "./talkto-notice-fixtures.js";

// Exact shapes from @plannotator/pi-extension 0.28.56 (inboxWakeText, plannotatorDecisionHeading,
// prompts.ts) and real Pi sessions, with personal details replaced.
const WAKE = "This is a user reply from Plannotator Inbox. Their reply follows as they wrote it: it is their answer to you. When they need to hear back, answer in the same thread: plannotator_inbox send_message with reply_to set to the id in parentheses on the line above.";
const CLOSING = "[for context: read_thread (opt: set limit) or search · help: plannotator inbox --help]";
const NOT_A_PICK = "An answer that asks something back or thinks out loud is not a pick: read it back and wait for a yes. A yes covers that question only.";
const STEPS_START = "If these answers start work with several steps, start a checklist here (the steps action). If not, skip it.";
const TAILNET = "(They sent this from another device over Tailscale, not from this computer: a localhost link would not open there.)";

const F = {
  /** The screenshot: one answered question. */
  answer: [
    "Plannotator Inbox: life-admin-master-timeline (msg_01MAC256ZQHZN1CXYGK8325TM5)",
    WAKE,
    "[Thread msg_01MAAXDQ0K57RKQ8ES1ZRRH7MA: 5 messages, nothing open. Your last message was 3 minutes ago]",
    "",
    "Answered 1 question.",
    "",
    "## Answers to your questions",
    "",
    "1 of 1 question answered.",
    "",
    "### Q1. May I send this tightened email to Payroll from your Gmail? (line 4)",
    "Answer: Send as written (your recommendation)",
    "",
    NOT_A_PICK,
    "",
    STEPS_START,
    "",
    CLOSING,
  ].join("\n"),
  multi: [
    "Plannotator Inbox: Pi Neon OOM (msg_01M9T2HZ13E1VKJ72DJWYTNS09)",
    WAKE,
    "[Thread msg_01M9T0HBJJR8TAH34YMYQHK4RM: 3 messages, 1 question open, don't re-ask it; if the reply answers it, use answered_in_reply. Your last message was 14 minutes ago]",
    "[Replying to your message from 3 minutes ago (msg_01M9JMRB2XGNA1EGF7W47BQ50F): \"You asked for bankmcp to work with Pi…\"]",
    "",
    "Answered 2 questions.",
    "",
    "## Answers to your questions",
    "",
    "2 of 3 questions answered.",
    "",
    "### Q1. Which actions should we take on the Pi heap OOM? (line 21)",
    "Answer: Stop idle render waste",
    "Note: clarify what that means (but do it)",
    "",
    "### Q2. Should we repoint nodeRuntime? (line 35)",
    "Answer (your recommendation):",
    "- Repoint to mise 26.13.1",
    "- Add a doctor warning",
    "",
    "### Unanswered",
    "- Q3. Push now? (line 50)",
    "",
    TAILNET,
    "",
    NOT_A_PICK,
    "",
    "Your checklist here: 1 of 3 done; doing: Stop idle renders. If you're still working on this, keep it current.",
    "",
    CLOSING,
  ].join("\n"),
  freeform: [
    "Plannotator Inbox: Pi Wrapped (msg_01M9NWYG0PXECCWWH5RXQCBT08)",
    WAKE,
    "[Thread msg_01M9NF8H3VBH9X1VE1D0ZXC4XS: 12 messages, nothing open. Your last message was an hour ago]",
    "",
    "Show me an individual graph screen for the whole year",
    "",
    "and make it interactive",
    "",
    TAILNET,
    "",
    "Attached: shot.png (/Users/me/.plannotator/inbox/uploads/att_01/shot.png)",
    "",
    CLOSING,
  ].join("\n"),
  fileComments: [
    "Plannotator Inbox: tailnet-routes-sidebar (msg_01M9WYGHRWA4DG105BW1A6H6ZZ)",
    WAKE,
    "[Thread msg_01M9WS2VKN8BHD5NSPW953PEXT: 2 messages, 3 questions open, don't re-ask them; if the reply answers one, use answered_in_reply. Your last message was an hour ago]",
    "",
    "Some feedback. Read it and think of the questions.",
    "",
    "# Feedback on the attached files",
    "",
    "The following feedback is on the files you attached, one section per file and version.",
    "",
    "## artifacts/reports/research.md",
    "",
    "I've reviewed this document and have 2 pieces of feedback:",
    "",
    "### 1. (line 152) Feedback on: \"Proposed architecture (option C)\"",
    "> We don't need to support the previous architecture.",
    "",
    "### 2. Feedback on: \"t2hc\"",
    "> agent alias (like in inbox)",
    "",
    "---",
    "",
    "Their rules changed since this session started. These replace the ones you had:",
    "The person's own rules for how you work with them.",
    "Ask before pushing.",
    "",
    CLOSING,
  ].join("\n"),
  messageFeedback: [
    "Plannotator Inbox: life-admin-master-timeline (msg_01MAC1YR4ASP8V8FDTF3DZRCZ6)",
    WAKE,
    "[Thread msg_01MAAXDQ0K57RKQ8ES1ZRRH7MA: 3 messages, 1 question open, don't re-ask it; if the reply answers it, use answered_in_reply. Your last message was 2 minutes ago]",
    "",
    "# Feedback on your messages",
    "",
    "The following feedback is on the text of your messages in this thread, one section per message. Each quote is the words I selected (as shown on screen) in your message.",
    "",
    "## Feedback on your message from 11:19 AM (msg_01MAC1SA97MFK587ZN0QYW64DZ)",
    "",
    "I've reviewed this message and have 1 piece of feedback:",
    "",
    "### 1. Feedback on:",
    "```",
    "Hi Payroll team,",
    "",
    "My last day is 28 December.",
    "```",
    "In question 1: \"May I send this email?\"",
    "> tighten this message up and declutter.",
    "",
    "---",
    "",
    CLOSING,
  ].join("\n"),
  reaction: [
    "Plannotator Inbox: Project Reloaded (msg_01M9T4MX88Y6G0KTZ0DYPKJW1B)",
    "The person reacted 👍 Looks good to your message (msg_01M9T2C3DJRDBXEQ5KZ0NHYPPY).",
    "",
    "[thread msg_01M9T2C3DJRDBXEQ5KZ0NHYPPY]",
  ].join("\n"),
  tagged: [
    "Plannotator Inbox: Workflow Explainer Plan (msg_01M9BE5CCE4MHHWCW5G2WSNWPQ)",
    "The person tagged you in a Plannotator Inbox thread that another session owns. Their reply follows as they wrote it; parts of it may be meant for the other session, not for you.",
    "The thread belongs to another session (Grok Bot); you have not seen it. Read it first with read_thread (message_id msg_01M9BE5CCE4MHHWCW5G2WSNWPQ). Answer only what is addressed to you, in the same thread: plannotator_inbox send_message with reply_to msg_01M9BE5CCE4MHHWCW5G2WSNWPQ.",
    "[Thread msg_01M9BCERSDCXH8ZA0RYRGZEDBV: 7 messages, nothing open]",
    "",
    "spawn an agent to work on this @Pi (bridge)",
    "",
    CLOSING,
  ].join("\n"),
  decision: [
    "Plannotator: your recent messages (pn-9f65d5) — Feedback · 2 comments.",
    "",
    "# Message Annotations",
    "",
    "# Message Feedback",
    "",
    "The following feedback spans 1 assistant message. Each section includes an excerpt of the message it applies to.",
    "",
    "## Message 1 (2026-12-13T16:52:15.276Z)",
    "",
    "Message excerpt:",
    "```markdown",
    "The biggest blind spot is mistaking cleaner organization for better output.",
    "```",
    "",
    "# Feedback for Message 1",
    "",
    "I've reviewed this message and have 2 pieces of feedback:",
    "",
    "## 1. (line 12) Feedback on: \"Worker-owned Inbox\"",
    "> NO WAY",
    "",
    "## 2. General feedback about the message",
    "> agree with the rest",
    "",
    "---",
    "",
    "Please address the annotation feedback above.",
  ].join("\n"),
  approved: [
    "Plannotator: PR #12 (pn-1a2b3c) — Approved.",
    "Target: https://github.com/iurysza/pi-extensions/pull/12",
    "",
    "# Code Review",
    "",
    "Code review completed — no changes requested.",
  ].join("\n"),
  fileFeedback: [
    "# File Feedback",
    "",
    "I've reviewed this file and have 2 pieces of feedback:",
    "",
    "## 1. (line 5) Remove this",
    "```",
    "Current situation (4 Dec 2026)",
    "```",
    "> I don't want this in the file.",
    "",
    "## 2. (line 30) Feedback on: \"Run it before \"",
    "> verify",
    "",
    "---",
  ].join("\n"),
};
const HC_FILE = `<hc from="t2aa Mentions">${F.fileFeedback}</hc>`;
const HC_REVIEW = `<hc from="t3-project">\n# Code Review\n\n### Line 12 (new)\n> rename this\n</hc>`;

const BOILER = /This is a user reply from Plannotator Inbox|An answer that asks something back|for context: read_thread|If these answers start work|They sent this from another device|The following feedback (is on|spans)|Please address the annotation|The person tagged you|Their rules changed|The person's own rules|don't re-ask/;
const noBoilerplate = (lines: string[]) => assert.ok(!lines.some((l) => BOILER.test(l)), `boilerplate leaked:\n${lines.join("\n")}`);
const card = (text: string, expanded = false) => {
  const parsed = parsePlannotatorIncoming(text);
  assert.ok(parsed, "payload parses");
  return renderCard({ spec: plannotatorIncomingSpec, args: parsed as any, result: {} }, { expanded }).map(plain).map((l) => l.trimEnd());
};

test("detects every Plannotator payload, bare or inside <hc>, and nothing a person would type", () => {
  for (const [name, text] of Object.entries(F)) assert.ok(isPlannotatorIncomingText(text), name);
  assert.ok(isPlannotatorIncomingText(HC_FILE));
  assert.ok(isPlannotatorIncomingText(HC_REVIEW));
  assert.equal(isPlannotatorIncomingText("Plannotator Inbox is great"), false);
  assert.equal(isPlannotatorIncomingText("Plannotator: can you open the review?"), false);
  assert.equal(isPlannotatorIncomingText("# My notes\nnothing"), false);
  assert.equal(isPlannotatorIncomingText(`<hc from="t1">[tup4] Plannotator Update now button replaces the link</hc>`), false);
  assert.equal(isPlannotatorIncomingText(NOTICES.single), false, "TalkTo notices are not Plannotator's");
});

test("screenshot reply: thread, question and answer, no boilerplate", () => {
  const m = parsePlannotatorIncoming(F.answer)!;
  assert.equal(m.kind, "inbox");
  assert.equal(m.event, "reply");
  assert.equal(m.subject, "life-admin-master-timeline");
  assert.equal(m.id, "msg_01MAC256ZQHZN1CXYGK8325TM5");
  assert.equal(m.threadId, "msg_01MAAXDQ0K57RKQ8ES1ZRRH7MA");
  assert.deepEqual(m.answers, [{ number: 1, prompt: "May I send this tightened email to Payroll from your Gmail?", answer: "Send as written (your recommendation)" }]);
  const lines = card(F.answer);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /plannotator inbox reply · life-admin-master-timeline/);
  assert.match(lines[1], /^Q1 May I send this tightened email to Payroll from your Gmail\? → Send as written \(your recommendation\)$/);
  noBoilerplate(lines);
  const expanded = card(F.answer, true);
  assert.ok(expanded.some((l) => /Answer: Send as written/.test(l)));
  assert.ok(expanded.some((l) => /msg_01MAC256ZQHZN1CXYGK8325TM5 · thread msg_01MAAXDQ0K57RKQ8ES1ZRRH7MA · 5 messages · nothing open/.test(l)));
  noBoilerplate(expanded);
});

test("several answers: lists, notes, unanswered, checklist, tailnet and replying-to", () => {
  const m = parsePlannotatorIncoming(F.multi)!;
  assert.equal(m.answers.length, 2);
  assert.equal(m.answers[0].note, "clarify what that means (but do it)");
  assert.equal(m.answers[1].answer, "Repoint to mise 26.13.1 · Add a doctor warning");
  assert.deepEqual(m.unanswered, ["Q3. Push now?"]);
  assert.equal(m.checklist, "1 of 3 done; doing: Stop idle renders");
  assert.equal(m.remote, true);
  assert.equal(m.threadFacts, "3 messages · 1 question open");
  assert.equal(m.replyingTo, "\"You asked for bankmcp to work with Pi…\"");
  const expanded = card(F.multi, true);
  assert.ok(expanded.some((l) => /checklist 1 of 3 done/.test(l)));
  assert.ok(expanded.some((l) => /sent over tailnet/.test(l)));
  assert.ok(expanded.some((l) => /Unanswered/.test(l)));
  noBoilerplate(expanded);
});

test("freeform reply keeps the person's words and attachments", () => {
  const m = parsePlannotatorIncoming(F.freeform)!;
  assert.deepEqual(m.words, ["Show me an individual graph screen for the whole year", "and make it interactive"]);
  assert.deepEqual(m.attachments, ["shot.png"]);
  const lines = card(F.freeform);
  assert.match(lines[1], /^Show me an individual graph screen for the whole year → 1 attachment$/);
  noBoilerplate(card(F.freeform, true));
});

test("file and message comments inside a reply", () => {
  const files = parsePlannotatorIncoming(F.fileComments)!;
  assert.deepEqual(files.comments.map((c) => c.comment), ["We don't need to support the previous architecture.", "agent alias (like in inbox)"]);
  assert.equal(files.feedbackCount, 2);
  assert.match(card(F.fileComments)[1], /^Some feedback\. .* → 2 comments$/);
  noBoilerplate(card(F.fileComments, true));

  const messages = parsePlannotatorIncoming(F.messageFeedback)!;
  assert.deepEqual(messages.comments, [{ on: "Hi Payroll team,", comment: "tighten this message up and declutter." }]);
  assert.match(card(F.messageFeedback)[1], /^tighten this message up and declutter\. → 1 comment$/);
  noBoilerplate(card(F.messageFeedback, true));
});

test("reactions and tags", () => {
  const r = parsePlannotatorIncoming(F.reaction)!;
  assert.equal(r.event, "reaction");
  assert.equal(r.reaction, "👍 Looks good");
  assert.equal(r.threadId, "msg_01M9T2C3DJRDBXEQ5KZ0NHYPPY");
  assert.match(card(F.reaction)[0], /inbox reaction · Project Reloaded/);
  assert.match(card(F.reaction)[1], /^👍 Looks good → go$/);

  const t = parsePlannotatorIncoming(F.tagged)!;
  assert.equal(t.event, "tagged");
  assert.equal(t.target, "Grok Bot");
  assert.deepEqual(t.words, ["spawn an agent to work on this @Pi (bridge)"]);
  noBoilerplate(card(F.tagged, true));
});

test("decisions and bare feedback markdown", () => {
  const d = parsePlannotatorIncoming(F.decision)!;
  assert.equal(d.kind, "decision");
  assert.equal(d.subject, "your recent messages");
  assert.equal(d.id, "pn-9f65d5");
  assert.equal(d.outcome, "Feedback · 2 comments");
  assert.equal(d.feedbackCount, 2);
  assert.deepEqual(d.comments.map((c) => c.on), ["line 12 \"Worker-owned Inbox\"", "general"]);
  const lines = card(F.decision);
  assert.match(lines[0], /plannotator feedback · your recent messages/);
  assert.match(lines[1], /^NO WAY → 2 comments$/);
  noBoilerplate(card(F.decision, true));

  const a = parsePlannotatorIncoming(F.approved)!;
  assert.equal(a.outcome, "Approved");
  assert.equal(a.target, "https://github.com/iurysza/pi-extensions/pull/12");
  assert.match(card(F.approved)[0], /plannotator approved · PR #12/);

  const f = parsePlannotatorIncoming(F.fileFeedback)!;
  assert.equal(f.kind, "feedback");
  assert.equal(f.title, "File Feedback");
  assert.deepEqual(f.comments.map((c) => c.comment), ["I don't want this in the file.", "verify"]);
  assert.match(card(F.fileFeedback)[0], /plannotator file feedback/);
  assert.match(card(F.fileFeedback)[1], /→ 2 comments$/);
});

test("<hc>-wrapped feedback parses as Plannotator and names the relay", () => {
  const m = parsePlannotatorIncoming(HC_FILE)!;
  assert.equal(m.kind, "feedback");
  assert.deepEqual(m.via, { fromAddress: "t2aa", fromName: "Mentions" });
  assert.match(card(HC_FILE)[1], /→ 2 comments · via Mentions$/);
  const r = parsePlannotatorIncoming(HC_REVIEW)!;
  assert.equal(r.title, "Code Review");
  assert.deepEqual(r.comments, [{ on: "line 12 (new)", comment: "rename this" }]);
});

test("a nameless <hc from> relay shows its human readable name, or its address", async () => {
  const { setAgentNames } = await import("../../../extensions/shared/agent-names.js");
  const bare = HC_FILE.replace(`from="t2aa Mentions"`, `from="t2aa"`);
  assert.match(card(bare)[1], /· via t2aa$/);
  setAgentNames(new Map([["t2aa", "Mentions Lead"]]));
  try {
    assert.match(card(bare)[1], /· via Mentions Lead$/);
    assert.match(card(HC_FILE)[1], /· via Mentions$/); // the name the message carries wins
  } finally {
    setAgentNames(new Map());
  }
});

type Fake = { text: string; children: any[]; clear(): void; addChild(c: any): void; rebuild(): void; setExpanded?(e: boolean): void };
function fakeProto() {
  const proto: any = {
    rebuild(this: Fake) { this.clear(); this.addChild({ render: () => [`MD:${this.text}`], invalidate() {} }); },
    clear(this: Fake) { this.children = []; },
    addChild(this: Fake, c: any) { this.children.push(c); },
  };
  const make = (text: string): Fake => { const m = Object.create(proto); m.text = text; m.children = []; m.rebuild(); return m; };
  const render = (m: Fake, width = 80) => m.children.flatMap((c) => c.render(width)).map(plain).map((l: string) => l.trimEnd());
  return { proto, make, render };
}
const settings = (over: Partial<PlannotatorViewSettings> = {}): PlannotatorViewSettings => ({
  mode: () => "default", icons: () => true, expandedMaxLines: () => 0, expanded: () => false, background: () => undefined, ...over,
});

test("view hook draws Plannotator user messages as cards, composes with TalkTo, and stays reload-safe", () => {
  const { proto, make, render } = fakeProto();
  const talkto = installTalkToNoticeView(proto, settings());
  const view = installPlannotatorIncomingView(proto, settings());
  assert.equal(view.installed, true);
  assert.deepEqual(render(make("hello")), ["MD:hello"]);

  const reply = make(F.multi);
  assert.equal(reply.text, F.multi, "the message text never changes");
  const collapsed = render(reply);
  assert.match(collapsed[0], /plannotator inbox reply · Pi Neon OOM/);
  assert.ok(collapsed.some((l) => /^Q2 Should we repoint .* → Repoint to mise 26\.13\.1 · Add a doctor warning$/.test(l)), `further answers preview:\n${collapsed.join("\n")}`);
  noBoilerplate(collapsed);
  for (const line of render(reply, 30)) assert.ok(visibleWidth(line) <= 30, `fits width: ${line}`);
  reply.setExpanded!(true);
  assert.ok(render(reply).some((l) => /Note: clarify/.test(l)));

  assert.match(render(make(NOTICES.single))[0], /talkto ← Zucks-Spybot/, "TalkTo still draws its own card");
  const wrapped = proto.rebuild;
  installPlannotatorIncomingView(proto, settings());
  assert.equal(proto.rebuild, wrapped, "never double wraps");
  view.dispose();
  assert.match(render(make(F.answer))[0], /plannotator inbox reply/, "an old owner cannot disable the newer install");
  talkto.dispose();
  assert.equal(installPlannotatorIncomingView({}, settings()).installed, false);
});

async function tidyHarness() {
  const hooks = new Map<string, ((event: any, ctx: any) => unknown)[]>();
  const sent: any[] = [];
  const renderers = new Map<string, any>();
  const { proto, make, render } = fakeProto();
  const pi = {
    events: { on() {}, emit() {} },
    on(name: string, handler: any) { hooks.set(name, [...hooks.get(name) ?? [], handler]); },
    registerTool() {}, registerToolRenderer() {}, registerCommand() {}, registerShortcut() {},
    registerMessageRenderer(type: string, r: any) { renderers.set(type, r); },
    sendMessage(message: any, options: any) { sent.push({ message, options }); },
  };
  await createTidyExtension({
    cwd: process.cwd(), loadState: () => ({ enabled: true, source: "default" }),
    loadMode: () => "default", loadIcons: () => true, loadChill: () => false,
    userMessagePrototype: proto,
    createIntegration: () => ({ async initialize() { return { skipTidyTools: new Set(), commit() {} } as any; }, async run() { throw new Error("unused"); } }),
  })(pi as any);
  const emit = async (name: string, event: any, ctx: any = {}) => {
    const results = [];
    for (const handler of hooks.get(name) ?? []) results.push(await handler(event, ctx));
    return results;
  };
  await emit("session_start", {}, { hasUI: true, sessionManager: { getBranch: () => [] }, ui: { theme: { bg: (_k: string, t: string) => t }, getToolsExpanded: () => false } });
  return { emit, sent, renderers, make, render };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("Inbox wakes and decisions stay user input so the Inbox delivery ack still fires", async () => {
  const { emit, sent, make, render } = await tidyHarness();
  for (const text of [F.answer, F.decision, F.reaction, F.fileFeedback]) {
    for (const source of ["extension", "interactive"]) {
      const results = await emit("input", { type: "input", text, source });
      assert.ok(results.every((r: any) => r === undefined || r?.action === "continue"), `${source}: passes through`);
    }
  }
  await flush();
  assert.equal(sent.length, 0, "no custom message replaces a wake");
  assert.match(render(make(F.answer))[0], /plannotator inbox reply · life-admin-master-timeline/);
});

test("<hc>-wrapped Plannotator feedback becomes a Plannotator card, other <hc> stays Herdr chat", async () => {
  const { emit, sent, renderers } = await tidyHarness();
  for (const source of ["interactive", "extension"]) {
    const results = await emit("input", { type: "input", text: HC_FILE, source, streamingBehavior: "followUp" });
    assert.ok(results.some((r: any) => r?.action === "handled"), `${source}: handled`);
  }
  await flush();
  assert.equal(sent.length, 2);
  for (const { message, options } of sent) {
    assert.equal(message.customType, PLANNOTATOR_INCOMING_MSG_TYPE);
    assert.equal(message.content, HC_FILE, "exact original text is preserved");
    assert.equal(message.details.kind, "feedback");
    assert.deepEqual(options, { deliverAs: "followUp" });
  }

  sent.length = 0;
  const chat = `<hc from="t1jw">[recap] done msg_01 | Plannotator Inbox link</hc>`;
  await emit("input", { type: "input", text: chat, source: "interactive" });
  const ext = await emit("input", { type: "input", text: chat, source: "extension" });
  assert.ok(ext.every((r: any) => r?.action === "continue"), "non-Plannotator <hc> from an extension is left alone");
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.customType, HERDR_INCOMING_MSG_TYPE);
  assert.deepEqual(sent[0].options, { triggerTurn: true });

  const renderer = renderers.get(PLANNOTATOR_INCOMING_MSG_TYPE);
  const theme = { bg: (_k: string, t: string) => t };
  const collapsed = renderer({ content: HC_FILE, details: parsePlannotatorIncoming(HC_FILE) }, { expanded: false }, theme).render(80).map(plain).map((l: string) => l.trimEnd());
  assert.match(collapsed[0], /plannotator file feedback/);
  assert.match(collapsed[1], /via Mentions/);
  const fromContent = renderer({ content: HC_FILE }, { expanded: true }, theme).render(80).map(plain);
  assert.ok(fromContent.some((l: string) => /via @Mentions \(t2aa\)/.test(l)), "renders from content when details are missing");
});
