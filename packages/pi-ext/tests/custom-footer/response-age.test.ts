import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import customFooter, {
  formatResponseTime,
  nextResponseAgeTickMs,
} from "../../extensions/custom-footer/custom-footer.js";

test("nextResponseAgeTickMs ticks per second, then per minute, hour and day", () => {
  const end = 1_000_000;
  assert.equal(nextResponseAgeTickMs(end, end), 1_000);
  assert.equal(nextResponseAgeTickMs(end, end + 400), 600);
  assert.equal(nextResponseAgeTickMs(end, end + 59_000), 1_000);
  assert.equal(nextResponseAgeTickMs(end, end + 60_000), 60_000);
  assert.equal(nextResponseAgeTickMs(end, end + 27 * 60_000 + 12_000), 48_000);
  assert.equal(nextResponseAgeTickMs(end, end + 3_600_000 + 5), 3_600_000 - 5);
  assert.equal(nextResponseAgeTickMs(end, end + 2 * 86_400_000), 86_400_000);
  // Clock skew: a future end time behaves like a fresh response.
  assert.equal(nextResponseAgeTickMs(end, end - 5_000), 1_000);
});

test("the tick lands exactly where the label changes", () => {
  const end = 0;
  for (const now of [0, 999, 59_999, 60_000, 61_500, 3_599_999, 3_600_000, 86_399_000]) {
    const next = now + nextResponseAgeTickMs(end, now);
    assert.notEqual(formatResponseTime(end, next), formatResponseTime(end, now), `at ${now}`);
    assert.equal(formatResponseTime(end, next - 1), formatResponseTime(end, now), `before ${next}`);
  }
});

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10_000_000 });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
    events: { on: () => () => {}, emit() {} },
    getThinkingLevel: () => "high",
  };
  let renders = 0;
  const tui = { requestRender: () => { renders++; } };
  const ctx = {
    cwd: "/tmp",
    isProjectTrusted: () => false,
    sessionManager: { getBranch: () => [] },
    ui: {
      setFooter() {},
      setWidget(_key: string, factory: unknown) {
        if (typeof factory === "function") factory(tui, { fg: (_r: string, s: string) => s });
      },
    },
  };
  customFooter(pi as never, () => ({
    async reload() {},
    getCompactionSettings: () => ({ enabled: false, reserveTokens: 0 }),
  }));
  const fire = async (event: string) => { await handlers.get(event)?.({}, ctx); };
  t.after(() => fire("session_shutdown"));
  // Mock tick() does not run timers re-armed inside a callback, so advance in 1 s steps.
  const advance = (ms: number) => { for (let i = 0; i < ms; i += 1_000) t.mock.timers.tick(1_000); };
  return { fire, advance, renders: () => renders };
}

test("an idle footer renders once per minute after the first minute", async (t) => {
  const h = harness(t);
  await h.fire("session_start");
  h.advance(60 * 60_000);
  assert.equal(h.renders(), 0, "no response yet: no timer");

  await h.fire("agent_end");
  const base = h.renders();
  h.advance(59_000);
  assert.equal(h.renders() - base, 59, "seconds are shown: one render per second");
  h.advance(1_000);
  const atMinute = h.renders();
  h.advance(26 * 60_000);
  assert.equal(h.renders() - atMinute, 26, "minutes are shown: one render per minute");
});

test("shutdown stops the response-age timer", async (t) => {
  const h = harness(t);
  await h.fire("session_start");
  await h.fire("agent_end");
  await h.fire("session_shutdown");
  const count = h.renders();
  h.advance(10 * 60_000);
  assert.equal(h.renders(), count);
});
