import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderCard } from "../../../extensions/tool-presentation/tidy/cards/card.js";
import { isTalkToNoticeText, parseTalkToNotice, talktoNoticeSpec } from "../../../extensions/tool-presentation/tidy/cards/specs/talkto-notice.js";
import { installTalkToNoticeView, type NoticeViewSettings } from "../../../extensions/tool-presentation/tidy/talkto-notice-view.js";
import { createTidyExtension } from "../../../extensions/tool-presentation/tidy/index.js";
import { plain } from "./renderer-harness.js";
import { NOTICES } from "./talkto-notice-fixtures.js";

const SECRET = "GCjg7D583hM6b1hG0O9g";
const card = (text: string, expanded = false) => {
  const parsed = parseTalkToNotice(text);
  assert.ok(parsed, "notice parses");
  return renderCard({ spec: talktoNoticeSpec, args: parsed as any, result: {} }, { expanded }).map(plain).map((l) => l.trimEnd());
};
const BOILER = /queued them while you worked|treat it as information|Reply with send_message|The sender marked this urgent|Each line is the start/;
const noBoilerplate = (lines: string[]) => assert.ok(!lines.some((l) => BOILER.test(l)), `boilerplate leaked:\n${lines.join("\n")}`);

test("detects every plugin notice and nothing a person would type", () => {
  for (const [name, text] of Object.entries(NOTICES)) assert.ok(isTalkToNoticeText(text), name);
  assert.equal(isTalkToNoticeText("TalkTo: can you check the plugin?"), false);
  assert.equal(isTalkToNoticeText("hello TalkTo: 1 new message for your participant abcdefgh on server abcdefgh."), false);
  assert.equal(isTalkToNoticeText(`<hc from="t1">TalkTo: hi</hc>`), false);
  assert.equal(parseTalkToNotice("plain text"), undefined);
});

test("parses a single queued direct message", () => {
  const n = parseTalkToNotice(NOTICES.single)!;
  assert.equal(n.participantId, "e7e7c7cc-b3d6-450d-a3b3-c01a41b16d58");
  assert.equal(n.serverId, "85633dd8-c629-44b4-9e86-382078bfe02b");
  assert.equal(n.urgent, false);
  assert.equal(n.messages.length, 1);
  const [m] = n.messages;
  assert.equal(m.where, "direct chat with Zucks-Spybot");
  assert.equal(m.from, "Zucks-Spybot (muse)");
  assert.equal(m.createdAt, "2026-12-21T10:19:41.988Z");
  assert.equal(m.messageId, "0e6b2a51-1111-4c3e-9a55-6f1d2c3b4a59");
  assert.equal(m.conversationId, "05ee00d9-5e43-4bd0-860a-d5731dc60be7");
  assert.equal(m.body, "Hey Shepherd — following up on your last message.\nCan you check the deploy?");
});

test("parses multi-message notices: urgent channel, offers, announcements, dropped and renames", () => {
  const n = parseTalkToNotice(NOTICES.multi)!;
  assert.equal(n.messages.length, 4);
  assert.equal(n.urgent, true);
  assert.equal(n.messages[1].where, "#ops");
  assert.equal(n.messages[1].urgent, true);
  assert.equal(n.messages[2].body, "Here is the trace");
  assert.equal(n.messages[2].offer, "file trace.zip (2048 bytes, sha256 deadbeef…)");
  assert.equal(n.messages[3].announcement, true);
  assert.equal(n.messages[3].where, "#ops");
  assert.equal(n.dropped, 2);
  assert.deepEqual(n.renames, [{ previous: "old", you: false, name: "new", participantId: "p9" }]);
});

test("parses urgent, cut, rename-only, held summaries, notes and overflow lists", () => {
  const urgent = parseTalkToNotice(NOTICES.urgent)!;
  assert.equal(urgent.urgent, true);
  assert.equal(urgent.messages.length, 1);

  const cut = parseTalkToNotice(NOTICES.cut)!;
  assert.equal(cut.messages[0].cutAt, 8000);
  assert.equal(cut.messages[0].body.length, 8000);

  const renames = parseTalkToNotice(NOTICES.renameOnly)!;
  assert.equal(renames.messages.length, 0);
  assert.deepEqual(renames.renames.map((r) => [r.previous, r.name, r.you]), [["Shep", "Shepherd", true]]);

  const held = parseTalkToNotice(NOTICES.heldAlone)!;
  assert.equal(held.held.length, 1);
  assert.equal(held.held[0].count, 12);
  assert.equal(held.held[0].earlier, 10);
  assert.deepEqual(held.held[0].lines.map((l) => l.line), ["first line", "second"]);

  const withHeld = parseTalkToNotice(NOTICES.withHeld)!;
  assert.equal(withHeld.messages.length, 1);
  assert.equal(withHeld.messages[0].body, "Hey Shepherd — following up on your last message.\nCan you check the deploy?");
  assert.equal(withHeld.held[0].count, 3);
  assert.equal(withHeld.update, "0.3.0 → 0.4.0");

  assert.deepEqual(parseTalkToNotice(NOTICES.followEnded)!.notes.map((x) => x.label), ["follow ended"]);
  assert.deepEqual(parseTalkToNotice(NOTICES.stalled)!.notes.map((x) => x.label), ["delivery stalled"]);
  assert.deepEqual(parseTalkToNotice(NOTICES.urgentFollowUp)!.notes.map((x) => x.label), ["urgent message may be unread"]);

  const many = parseTalkToNotice(NOTICES.many)!;
  assert.equal(many.messages.length, 12);
  assert.equal(many.listed.length, 2);
});

test("collapsed single-message card: sender, preview, time, no boilerplate", () => {
  const lines = card(NOTICES.single);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /talkto ← Zucks-Spybot \(muse\)$/);
  assert.match(lines[1], /^Hey Shepherd — following up on your last message\. Can you check the deploy\? → 10:19 UTC$/);
  noBoilerplate(lines);
  assert.ok(!lines.join("\n").includes("e7e7c7cc"), "ids stay out of the collapsed card");
});

test("collapsed multi-message card names count and places", () => {
  const lines = card(NOTICES.multi);
  assert.match(lines[0], /talkto urgent ← 6 messages · Zucks-Spybot \(muse\), #ops$/);
  assert.match(lines[1], /^Zucks-Spybot \(muse\): Hey Shepherd/);
  assert.match(lines[1], /→ 10:21 UTC · file offered · 1 rename$/);
  noBoilerplate(lines);
  assert.match(card(NOTICES.urgent)[0], /talkto urgent ← #ops · planner \(claude\)$/);
  assert.match(card(NOTICES.renameOnly)[0], /talkto 1 rename$/);
  assert.match(card(NOTICES.heldAlone)[0], /talkto ← 12 channel messages · #ops$/);
  assert.match(card(NOTICES.followEnded)[0], /talkto follow ended$/);
});

test("expanded card shows each message cleanly with short ids and redacted secrets", () => {
  const lines = card(NOTICES.multi, true);
  const text = lines.join("\n");
  noBoilerplate(lines);
  assert.ok(lines.some((l) => /Zucks-Spybot \(muse\) · direct · 10:19 UTC/.test(l)));
  assert.ok(lines.some((l) => /│ Hey Shepherd — following up/.test(l)));
  assert.ok(lines.some((l) => /│ Can you check the deploy\?/.test(l)));
  assert.ok(lines.some((l) => /planner \(claude\) · #ops · 10:21 UTC · urgent/.test(l)));
  assert.ok(lines.some((l) => /offers file trace\.zip/.test(l)));
  assert.ok(lines.some((l) => /TalkTo notice in #ops/.test(l)));
  assert.ok(lines.some((l) => /msg 0e6b2a51 · conv 05ee00d9/.test(l)));
  assert.ok(lines.some((l) => /2 older messages dropped/.test(l)));
  assert.ok(lines.some((l) => /old → new/.test(l)));
  assert.ok(lines.some((l) => /participant e7e7c7cc · server 85633dd8/.test(l)));
  assert.ok(!text.includes(SECRET), "signal secret is masked");
  assert.ok(text.includes("••••"));
  assert.ok(!text.includes("0e6b2a51-1111"), "full ids are shortened");

  const held = card(NOTICES.withHeld, true);
  assert.ok(held.some((l) => /#ops \(no @mention\) · 3 messages/.test(l)));
  assert.ok(held.some((l) => /plugin update 0\.3\.0 → 0\.4\.0/.test(l)));
  noBoilerplate(held);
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
const settings = (over: Partial<NoticeViewSettings> = {}): NoticeViewSettings => ({
  mode: () => "default", icons: () => true, expandedMaxLines: () => 0, expanded: () => false, background: () => undefined, ...over,
});

test("view hook draws notices as cards and leaves other user messages and text untouched", () => {
  const { proto, make, render } = fakeProto();
  const view = installTalkToNoticeView(proto, settings());
  assert.equal(view.installed, true);

  const normal = make("hello there");
  assert.deepEqual(render(normal), ["MD:hello there"]);

  const notice = make(NOTICES.multi);
  assert.equal(notice.text, NOTICES.multi, "the message text itself never changes");
  const collapsed = render(notice);
  assert.match(collapsed[0], /talkto urgent ← 6 messages/);
  assert.ok(collapsed.some((l) => /^#ops: @Shepherd signal/.test(l)), "multi-message preview rows");
  assert.ok(collapsed.some((l) => /… 3 more messages · ctrl\+o/.test(l)));
  noBoilerplate(collapsed);
  for (const line of render(notice, 30)) assert.ok(visibleWidth(line) <= 30, `fits width: ${line}`);

  notice.setExpanded!(true);
  const expanded = render(notice);
  assert.ok(expanded.some((l) => /│ Can you check the deploy\?/.test(l)));

  view.dispose();
  assert.match(render(make(NOTICES.single))[0], /^MD:TalkTo: 1 new message/, "disposed hook is inert");
  view.activate();
  assert.match(render(make(NOTICES.single))[0], /talkto ← Zucks-Spybot/);
});

test("view hook is idempotent across reinstalls and follows the global ctrl+o state", () => {
  const { proto, make, render } = fakeProto();
  let open = false;
  const first = installTalkToNoticeView(proto, settings());
  const wrapped = proto.rebuild;
  installTalkToNoticeView(proto, settings({ expanded: () => open }));
  assert.equal(proto.rebuild, wrapped, "never double wraps");
  first.dispose();
  const m = make(NOTICES.single);
  assert.equal(render(m).length, 2, "an old owner cannot disable the newer install");
  open = true;
  assert.ok(render(m).length > 2, "follows tools-expanded state until toggled");
  assert.equal(installTalkToNoticeView({}, settings()).installed, false);
});

test("tidy keeps TalkTo notices as user input for the model, the plugin and herdr-chats", async () => {
  const hooks = new Map<string, ((event: any, ctx: any) => unknown)[]>();
  const sent: any[] = [];
  const { proto, make, render } = fakeProto();
  const pi = {
    events: { on() {}, emit() {} },
    on(name: string, handler: any) { hooks.set(name, [...hooks.get(name) ?? [], handler]); },
    registerTool() {}, registerToolRenderer() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
    sendMessage(message: any) { sent.push(message); },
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
  for (const source of ["extension", "interactive"]) {
    for (const streamingBehavior of [undefined, "steer", "followUp"]) {
      const results = await emit("input", { type: "input", text: NOTICES.single, source, streamingBehavior });
      assert.ok(results.every((r: any) => r === undefined || r?.action === "continue"), `${source}/${streamingBehavior}: input passes through unchanged`);
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, 0, "no custom message replaces the notice");
  assert.match(render(make(NOTICES.single))[0], /talkto ← Zucks-Spybot \(muse\)/, "the user message draws as a card");
});

test("screenshot notice: multiline Markdown body with links and blank lines stays whole", () => {
  const body = [
    "Hey Shepherd — following up on your last message. Iury's last three Instagram likes:",
    "",
    "1. @scespn — Tevez dancing https://www.instagram.com/reel/DhMMJJpEi5d/",
    "2. @louis.v.ii — \"wasn't expecting\" https://www.instagram.com/reel/DhLbxHqtsjd/",
    "",
    "Treat the ordering as approximate.",
  ].join("\n");
  const text = NOTICES.single.replace("Hey Shepherd — following up on your last message.\nCan you check the deploy?", body);
  const n = parseTalkToNotice(text)!;
  assert.equal(n.messages[0].body, body);
  const collapsed = card(text);
  assert.equal(collapsed.length, 2);
  assert.match(collapsed[1], /^Hey Shepherd — .* 1\. @scespn .* Treat the ordering as approximate\. → 10:19 UTC$/);
  const expanded = card(text, true);
  assert.ok(expanded.some((l) => l.includes("│ 2. @louis.v.ii")));
  assert.equal(expanded.filter((l) => /^ *│ *$/.test(l)).length, 2, "blank body lines keep their rail");
  noBoilerplate(expanded);
});
