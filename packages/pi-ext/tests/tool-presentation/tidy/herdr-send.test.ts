import test from "node:test";
import assert from "node:assert/strict";
import { herdrChatIncomingSpec, parseHcCommand, parseHcSendCommand, parseIncomingHc } from "../../../extensions/tool-presentation/tidy/cards/specs/herdr.js";
import { buildToolBlock, renderCard } from "../../../extensions/tool-presentation/tidy/cards/card.js";

const stripAnsi = (s: string) => s.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;]*m/g, "");

test("parseHcSendCommand parses standalone hc send calls and ignores compound bash", () => {
  assert.deepEqual(parseHcSendCommand(`hc send t14 "Check the diff"`), {
    target: "t14",
    text: "Check the diff",
    force: false,
    wait: false,
    ifStatus: undefined,
  });

  assert.deepEqual(parseHcSendCommand(`hc --json send --force --if idle --wait vps/t3 'line 1\nline 2'`), {
    target: "vps/t3",
    text: "line 1\nline 2",
    force: true,
    wait: true,
    ifStatus: "idle",
  });

  assert.equal(parseHcSendCommand(`hc run --bg claude && hc send t14 "hi"`), undefined);
  assert.equal(parseHcSendCommand(`hc ls --json`), undefined);
  assert.equal(parseHcSendCommand(`echo "hc send t14 hi"`), undefined);
});

test("parseHcCommand parses hc put and general hc commands", () => {
  assert.deepEqual(parseHcCommand(`hc put t14 /tmp/frame.png`), {
    kind: "put",
    sub: "put",
    target: "t14",
    filePath: "/tmp/frame.png",
  });

  const waitCmd = parseHcCommand(`hc wait t14 --timeout 60`);
  assert.equal(waitCmd?.sub, "wait");
  assert.equal(waitCmd?.target, "t14");

  const runCmd = parseHcCommand(`hc run --bg --name reviewer claude "check diff"`);
  assert.equal(runCmd?.sub, "run");
  assert.equal(runCmd?.name, "reviewer");
});

test("buildToolBlock renders hc send, hc put, and generic hc with clear group labels", () => {
  const sendCollapsed = buildToolBlock(
    "bash",
    { reasoning: "ask reviewer to inspect shim", command: `hc send t14 "Check quoting edge cases"` },
    { content: [{ type: "text", text: "" }] },
    { elapsedMs: 320, expanded: false },
  ).map(stripAnsi);

  assert.equal(sendCollapsed.length, 2);
  assert.match(sendCollapsed[0], /herdr-chat ask reviewer to inspect shim/);
  assert.match(sendCollapsed[1], /@t14 → sent · <1s/);

  const sendExpanded = buildToolBlock(
    "bash",
    { reasoning: "ask reviewer to inspect shim", command: `hc send t14 "Line one\nLine two"` },
    { content: [{ type: "text", text: "" }] },
    { elapsedMs: 320, expanded: true },
  ).map(stripAnsi);

  assert.ok(sendExpanded.some((l) => l.includes("Line one")));
  assert.ok(sendExpanded.some((l) => l.includes("Line two")));
  assert.ok(!sendExpanded.some((l) => l.includes("$ hc send")));

  const putCollapsed = buildToolBlock(
    "bash",
    { reasoning: "send screenshot to reviewer", command: `hc put t14 /tmp/frame.png` },
    { content: [{ type: "text", text: "" }] },
    { elapsedMs: 120, expanded: false },
  ).map(stripAnsi);

  assert.match(putCollapsed[0], /herdr-chat send screenshot to reviewer/);
  assert.match(putCollapsed[1], /@t14 ← frame\.png → attached · <1s/);

  const waitCollapsed = buildToolBlock(
    "bash",
    { reasoning: "wait for reviewer reply", command: `hc wait t14 --timeout 60` },
    { content: [{ type: "text", text: "t14 done, turn 2" }] },
    { elapsedMs: 4200, expanded: false },
  ).map(stripAnsi);

  assert.match(waitCollapsed[0], /herdr wait for reviewer reply/);
  assert.match(waitCollapsed[1], /wait t14 → t14 done, turn 2 · 4s/);
});

test("parseIncomingHc and herdrChatIncomingSpec render incoming <hc from=...> pill", () => {
  const parsed = parseIncomingHc(`<hc from="t1gx AGY Peer">Nice summary!\nReply once.</hc>`);
  assert.deepEqual(parsed, {
    fromAttr: "t1gx AGY Peer",
    fromAddress: "t1gx",
    fromName: "AGY Peer",
    body: "Nice summary!\nReply once.",
  });

  const collapsed = renderCard({ spec: herdrChatIncomingSpec, args: parsed!, result: {} }, { expanded: false }).map(stripAnsi);
  assert.equal(collapsed.length, 2);
  assert.match(collapsed[0], /herdr-chat from @AGY Peer \(t1gx\)/);
  assert.match(collapsed[1], /Nice summary! Reply once\. → received/);

  const expanded = renderCard({ spec: herdrChatIncomingSpec, args: parsed!, result: {} }, { expanded: true }).map(stripAnsi);
  assert.ok(expanded.some((l) => l.includes("Nice summary!")));
  assert.ok(expanded.some((l) => l.includes("Reply once.")));
  assert.ok(!expanded.some((l) => l.includes("<hc from=")));
});

test("cards show the human readable name for a Herdr address, and the address when none is known", async () => {
  const { setAgentNames, agentLabel } = await import("../../../extensions/shared/agent-names.js");
  // Fixture names: the map agent-links builds from `hc`.
  setAgentNames(new Map([["t2zw", "Agent Infra Lead"]]));
  try {
    // The screenshot case: `<hc from="t2zw">` carries no name.
    const parsed = parseIncomingHc(`<hc from="t2zw">File feedback</hc>`);
    const incoming = renderCard({ spec: herdrChatIncomingSpec, args: parsed!, result: {} }, { expanded: false }).map(stripAnsi);
    assert.match(incoming[0], /herdr-chat from @Agent Infra Lead \(t2zw\)/);
    // A name the message carries wins; an unknown address stays as it is.
    assert.equal(agentLabel("t2zw", "Peer"), "@Peer (t2zw)");
    assert.equal(agentLabel("t9"), "@t9");

    const send = buildToolBlock("bash", { reasoning: "ping lead", command: `hc send t2zw "hi"` }, { content: [{ type: "text", text: "" }] }, { elapsedMs: 10, expanded: false }).map(stripAnsi);
    assert.match(send[1], /@Agent Infra Lead \(t2zw\) → sent/);
    const put = buildToolBlock("bash", { reasoning: "share", command: `hc put t2zw /tmp/a.png` }, { content: [{ type: "text", text: "" }] }, { elapsedMs: 10, expanded: false }).map(stripAnsi);
    assert.match(put[1], /@Agent Infra Lead \(t2zw\) ← a\.png/);
    const wait = buildToolBlock("bash", { reasoning: "wait", command: `hc wait t2zw` }, { content: [{ type: "text", text: "done" }] }, { elapsedMs: 10, expanded: false }).map(stripAnsi);
    assert.match(wait[1], /wait @Agent Infra Lead \(t2zw\) → done/);
    const waitUnknown = buildToolBlock("bash", { reasoning: "wait", command: `hc wait t9` }, { content: [{ type: "text", text: "done" }] }, { elapsedMs: 10, expanded: false }).map(stripAnsi);
    assert.match(waitUnknown[1], /wait t9 → done/);

  } finally {
    setAgentNames(new Map());
  }
  // Outside Herdr the map is empty: everything shows the bare address.
  const bare = renderCard({ spec: herdrChatIncomingSpec, args: parseIncomingHc(`<hc from="t2zw">x</hc>`)!, result: {} }, { expanded: false }).map(stripAnsi);
  assert.match(bare[0], /herdr-chat from @t2zw/);
});

test("Pi subagent cards show the launch name plus short id", async () => {
  const names = await import("../../../extensions/shared/agent-names.js");
  const { subagentSpecs } = await import("../../../extensions/tool-presentation/tidy/cards/specs/subagents.js");
  const id = "0a1b2c3d-1111-2222-3333-444455556666";
  names.clearSubagents();
  // Session restore: an Agent call and its result in the branch.
  names.rememberSubagentsFrom([
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "Agent", arguments: { name: "auth-audit", subagent_type: "reviewer" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "c1", details: { agentId: id, status: "background" } } },
  ]);
  try {
    assert.equal(subagentSpecs.Agent.target!({ name: "auth-audit", subagent_type: "reviewer" }, { details: { agentId: id } }), "@auth-audit");
    assert.equal(subagentSpecs.Agent.summary!({ details: { agentId: id, status: "background" } }, {}), "background · 0a1b2c3d");
    assert.equal(subagentSpecs.Agent.target!({ subagent_type: "reviewer" }, {}), "@reviewer");
    assert.equal(subagentSpecs.steer_subagent.target!({ agent_id: id }, {}), "@auth-audit (0a1b2c3d)");
    assert.equal(subagentSpecs.answer_subagent.target!({ agent_id: id }, {}), "@auth-audit (0a1b2c3d)");
    assert.equal(subagentSpecs.get_subagent_result.target!({ agent_id: "ffffffff-1111-2222-3333-444455556666" }, {}), "@ffffffff");
    // Addressed by handle: shown as written, no duplicate.
    assert.equal(subagentSpecs.get_subagent_result.target!({ agent_id: "auth-audit" }, {}), "@auth-audit");
    names.rememberSubagent("abcd1234-0000-0000-0000-000000000000", names.launchName({ subagent_type: "explore" }));
    assert.equal(subagentSpecs.get_subagent_result.target!({ agent_id: "abcd1234-0000-0000-0000-000000000000" }, {}), "@explore (abcd1234)");
  } finally {
    names.clearSubagents();
  }
});
