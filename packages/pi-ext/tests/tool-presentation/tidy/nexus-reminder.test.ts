import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { NEXUS_REMINDER_MSG_TYPE } from "../../../extensions/shared/nexus-reminder.js";
import { createTidyExtension } from "../../../extensions/tool-presentation/tidy/index.js";
import { plain } from "./renderer-harness.js";

test("a reminder message renders as a card, not as raw text", async () => {
  const renderers = new Map<string, any>();
  await createTidyExtension({
    loadState: () => ({ enabled: true, source: "default" }), loadMode: () => "default", loadIcons: () => true, loadChill: () => false,
    createIntegration: () => ({
      async initialize() { return { skipTidyTools: new Set(), commit() {} } as any; },
      async run() { throw new Error("not used"); },
    }),
  })({
    on() {}, registerCommand() {}, registerShortcut() {}, registerTool() {}, registerToolRenderer() {}, getAllTools: () => [],
    registerMessageRenderer: (name: string, renderer: any) => renderers.set(name, renderer),
    events: { on() {}, emit() {} },
  } as any);
  const render = renderers.get(NEXUS_REMINDER_MSG_TYPE);
  assert.ok(render);
  const theme = { bg: (_name: string, text: string) => text, fg: (_name: string, text: string) => text } as any;
  const id = "rem--lab--a1b2c3";
  const message = {
    content: `[clockwork-reminder id=${id} scheduled=15:56] Check the deploy\nthen report`,
    details: { deliveryId: `${id}@after`, reminderId: id, scheduled: "15:56", message: "Check the deploy\nthen report" },
  };
  const collapsed = render(message, { expanded: false }, theme).render(80).map(plain).join("\n");
  assert.match(collapsed, /reminder · 15:56/);
  assert.match(collapsed, /Check the deploy/);
  assert.doesNotMatch(collapsed, /clockwork-reminder/);
  const expanded = render(message, { expanded: true }, theme).render(80).map(plain).join("\n");
  assert.match(expanded, /then report/);
  assert.ok(expanded.includes(id));
  for (const width of [20, 40, 120]) {
    for (const open of [false, true]) {
      for (const line of render(message, { expanded: open }, theme).render(width)) assert.ok(visibleWidth(line) <= width);
    }
  }
});
