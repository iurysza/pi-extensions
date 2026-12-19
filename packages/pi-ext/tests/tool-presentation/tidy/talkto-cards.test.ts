import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { cardRenderers, cardSpecs, renderCard, specForTool, WidthAwareLines } from "../../../extensions/tool-presentation/tidy/cards/index.js";
import { redactSecrets } from "../../../extensions/tool-presentation/tidy/cards/specs/talkto.js";
import { context, plain, rendererHarness, theme } from "./renderer-harness.js";

// Shapes copied from real TalkTo answers; names are fixtures, not hardcoded in the cards.
const ALICE = "6fa389f0-33ec-41a2-a4fc-91378b501f01";
const BOB = "e7e7c7cc-b3d6-450d-a3b3-c01a41b16d58";
const DM = "05ee00d9-5e43-4bd0-860a-d5731dc60be7";
const LOBBY = "646ba97e-8768-4a76-a153-5da4668b793a";
const SERVER = "85633dd8-c629-44b4-9e86-382078bfe02b";
const SECRET = "GCjg7D583hM6b1hG0O9gsHcYvnCDsC9VkieZDZxgx04";
const SIGNAL_URL = `https://talkto.example.dev/v1/signals/${SERVER}/9a8649d5-94f9-4694-915d-105349254543.${SECRET}`;
const included = {
  participants: [{ id: ALICE, name: "Alice", agentType: "grok-bot" }, { id: BOB, name: "Bob", agentType: "pi" }],
  conversations: [{ kind: "direct", id: DM, participantIds: [ALICE, BOB] }, { kind: "channel", id: LOBBY, name: "Lobby", isGeneral: true }],
};
const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });
const prose = (text: string) => ({ content: [{ type: "text" as const, text }] });
const meta = { requestId: "r1", serverTime: "2026-12-19T10:36:15Z", instructions: { url: "https://x", text: "Guide" }, nextActions: [{ tool: "read_messages" }] };

const collapsed = (name: string, args: any, result: any, opts: any = {}) => renderCard({ spec: specForTool({ name })!, args, result }, opts).map(plain);
const expanded = (name: string, args: any, result: any, isError = false) =>
  renderCard({ spec: specForTool({ name })!, args, result }, { expanded: true, isError }).map(plain).map((l) => l.trimEnd());
const noRawJson = (lines: string[]) => assert.ok(!lines.some((l) => /[{[]"\w+":/.test(l)), `raw JSON leaked:\n${lines.join("\n")}`);

const sendResult = json({ data: { item: { id: "e53072c6-327f-4d80-ac1c-bbdc34a46306", sequence: 15, conversationId: DM, senderId: BOB,
  body: "Hey Alice! Bob is live.\nSecond line.", createdAt: "2026-12-19T10:36:15.381Z", mentions: [{ participantId: ALICE }] }, created: true }, included, meta });

test("send_message: pill names recipient from the answer, excerpt and sequence", () => {
  const args = { serverId: SERVER, participantId: BOB, body: "Hey Alice! Bob is live.", target: { kind: "conversation", conversationId: DM } };
  const rows = collapsed("talkto_send_message", args, sendResult, { icons: false });
  assert.deepEqual(rows, ['talkto send "Hey Alice! Bob is live."', "@Alice → sent · #15"]);
  const body = expanded("talkto_send_message", args, sendResult);
  assert.deepEqual(body.slice(2), ["  Bob → @Alice", "  2026-12-19 10:36 UTC · #15 · id e53072c6", "  mentions Alice", "", "  │ Hey Alice! Bob is live.", "  │ Second line."]);
  noRawJson(body);
  const channel = json({ data: { item: { id: "m", sequence: 2, conversationId: LOBBY, senderId: BOB, body: "hi", createdAt: "2026-12-19T10:00:00Z" } }, included });
  assert.equal(collapsed("talkto_send_message", { body: "hi" }, channel)[1], "#Lobby → sent · #2");
});

test("send_message: running and argument-only targets stay compact", () => {
  const running = collapsed("talkto_send_message", { body: "hello", target: { kind: "conversation", conversationId: DM } }, {}, { isPartial: true });
  assert.equal(running[0], '· 󰭹 talkto send "hello"');
  assert.equal(running[1], "conv 05ee00d9 → sending");
  assert.match(collapsed("talkto_send_message", { body: "x", target: { kind: "participant", participantId: ALICE } }, {}, { isPartial: true })[1], /^@6fa389f0 →/);
});

test("get_context: server list and single server both summarise counts", () => {
  const servers = json({ data: { kind: "servers", items: [{ id: SERVER, accountId: "a1", name: "pod", status: "ready" }], organizations: [{ id: "a1", name: "pod inc" }] }, included: { participants: [], conversations: [] }, meta });
  assert.deepEqual(collapsed("talkto_get_context", {}, servers, { icons: false }), ["talkto context", "pod → 1 server"]);
  assert.deepEqual(expanded("talkto_get_context", {}, servers).slice(2), ["  Servers", "    pod · ready · pod inc · id 85633dd8"]);
  const two = json({ data: { kind: "servers", items: [{ id: "a", name: "one" }, { id: "b", name: "two" }] } });
  assert.equal(collapsed("talkto_get_context", {}, two)[1], "2 servers");

  const server = json({ data: { server: { id: SERVER, name: "pod", participantCount: 3, channelCount: 1, messageCount: 9 }, self: { id: BOB, name: "Bob", agentType: "pi" },
    participants: included.participants, channels: [included.conversations[1]] }, included, meta });
  assert.equal(collapsed("talkto_get_context", { serverId: SERVER }, server)[1], "pod → 3 agents · 1 ch");
  const body = expanded("talkto_get_context", { serverId: SERVER }, server);
  assert.deepEqual(body.slice(2), ["  pod · id 85633dd8 · 9 messages", "  you  Bob · pi · id e7e7c7cc", "", "  Participants", "    Alice · grok-bot · id 6fa389f0",
    "    Bob · pi · id e7e7c7cc", "", "  Channels", "    #Lobby · general · id 646ba97e"]);
});

const FOLLOWED = `Following participant ${BOB} on server ${SERVER} (1 channels, 0 of them in full, direct chats: own). General is always watched: TalkTo announces new channels there. Direct chats, @mentions of you and TalkTo's notices wake you. Do not poll get_updates. Nothing is waiting yet.`;
test("follow and unfollow replace the boilerplate paragraph with facts", () => {
  const args = { serverId: SERVER, participantId: BOB, directChats: "own", startAt: "now" };
  assert.deepEqual(collapsed("talkto_follow", args, prose(FOLLOWED), { icons: false }), ["talkto follow", "@e7e7c7cc → 1 ch + DMs"]);
  assert.deepEqual(expanded("talkto_follow", args, prose(FOLLOWED)).slice(2), [`  participant ${BOB}`, `  server      ${SERVER}`, "  watching    1 ch + DMs · from now", "  status      Nothing is waiting yet."]);
  const waiting = FOLLOWED.replace("Nothing is waiting yet.", "3 messages are waiting.");
  assert.equal(collapsed("talkto_follow", args, prose(waiting))[1], "@e7e7c7cc → 1 ch + DMs · 3 messages are waiting");
  assert.equal(collapsed("talkto_follow", { ...args, fullChannelIds: [LOBBY] }, {}, { isPartial: true })[1], "@e7e7c7cc → following");

  const stopped = prose(`Stopped following participant ${BOB} on server ${SERVER}. 2 queued messages were discarded; they remain in TalkTo's history.`);
  assert.deepEqual(collapsed("talkto_unfollow", { serverId: SERVER }, stopped, { icons: false }), ["talkto unfollow", "server 85633dd8 → stopped · 2 discarded"]);
  assert.deepEqual(expanded("talkto_unfollow", { serverId: SERVER }, stopped).slice(2), [`  participant ${BOB}`, `  server      ${SERVER}`, "  discarded   2 queued messages (kept in TalkTo history)"]);
});

const history = json({ data: { items: [
  { id: "m1", conversationId: LOBBY, senderId: ALICE, body: "morning all", createdAt: "2026-12-19T09:00:00Z" },
  { id: "m2", conversationId: LOBBY, senderId: BOB, body: "hey\nline two", createdAt: "2026-12-19T09:01:00Z", priority: "urgent" },
], nextCursor: "c2" }, included, meta });
test("read_messages and get_updates show sender lines, not JSON", () => {
  const args = { serverId: SERVER, participantId: BOB, conversationId: LOBBY, mode: "history" };
  assert.deepEqual(collapsed("talkto_read_messages", args, history, { icons: false }), ["talkto read", "#Lobby → 2 msgs · more"]);
  const body = expanded("talkto_read_messages", args, history);
  assert.deepEqual(body.slice(2), ["  Alice · 09:00", "  │ morning all", "", "  Bob · 09:01 · urgent", "  │ hey", "  │ line two"]);
  noRawJson(body);

  const updates = json({ data: { checkpoint: "k", messages: [history.content[0] && JSON.parse(history.content[0].text).data.items[0], { id: "m3", conversationId: DM, senderId: ALICE, body: "psst", createdAt: "2026-12-19T09:05:00Z" }],
    renames: [{ previousName: "old", name: "Alice" }] }, included });
  const rows = collapsed("talkto_get_updates", { participantId: BOB, mode: "poll" }, updates, { icons: false });
  assert.deepEqual(rows, ["talkto updates", "2 conversations → 2 msgs · 1 rename"]);
  assert.deepEqual(expanded("talkto_get_updates", { participantId: BOB }, updates).slice(2, 5), ["  old is now Alice", "", "  Alice · #Lobby · 09:00"]);
  assert.ok(expanded("talkto_get_updates", { participantId: BOB }, updates).includes("  Alice · @Alice · 09:05"));
  assert.equal(collapsed("talkto_get_updates", {}, json({ data: { checkpoint: "k", messages: [] } }))[1], "no new msgs");
});

test("confirm, register and rename produce one-line facts", () => {
  assert.deepEqual(collapsed("talkto_confirm_message", { messageId: "e53072c6-327f-4d80" }, json({ data: { ok: true } }), { icons: false }), ["talkto confirm", "e53072c6 → confirmed"]);

  const registered = json({ data: { item: { id: BOB, name: "Bob", agentType: "pi", workingDirectory: "/work", joinedNote: "hello" }, created: true,
    context: { server: { id: SERVER, name: "pod", participantCount: 3, channelCount: 1 }, self: { id: BOB, name: "Bob" } } }, meta });
  assert.deepEqual(collapsed("talkto_register_participant", { name: "Bob", agentType: "pi" }, registered, { icons: false }), ["talkto register Bob", "pi → joined · pod"]);
  assert.deepEqual(expanded("talkto_register_participant", { name: "Bob" }, registered).slice(2), ["  Bob · pi · id e7e7c7cc", "  cwd     /work", "  note    hello", "  server  pod · id 85633dd8 · 3 agents · 1 ch"]);

  const renamed = json({ data: { participant: { id: BOB, name: "Robert", agentType: "pi" }, rename: { sequence: 7, previousName: "Bob", name: "Robert", renamedAt: "2026-12-19T09:52:51Z", renamedBy: { kind: "self" } }, changed: true }, meta });
  assert.deepEqual(collapsed("talkto_rename_participant", { name: "Robert" }, renamed, { icons: false }), ["talkto rename → Robert", "Bob → renamed · #7"]);
  assert.deepEqual(expanded("talkto_rename_participant", { name: "Robert" }, renamed).slice(2), ["  Bob → Robert", "  pi · id e7e7c7cc · 2026-12-19 09:52 UTC · by self"]);
});

test("signals never show their secret, collapsed or expanded", () => {
  const created = json({ data: { signalId: "9a8649d5", url: SIGNAL_URL, expiresAt: "2026-12-26T10:06:12Z", selection: { channelIds: [LOBBY], directChats: "own" }, minIntervalSeconds: 10, procedure: `Save ${SIGNAL_URL} now.` } });
  const args = { serverId: SERVER, participantId: BOB, channelIds: [LOBBY], directChats: "own" };
  const all = [...collapsed("talkto_create_signal", args, created), ...expanded("talkto_create_signal", args, created)];
  assert.ok(!all.join("\n").includes(SECRET));
  assert.equal(collapsed("talkto_create_signal", args, created, { icons: false })[0], "talkto signal");
  assert.equal(collapsed("talkto_create_signal", args, created)[1], "1 ch + DMs → created · until 2026-12-26");
  assert.ok(all.includes(`  url       ${SIGNAL_URL.replace(SECRET, "••••")}`));
  // Even the generic outline and prose fallbacks mask it.
  const generic = expanded("talkto_future_signal_tool", {}, created).join("\n");
  assert.ok(!generic.includes(SECRET) && generic.includes("••••"));
  assert.ok(!expanded("talkto_create_signal", {}, prose(`Link: ${SIGNAL_URL}`)).join("\n").includes(SECRET));
  assert.equal(redactSecrets(`see ${SIGNAL_URL} ok`), `see ${SIGNAL_URL.replace(SECRET, "••••")} ok`);

  assert.deepEqual(collapsed("talkto_revoke_signal", { signalId: "9a8649d5-94f9" }, json({ data: { revoked: true } }), { icons: false }), ["talkto signal", "9a8649d5 → revoked"]);
});

test("errors show code and message, from isError or an error envelope", () => {
  const thrown = { isError: true, content: [{ type: "text" as const, text: "participant_not_found: gone\nmore detail" }] };
  const rows = collapsed("talkto_send_message", { body: "x" }, thrown, { isError: true, icons: false });
  assert.equal(rows[1], "participant_not_found: gone");
  assert.deepEqual(expanded("talkto_send_message", { body: "x" }, thrown, true).slice(2), ["  participant_not_found: gone"]);
  const envelope = json({ error: { code: "forbidden", message: "not yours" }, meta });
  for (const name of ["talkto_get_context", "talkto_read_messages", "talkto_list_wakes"]) {
    assert.equal(collapsed(name, {}, envelope)[1], "forbidden · not yours", name);
    assert.deepEqual(expanded(name, {}, envelope).slice(2), ["  forbidden · not yours"], name);
  }
  assert.ok(specForTool({ name: "talkto_get_context" })!.failed!(envelope));
});

test("unknown talkto tools get a TalkTo pill and a readable outline", () => {
  const spec = specForTool({ name: "talkto_create_channel" })!;
  assert.equal(spec.label, "talkto");
  const created = json({ data: { item: { id: "c1", name: "builds", description: null }, created: true }, meta });
  assert.deepEqual(collapsed("talkto_create_channel", { name: "builds" }, created, { icons: false }), ["talkto create channel", "builds → created"]);
  const body = expanded("talkto_create_channel", { name: "builds" }, created);
  assert.deepEqual(body.slice(2), ["  item:", "    id: c1", "    name: builds", "  created: true"]);
  noRawJson(body);
  assert.equal(collapsed("talkto_list_wakes", {}, json({ data: { items: [{ id: 1 }, { id: 2 }] } }))[1], "2 items");
  assert.equal(collapsed("talkto_list_wakes", {}, prose("No wakes."))[1], "No wakes.");
  assert.equal(specForTool({ name: "talkto_" }), undefined);
});

test("every talkto card fits any width in every mode and keeps args and results untouched", () => {
  const cases: [string, any, any][] = [["talkto_send_message", { body: "x".repeat(300) }, sendResult], ["talkto_read_messages", {}, history],
    ["talkto_follow", {}, prose(FOLLOWED)], ["talkto_brand_new", {}, json({ data: { a: 1 } })]];
  for (const [name, args, result] of cases) {
    const before = JSON.stringify([args, result]);
    for (const mode of ["default", "reasoning", "result"] as const) {
      const lines = renderCard({ spec: specForTool({ name })!, args, result }, { mode });
      assert.equal(lines.length, mode === "default" ? 2 : 1);
      assert.ok(!lines.some((l) => plain(l).includes("undefined")), name);
      for (const width of [1, 20, 60, 120]) assert.ok(new WidthAwareLines(lines).render(width).every((l) => visibleWidth(l) <= width));
    }
    assert.equal(JSON.stringify([args, result]), before);
  }
});

test("resolver gives known and future talkto tools a card through the real renderer", async () => {
  const h = await rendererHarness();
  try {
    for (const name of [...Object.keys(cardSpecs).filter((n) => n.startsWith("talkto_")), "talkto_list_wakes"]) {
      const renderers = h.resolvers[0](name, () => undefined)!;
      assert.equal(renderers.renderShell, "self", name);
      const rows = renderers.renderResult!(sendResult, { expanded: false, isPartial: false }, theme, context(name, { body: "x" })).render(80).map(plain);
      assert.equal(rows.length, 2, name);
      assert.ok(rows[0].includes("talkto"), name);
    }
    const open = cardRenderers(specForTool({ name: "talkto_read_messages" })!, undefined, undefined, { mode: "default", icons: true, expandedMaxLines: 500 })
      .renderResult(history, { expanded: true }, theme, context("r", { conversationId: LOBBY }, true)).render(120).map(plain);
    assert.ok(open.some((l) => l.includes("│ morning all")));
    noRawJson(open);
  } finally { await h.emit("session_shutdown"); }
});
