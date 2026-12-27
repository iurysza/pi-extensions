import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { layoutCommand } from "../../../extensions/tool-presentation/tidy/cards/command.js";
import { createTidyExtension } from "../../../extensions/tool-presentation/tidy/index.js";

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const squash = (text: string) => text.replace(/\s+/g, "");
const rowsOf = (command: string, width?: number) => layoutCommand(command, width).map(plain);
const theme = { bg: (_name: string, text: string) => text, fg: (_name: string, text: string) => text };
const LONG = "export PATH=/tmp/hctl-lab/n22/node-v22.19.0-darwin-arm64/bin:~/.blood/bin:$PATH; cd /Users/me/dev/worktrees/pi-extensions/herdr-ctl && for i in 1 2 3; do npm test 2>&1 | tail -5; done";

async function bashTool(limit = 500): Promise<any> {
  const tools = new Map<string, any>();
  await createTidyExtension({
    loadState: () => ({ enabled: true, source: "default" }),
    loadMode: () => "default",
    loadIcons: () => false,
    loadExpandedMaxLines: () => limit,
    createIntegration: () => ({
      async initialize() { return { skipTidyTools: new Set(), commit() {} }; },
    }) as any,
  })({
    on() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
  } as any);
  return tools.get("bash");
}

function render(tool: any, args: any, state: "running" | "finished", expanded: boolean, width: number, isError = false): string[] {
  const context = { args, toolCallId: `${state}-${expanded}`, isPartial: state === "running", expanded, isError, invalidate() {} };
  const component = state === "running"
    ? tool.renderCall(args, theme, context)
    : tool.renderResult({ content: [{ type: "text", text: "output line" }] }, { expanded, isPartial: false }, theme, context);
  return component.render(width).map((row: string) => plain(row).trimEnd());
}

for (const state of ["running", "finished"] as const) {
  test(`${state} bash: collapsed stays compact, expanded shows the whole command`, async () => {
    const tool = await bashTool();
    const args = { command: LONG, reasoning: "check stability" };
    const collapsed = render(tool, args, state, false, 80);
    assert.equal(collapsed.length, 2);
    assert.match(collapsed[1], /^export PATH=.*… → /);

    for (const width of [1, 8, 15, 16, 24, 40, 80, 120, 400]) {
      const rows = render(tool, args, state, true, width);
      assert.ok(rows.every((row) => visibleWidth(row) <= width), `width ${width}`);
      if (width >= 16) assert.ok(squash(rows.join("")).includes(squash(LONG)), `complete at width ${width}`);
    }
    const expanded = render(tool, args, state, true, 80);
    assert.ok(!expanded.some((row) => row.includes("…")), "no clipped copy remains");
    assert.match(expanded[0], /check stability/);
    assert.equal(expanded[1], state === "running" ? "→ preparing" : "→ done");
    assert.equal(expanded.includes("  output line"), state === "finished");
  });

  test(`${state} bash without reasoning does not repeat a clipped command`, async () => {
    const rows = render(await bashTool(), { command: LONG }, state, true, 60);
    assert.match(rows[0], /bash → /);
    assert.match(rows[1], /^  \$ export/);
    assert.ok(!rows.some((row) => row.includes("…")));
  });

  test(`${state} hc commands also show in full`, async () => {
    const tool = await bashTool();
    const command = `hc exec t2zw ${"argument ".repeat(20).trim()}`;
    assert.equal(render(tool, { command }, state, false, 60).length, 2);
    assert.ok(squash(render(tool, { command }, state, true, 60).join("")).includes(squash(command)));
    const message = render(tool, { command: `hc send t2zw "first line\nsecond line"` }, state, true, 60);
    assert.ok(message.includes("  first line") && message.includes("  second line"));
  });
}

test("failed bash keeps the full command, and the output limit never cuts it", async () => {
  const command = Array.from({ length: 12 }, (_, i) => `echo ${i}`).join("\n");
  const rows = render(await bashTool(3), { command, reasoning: "fail" }, "finished", true, 80, true);
  assert.equal(rows[1], "→ error");
  assert.ok(rows.includes("    echo 11"));
  assert.ok(rows.includes("  output line"));
});

test("a long line breaks after operators and indents piped commands", () => {
  assert.deepEqual(rowsOf(LONG, 80).slice(0, 6), [
    "  $ export",
    "      PATH=/tmp/hctl-lab/n22/node-v22.19.0-darwin-arm64/bin:~/.blood/bin:$PATH;",
    "    cd /Users/me/dev/worktrees/pi-extensions/herdr-ctl &&",
    "    for i in 1 2 3;",
    "    do npm test 2>&1 |",
    "      tail -5;",
  ]);
});

test("a command that fits, and its own newlines and indentation, stay as written", () => {
  assert.deepEqual(rowsOf("a && b; c | d", 40), ["  $ a && b; c | d"]);
  assert.deepEqual(rowsOf("if x; then\n  y\n\nfi\n", 40), ["  $ if x; then", "      y", "    ", "    fi"]);
});

test("operators inside quotes, substitutions, tests, comments and heredocs do not split", () => {
  const breaks = (command: string) => rowsOf(command, 60).length - rowsOf(command).length;
  const filler = "x".repeat(25);
  // Each command wraps at spaces; none may end a row on a protected operator.
  for (const protectedPart of [
    `'a; b' ${filler} ${filler}`,
    `"a; $(echo "b; c") d; e" ${filler} ${filler}`,
    `$(a; b) ${filler} ${filler}`,
    "`a; b` " + `${filler} ${filler}`,
    `\${v//;/ } ${filler} ${filler}`,
    `$'it\\'s; b' ${filler} ${filler}`,
    `a \\; b ${filler} ${filler}`,
    `# a; b ${filler} ${filler}`,
  ]) {
    const rows = rowsOf(`echo ${protectedPart}`, 60);
    assert.ok(!rows.some((row) => row.endsWith(";")), protectedPart);
    assert.ok(breaks(`echo ${protectedPart}`) > 0);
  }
  const body = `one; two ${filler} ${filler}`;
  const heredoc = rowsOf(`git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"; echo ${filler} && echo ${filler}${filler}`, 60);
  assert.ok(heredoc.some((row) => row.startsWith("    one; two x")), "heredoc body only wraps");
  assert.ok(heredoc.includes(`    )";`), "splitting resumes after the heredoc");
});

test("wide glyphs, tabs, control characters and unbroken tokens never overflow", () => {
  const command = `printf '\t日本語日本語日本語 🎉🎉🎉 \x1b[31m\r'; ${"z".repeat(200)}`;
  for (let width = 1; width <= 60; width++) {
    const rows = layoutCommand(command, width);
    assert.ok(rows.every((row) => visibleWidth(row) <= width), `width ${width}`);
    assert.ok(rows.every((row) => !/[\t\r]/.test(row) && !plain(row).includes("\x1b")));
  }
  assert.equal(rowsOf(command, 40).join("").match(/z/g)!.length, 200);
});
