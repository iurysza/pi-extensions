// Runs the extension inside a real Pi AgentSession with fake models. Each model
// call by the agent reports the next context size from `sizes`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import compactionModel from "../../extensions/compaction-model/main.js";
import { ENTRY_TYPE, UNUSED_ENTRY_TYPE } from "../../extensions/compaction-model/report.js";

type Reply = string | Error;
interface SummaryCall { model: string; text: string; sessionId?: string; signal?: AbortSignal; reply: (reply: Reply) => void }

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const until = async (what: string, check: () => unknown) => {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 5)); }
  assert.fail(`timed out waiting for ${what}`);
};

async function start(options: { sizes: number[]; settings?: object; onTool?: (call: number) => Promise<void> | void; answer?: (call: SummaryCall) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "compaction-session-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const compaction = { enabled: true, reserveTokens: 30_000, keepRecentTokens: 500 };
  const compactionModelSettings = {
    models: [{ model: "fake/sum" }], backgroundThresholdPercent: 55, hardThresholdPercent: 70, ...options.settings,
  };
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction, compactionModel: compactionModelSettings }));

  const summaries: SummaryCall[] = [];
  const events: string[] = [];
  const notices: string[] = [];
  const statuses: (string | undefined)[] = [];
  let agentCalls = 0;
  let toolCalls = 0;
  let bus: any;
  let ctx: any;

  const stream = (model: any, context: any, streamOptions: any) => {
    const out = createAssistantMessageEventStream();
    const send = (content: any[], stopReason: string, tokens: number, errorMessage?: string) => {
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, stopReason, errorMessage, timestamp: Date.now(),
        usage: { input: tokens, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: tokens + 10, cost: { ...cost, total: 0 } } } as any;
      if (stopReason === "error") out.push({ type: "error", reason: "error", error: message });
      else out.push({ type: "done", reason: stopReason as any, message });
      out.end();
    };
    const text = JSON.stringify(context.messages);
    if (model.id !== "agent" || text.includes("<conversation>") || text.includes("# Conversation")) {
      const call: SummaryCall = { model: model.id, text, sessionId: streamOptions?.sessionId, signal: streamOptions?.signal,
        reply: (reply) => (reply instanceof Error ? send([], "error", 0, reply.message) : send([{ type: "text", text: reply }], "stop", 100)) };
      summaries.push(call);
      (options.answer ?? (() => {}))(call);
      if (model.id === "agent") call.reply("SESSION MODEL SUMMARY");
      return out;
    }
    const tokens = options.sizes[agentCalls++];
    const last = agentCalls >= options.sizes.length;
    queueMicrotask(() => send(last ? [{ type: "text", text: "finished" }] : [{ type: "toolCall", id: `t${agentCalls}`, name: "read", arguments: { path: `file${agentCalls}.ts` } }], last ? "stop" : "toolUse", tokens));
    return out;
  };

  const harness = (pi: any) => {
    bus = pi.events;
    pi.registerProvider("fake", { baseUrl: "http://x", apiKey: "x", api: "fake-api", streamSimple: stream,
      models: ["agent", "sum", "sum2"].map((id) => ({ id, name: id, reasoning: false, input: ["text"], cost, contextWindow: 100_000, maxTokens: 1000 })) });
    pi.registerTool({ name: "read", label: "read", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } },
      execute: async () => { toolCalls++; await options.onTool?.(toolCalls); return { content: [{ type: "text", text: `result ${toolCalls} ${"r".repeat(4000)}` }], details: {} }; } });
    pi.on("session_start", (_e: any, c: any) => { ctx = c; });
    // Stands in for pi-agy-acp, which adds native file activity here.
    pi.on("session_before_compact", (e: any) => { events.push(`before:${e.reason}`); e.preparation.fileOps.edited.add("native.ts"); });
    pi.on("session_compact", (e: any) => { events.push(`compact:${e.fromExtension}`); });
  };
  const settingsManager = SettingsManager.inMemory({ compaction, retry: { enabled: false } } as any);
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, extensionFactories: [harness, compactionModel],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(dir) });
  const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t };
  await session.bindExtensions({ uiContext: { theme, notify: (m: string) => notices.push(m), setStatus: (_k: string, t?: string) => statuses.push(t), setWidget: () => {} } } as any);
  await session.setModel(ctx.modelRegistry.find("fake", "agent"));

  const custom = (type: string) => session.sessionManager.getEntries().filter((e: any) => e.type === "custom" && e.customType === type).map((e: any) => e.data);
  return {
    session, summaries, events, notices, statuses,
    ctx: () => ctx,
    reports: () => custom(ENTRY_TYPE),
    unused: () => custom(UNUSED_ENTRY_TYPE),
    compactions: () => session.sessionManager.getEntries().filter((e: any) => e.type === "compaction") as any[],
    dir,
    settingsChanged: () => bus.emit("compaction-model:settings-changed", {}),
    status: async () => { notices.length = 0; await session.prompt("/compact-model"); return notices[0]; },
    async close() {
      session.dispose();
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
type Harness = Awaited<ReturnType<typeof start>>;
const scenario = (name: string, options: () => Parameters<typeof start>[0], run: (h: Harness) => Promise<void>) =>
  test(name, async () => { const h = await start(options()); try { await run(h); } finally { await h.close(); } });

const answerAll = (text: string) => (call: SummaryCall) => { if (call.model !== "agent") call.reply(text); };
// Lets background work finish before the agent's next model call.
const pause = () => new Promise<void>((r) => setTimeout(r, 40));

scenario("a summary prepared mid-run is applied mid-run, and later turns survive",
  () => ({ sizes: [1000, 56_000, 60_000, 75_000, 2000], onTool: pause, answer: answerAll("PREPARED") }),
  async (h) => {
    await h.session.prompt("start here");
    assert.deepEqual(h.events, ["before:threshold", "compact:true"]);
    assert.ok(h.summaries.every((s) => s.sessionId === `${h.ctx().sessionManager.getSessionId()}:compact`));
    const [compaction] = h.compactions();
    assert.match(compaction.summary, /<session-start verbatim>\nstart here/);
    assert.match(compaction.summary, /PREPARED/);
    assert.match(compaction.summary, /<modified-files>\nnative\.ts/);
    assert.ok(compaction.details.modifiedFiles.includes("native.ts"));
    assert.ok(compaction.details.readFiles.includes("file1.ts"));
    // The two turns after the copy were never sent to the summary model.
    const context = JSON.stringify(h.session.sessionManager.buildSessionProjection().messages);
    for (const kept of ["result 3", "result 4", "finished"]) assert.ok(context.includes(kept), kept);
    assert.ok(!h.summaries.some((s) => s.text.includes("result 3")));
    const [report] = h.reports();
    assert.equal(report.kind, "used");
    assert.ok(report.prepared.agoMs >= 30 && report.prepared.waitedMs < 30, JSON.stringify(report.prepared));
    assert.deepEqual(h.unused(), []);
    assert.ok(h.statuses.includes("summary: preparing") && h.statuses.includes("summary: ready"));
    assert.equal(h.statuses.at(-1), undefined);
    assert.match(await h.status(), /idle · 1 applied, 0 unused/);
  });

{
  let held: SummaryCall[] = [];
  scenario("compaction waits for the running job instead of starting another",
    () => { held = []; return { sizes: [1000, 56_000, 75_000, 2000], onTool: pause, answer: (c) => { held.push(c); } }; },
    async (h) => {
      const run = h.session.prompt("go");
      await until("the hook", () => h.events.length === 1);
      await pause();
      const before = held.length;
      assert.equal(before, 1);
      // A split turn makes Pi's compact() call the model once per part.
      const answering = setInterval(() => { while (held.length) held.shift()!.reply("LATE"); }, 5);
      try { await run; } finally { clearInterval(answering); }
      assert.match(h.compactions()[0].summary, /LATE/);
      assert.equal(h.reports()[0].attempts.length, 1);
      assert.ok(h.reports()[0].prepared.waitedMs >= 30);
    });

  scenario("Escape stops the run or the wait, but never the job",
    () => { held = []; return { sizes: [1000, 56_000, 75_000, 2000, 2000], onTool: pause, answer: (c) => { held.push(c); } }; },
    async (h) => {
      const run = h.session.prompt("go");
      await until("the hook", () => h.events.length === 1);
      await h.session.abort();
      await run;
      assert.equal(h.compactions().length, 0);
      assert.equal(held[0].signal!.aborted, false);
      assert.match(await h.status(), /preparing/);
      // Still over the hard threshold, so agent_end compacts again and picks up the same job.
      await until("the second hook", () => h.events.includes("before:manual"));
      const answering = setInterval(() => { while (held.length) held.shift()!.reply("KEPT GOING"); }, 5);
      try { await until("compaction", () => h.compactions().length === 1 && h.reports().length === 1); } finally { clearInterval(answering); }
      assert.match(h.compactions()[0].summary, /KEPT GOING/);
      assert.equal(h.reports()[0].attempts.length, 1);
      assert.ok(h.reports()[0].prepared);
      assert.deepEqual(h.unused(), []);
    });

  scenario("/compact with instructions cancels the job and writes a new summary",
    () => { held = []; return { sizes: [1000, 56_000, 57_000], onTool: pause, answer: (c) => { held.push(c); } }; },
    async (h) => {
      await h.session.prompt("go");
      const job = held.shift()!;
      const answering = setInterval(() => { while (held.length) held.shift()!.reply("FOCUSED"); }, 5);
      try { await h.session.compact("keep the API names"); } finally { clearInterval(answering); }
      assert.equal(job.signal!.aborted, true);
      assert.match(h.compactions()[0].summary, /FOCUSED/);
      assert.ok(h.summaries.slice(1).every((s) => s.text.includes("keep the API names")));
      assert.equal(h.unused()[0].why, "/compact had instructions");
      assert.equal(h.reports()[0].prepared, undefined);
    });

  scenario("quitting cancels the job",
    () => { held = []; return { sizes: [1000, 56_000, 57_000], onTool: pause, answer: (c) => { held.push(c); } }; },
    async (h) => {
      await h.session.prompt("go");
      await (h.session as any)._extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      assert.equal(held[0].signal!.aborted, true);
      assert.deepEqual(h.unused().map((u) => u.state), ["preparing"]);
    });
}

scenario("a branch switch drops the summary",
  () => ({ sizes: [1000, 56_000, 57_000, 2000, 2000], onTool: pause, answer: answerAll("OLD BRANCH") }),
  async (h) => {
    await h.session.prompt("go");
    await until("ready", async () => /· ready ·/.test(await h.status()));
    const manager = h.session.sessionManager;
    manager.branch(manager.getBranch().find((e: any) => e.message?.role === "toolResult")!.id);
    await h.session.prompt("another way");
    assert.equal(h.unused()[0].why, "the branch changed");
    assert.equal(h.unused()[0].state, "ready");
  });

scenario("a summary that no longer fits is replaced by a fresh one",
  () => ({ sizes: [1000, 56_000, 57_000], onTool: pause, answer: answerAll("S".repeat(400_000)) }),
  async (h) => {
    await h.session.prompt("go");
    await until("ready", async () => /· ready ·/.test(await h.status()));
    // Shrink the window so the limit falls to 1,000 tokens, below the kept turns.
    h.session.agent.state.model = { ...h.session.agent.state.model, contextWindow: 31_000 };
    await h.session.compact();
    assert.equal(h.unused()[0].why, "it no longer fits");
    assert.equal(h.reports()[0].prepared, undefined);
  });

scenario("a stale prepared summary is rejected on manual /compact even on a 1M context window",
  () => ({ sizes: [1000, 56_000, 57_000, 58_000, 59_000, 60_000, 61_000], onTool: pause, answer: answerAll("STALE-OR-FRESH") }),
  async (h) => {
    // Expand the context window to 1M so the old `fits` check alone would accept a huge kept backlog.
    h.session.agent.state.model = { ...h.session.agent.state.model, contextWindow: 1_000_000 };
    await h.session.prompt("initial work");
    await h.session.prompt("/compact-model prepare");
    await until("ready", async () => /· ready ·/.test(await h.status()));
    // Add many turns after the summary was prepared so keptTokens drifts far past keepRecentTokens (500).
    for (let i = 0; i < 6; i++) {
      h.session.sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: `extra turn ${i} ` + "z".repeat(4000) }],
        timestamp: Date.now(),
      } as any);
    }
    const callsBefore = h.summaries.length;
    await h.session.compact();
    assert.ok(h.summaries.length > callsBefore, "manual /compact must write a fresh summary instead of reusing the drifted one");
    assert.equal(h.unused()[0].why, "too many turns added since summary was prepared");
    assert.equal(h.reports()[0].prepared, undefined);
  });

scenario("the second model is used when the first fails",
  () => ({ sizes: [1000, 56_000, 75_000, 2000], onTool: pause, settings: { models: [{ model: "fake/sum" }, { model: "fake/sum2" }] },
    answer: (c) => { if (c.model === "sum") c.reply(new Error("502 relay")); else if (c.model === "sum2") c.reply("SECOND"); } }),
  async (h) => {
    await h.session.prompt("go");
    const [report] = h.reports();
    assert.equal(report.model, "fake/sum2");
    assert.match(report.attempts[0].error, /502 relay/);
    assert.match(h.compactions()[0].summary, /SECOND/);
  });

scenario("when every model fails, nothing pops up until Pi's own model takes over",
  () => ({ sizes: [1000, 56_000, 57_000, 75_000, 2000], onTool: pause, answer: (c) => { if (c.model !== "agent") c.reply(new Error("relay down")); } }),
  async (h) => {
    let noticesBefore: string[] | undefined;
    h.session.subscribe((e: any) => { if (e.type === "compaction_start") noticesBefore = [...h.notices]; });
    await h.session.prompt("go");
    assert.deepEqual(noticesBefore, []);
    assert.match(h.compactions()[0].summary, /SESSION MODEL SUMMARY/);
    assert.equal(h.reports()[0].kind, "fallback");
    assert.match(h.notices[0], /fell back to the session model: .*relay down/);
    assert.match(await h.status(), /Last error: .*relay down/);
  });

scenario("a custom prompt makes one call and keeps the parts code owns",
  () => ({ sizes: [1000, 56_000, 75_000, 2000], onTool: pause, settings: { prompt: "MY PROMPT" }, answer: answerAll("CUSTOM") }),
  async (h) => {
    await h.session.prompt("start here");
    assert.equal(h.summaries.length, 1);
    assert.match(h.summaries[0].text, /MY PROMPT/);
    const { summary } = h.compactions()[0];
    for (const part of [/start here/, /CUSTOM/, /<modified-files>\nnative\.ts/, /<summary-note>/]) assert.match(summary, part);
  });

scenario("a preset is sent to the summary model and named in the status",
  () => ({ sizes: [1000, 56_000, 75_000, 2000], onTool: pause, settings: { promptPreset: "factory-anchored" }, answer: answerAll("ANCHORED") }),
  async (h) => {
    await h.session.prompt("start here");
    assert.equal(h.summaries.length, 1);
    assert.match(h.summaries[0].text, /## Session Intent/);
    assert.match(h.compactions()[0].summary, /ANCHORED/);
    assert.match(await h.status(), /^Prompt: Factory anchored \(preset\)$/m);
    override(h, { prompt: "mine" });
    assert.match(await h.status(), /^Prompt: custom$/m);
    writeFileSync(join(h.dir, "p.md"), "from a file");
    override(h, { promptFile: "p.md" });
    assert.match(await h.status(), /^Prompt: p\.md$/m);
    override(h, { promptPreset: null });
    assert.match(await h.status(), /^Prompt: Pi's$/m);
  });

// Longer than the 250 ms idle poll that used to start the second compaction.
const afterSettling = () => new Promise<void>((r) => setTimeout(r, 600));

// Seen live on 2026-12-26: 140.8k -> prepared summary applied, then a second "threshold" compaction from 53.4k.
scenario("a final reply over both thresholds compacts once, not twice",
  () => ({ sizes: [1000, 56_000, 57_000, 75_000], onTool: pause, answer: answerAll("PREPARED") }),
  async (h) => {
    await h.session.prompt("go");
    await afterSettling();
    assert.deepEqual(h.events, ["before:threshold", "compact:true"]);
    assert.equal(h.compactions().length, 1);
    assert.equal(h.reports().length, 1);
    assert.ok(h.reports()[0].prepared);
  });

scenario("a final reply over only the hard threshold still compacts once",
  () => ({ sizes: [1000, 65_000], onTool: pause, settings: { hardThresholdPercent: 60, backgroundThresholdPercent: null }, answer: answerAll("HARD") }),
  async (h) => {
    await h.session.prompt("go");
    await afterSettling();
    assert.deepEqual(h.events, ["before:manual", "compact:true"]);
    assert.equal(h.reports()[0].reason, "threshold");
  });

test("agent_end does not compact again right after a compaction", async () => {
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "compaction-agent-end-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ compactionModel: { model: "fake/sum", hardThresholdPercent: 70 } }));
    const handlers: Record<string, (event: object, ctx: object) => Promise<void>> = {};
    compactionModel({ on: (name: string, handler: any) => { handlers[name] = handler; }, events: { on() {} }, registerEntryRenderer() {}, registerCommand() {} } as any);
    let leaf = "compaction";
    let compactions = 0;
    const ctx = {
      cwd: dir, hasUI: false, isProjectTrusted: () => false, isIdle: () => true,
      getContextUsage: () => ({ tokens: 90_000, contextWindow: 100_000 }),
      sessionManager: { getLeafEntry: () => ({ type: leaf }) },
      compact: ({ onComplete }: any) => { compactions++; onComplete(); },
    };
    await handlers.agent_end({}, ctx);
    await pause();
    assert.equal(compactions, 0);
    leaf = "message";
    await handlers.agent_end({}, ctx);
    await pause();
    assert.equal(compactions, 1);
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

scenario("without a background threshold nothing runs early",
  () => ({ sizes: [1000, 56_000, 75_000, 2000], onTool: pause, settings: { backgroundThresholdPercent: null }, answer: answerAll("ON TIME") }),
  async (h) => {
    await h.session.prompt("go");
    assert.match(h.compactions()[0].summary, /ON TIME/);
    assert.equal(h.reports()[0].prepared, undefined);
    assert.ok(!h.statuses.includes("summary: preparing"));
  });

const override = (h: Harness, value: object) => writeFileSync(join(h.dir, "pi-compaction-model.json"), JSON.stringify(value));

scenario("prepare writes the summary on demand, and compaction uses it",
  () => ({ sizes: [1000, 20_000, 21_000], onTool: pause, answer: (c) => { if (c.model !== "agent") setTimeout(() => c.reply("ON DEMAND"), 30); } }),
  async (h) => {
    await h.session.prompt("/compact-model prepare");
    assert.match(h.notices.at(-1)!, /Nothing to prepare/);
    await h.session.prompt("go");
    assert.equal(h.summaries.length, 0);
    await h.session.prompt("/compact-model prepare");
    assert.match(h.notices.at(-1)!, /Preparing the compaction summary with fake\/sum/);
    await h.session.prompt("/compact-model prepare");
    assert.match(h.notices.at(-1)!, /already being prepared/);
    await until("ready", async () => /· ready ·/.test(await h.status()));
    await h.session.prompt("/compact-model prepare");
    assert.match(h.notices.at(-1)!, /is ready/);
    const calls = h.summaries.length;
    await h.session.compact();
    assert.equal(h.summaries.length, calls);
    assert.match(h.compactions()[0].summary, /ON DEMAND/);
    assert.ok(h.reports()[0].prepared);
  });

scenario("prepare says so when it fails or custom compaction is off",
  () => ({ sizes: [1000, 20_000, 21_000], onTool: pause, answer: (c) => { c.reply(new Error("relay down")); } }),
  async (h) => {
    await h.session.prompt("go");
    await h.session.prompt("/compact-model prepare");
    await until("the failure", () => h.notices.some((n) => /Could not prepare.*relay down/.test(n)));
    override(h, { enabled: false });
    await h.session.prompt("/compact-model prepare");
    assert.match(h.notices.at(-1)!, /Custom compaction is off/);
    await h.session.prompt("/compact-model nonsense");
    assert.match(h.notices.at(-1)!, /Unknown option/);
  });

scenario("changed settings drop a ready summary and apply at once",
  () => ({ sizes: [1000, 56_000, 57_000], onTool: pause, settings: { compactOnExitMinTokens: 100_000 }, answer: answerAll("OLD SETTINGS") }),
  async (h) => {
    await h.session.prompt("go");
    await until("ready", async () => /· ready ·/.test(await h.status()));
    const before = await h.status();
    assert.match(before, /Compact on exit: from 100,000 tokens/);
    assert.match(before, /Your overrides: none/);
    override(h, { models: [{ model: "fake/sum2" }], compactOnExitMinTokens: null });
    h.settingsChanged();
    assert.equal(h.unused()[0].why, "settings changed");
    assert.equal(h.statuses.at(-1), undefined);
    const after = await h.status();
    assert.match(after, /sum2/);
    assert.match(after, /Compact on exit: off/);
    assert.match(after, /Your overrides: active \(.*pi-compaction-model\.json\)/);
  });

scenario("settings changed while compaction waits are used for that compaction",
  () => ({ sizes: [1000, 56_000, 57_000], onTool: pause, answer: (c) => { if (c.model === "sum2") c.reply("NEW MODEL"); } }),
  async (h) => {
    await h.session.prompt("go");
    const compacting = h.session.compact();
    await until("the hook", () => h.events.length === 1);
    await pause();
    override(h, { models: [{ model: "fake/sum2" }] });
    h.settingsChanged();
    await compacting;
    assert.equal(h.summaries[0].signal!.aborted, true);
    assert.match(h.compactions()[0].summary, /NEW MODEL/);
    assert.equal(h.reports()[0].model, "fake/sum2");
  });
