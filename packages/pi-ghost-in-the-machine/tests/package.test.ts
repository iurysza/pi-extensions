import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ghostExtension from "../src/index.js";

const root = process.cwd();

function read(relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

test("Pi manifest loads the standalone extension", () => {
  const manifest = JSON.parse(read("package.json")) as {
    name: string;
    pi: { extensions: string[] };
    files: string[];
  };

  assert.equal(manifest.name, "@iurysza/pi-ghost-in-the-machine");
  assert.deepEqual(manifest.pi.extensions, ["./src/index.ts"]);
  for (const required of [
    "src",
    "scripts/ghost-state.sh",
    "scripts/setup.sh",
    "scripts/sidebar-watcher.mjs",
    "scripts/watch-sidebar.sh",
    "shaders",
    "herdr-plugin.toml",
    "README.md",
    "LICENSE",
    "NOTICE",
  ]) {
    assert.ok(manifest.files.includes(required), `missing package file entry: ${required}`);
  }
});

test("every state has a direct command that drives the controller", async () => {
  const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
  const calls: string[][] = [];
  ghostExtension({
    on() {},
    registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => commands.set(name, command),
    exec: async (_command: string, args: string[]) => {
      calls.push(args.slice(1));
      return { code: 0, stdout: "", stderr: "" };
    },
  } as never);
  const ctx = { ui: { notify() {} } };
  for (const [command, expected] of [
    ["ghost-idle", ["set", "idle"]],
    ["ghost-thinking", ["set", "thinking"]],
    ["ghost-working", ["set", "working"]],
    ["ghost-done", ["set", "done"]],
    ["ghost-error", ["set", "error"]],
    ["ghost-status", ["status"]],
    ["ghost-off", ["set", "off"]],
    ["ghost-disable", ["clear"]],
    ["ghost-on", ["set", "error"]], // restores the last requested state
  ] as const) {
    await commands.get(command)!.handler("", ctx);
    assert.deepEqual(calls.at(-1), expected, command);
  }
});

test("generated shaders force the expected lifecycle states", () => {
  const states = {
    idle: 0,
    thinking: 1,
    working: 2,
    done: 3,
    error: 4,
  } as const;

  for (const [state, value] of Object.entries(states)) {
    const shader = read(`shaders/variants/${state}.glsl`);
    assert.match(shader, new RegExp(`const int FORCED_STATE = ${value};`));
    assert.doesNotMatch(shader, /const int FORCED_STATE = -1;/);
  }
});

test("controller defaults to ~/.local/state and signals Ghostty to reload", async () => {
  const home = mkdtempSync(join(tmpdir(), "ghost-reload-"));
  // A stand-in for Ghostty: exits 0 only when it receives SIGUSR2.
  const ghostty = spawn(process.execPath, ["-e", "process.on('SIGUSR2', () => process.exit(0)); setTimeout(() => process.exit(1), 10000); console.log('ready')"]);
  try {
    await once(ghostty.stdout, "data");
    // Shadows the real pgrep, so a running Ghostty is never signalled.
    writeFileSync(join(home, "pgrep"), `#!/bin/sh\necho ${ghostty.pid}\n`);
    chmodSync(join(home, "pgrep"), 0o755);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, HERDR_ENV: "0" };
    delete env.XDG_STATE_HOME;
    delete env.GHOSTTY_RELOAD_ENABLED;
    const exited = once(ghostty, "exit");
    execFileSync("bash", [join(root, "scripts/ghost-state.sh"), "apply", "thinking"], { env });
    assert.deepEqual(await exited, [0, null]);
    assert.equal(readFileSync(join(home, ".local/state/ghost-in-the-machine/active.state"), "utf8"), "thinking\n");
  } finally {
    ghostty.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
});

test("controller writes a bundled shader path into the runtime fragment", () => {
  const stateHome = mkdtempSync(join(tmpdir(), "ghost-state-"));
  try {
    execFileSync("bash", [join(root, "scripts/ghost-state.sh"), "apply", "thinking"], {
      env: {
        ...process.env,
        XDG_STATE_HOME: stateHome,
        GHOSTTY_RELOAD_ENABLED: "0",
        HERDR_ENV: "0",
      },
    });

    const runtime = join(stateHome, "ghost-in-the-machine");
    const fragment = readFileSync(join(runtime, "ghostty-state.conf"), "utf8");
    assert.equal(fragment, `custom-shader = ${join(root, "shaders/variants/thinking.glsl")}\n`);
    assert.equal(readFileSync(join(runtime, "active.state"), "utf8"), "thinking\n");
  } finally {
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("collapsed sidebar gates later lifecycle states to off", () => {
  const stateHome = mkdtempSync(join(tmpdir(), "ghost-sidebar-"));
  const controller = join(root, "scripts/ghost-state.sh");
  const env = {
    ...process.env,
    XDG_STATE_HOME: stateHome,
    GHOSTTY_RELOAD_ENABLED: "0",
    HERDR_ENV: "0",
  };

  try {
    execFileSync("bash", [controller, "apply", "thinking"], { env });
    execFileSync("bash", [controller, "sidebar", "collapsed"], { env });
    execFileSync("bash", [controller, "apply", "working"], { env });

    const runtime = join(stateHome, "ghost-in-the-machine");
    assert.equal(readFileSync(join(runtime, "sidebar.state"), "utf8"), "collapsed\n");
    assert.equal(readFileSync(join(runtime, "active.state"), "utf8"), "off\n");
    assert.equal(readFileSync(join(runtime, "ghostty-state.conf"), "utf8"), "# ghost-in-the-machine: off\n");
  } finally {
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("expanded sidebar waits for current focus to match its layout", () => {
  const stateHome = mkdtempSync(join(tmpdir(), "ghost-restore-"));
  const controller = join(root, "scripts/ghost-state.sh");
  const fakeHerdr = join(stateHome, "herdr");
  const staleOnce = join(stateHome, "stale-once");
  writeFileSync(fakeHerdr, `#!/usr/bin/env bash
set -euo pipefail
if [[ -e "${staleOnce}" ]]; then
  rm "${staleOnce}"
  printf '%s\\n' '{"result":{"pane":{"pane_id":"pane-2","agent":"pi","focused":true}}}'
  exit
fi
printf '%s\\n' '{"result":{"pane":{"pane_id":"pane-1","agent":"pi","focused":true}}}'
`);
  chmodSync(fakeHerdr, 0o755);
  const env = {
    ...process.env,
    XDG_STATE_HOME: stateHome,
    GHOSTTY_RELOAD_ENABLED: "0",
    HERDR_ENV: "1",
    HERDR_PANE_ID: "pane-1",
    HERDR_SOCKET_PATH: join(stateHome, "herdr.sock"),
    HERDR_BIN_PATH: fakeHerdr,
  };

  try {
    execFileSync("bash", [controller, "set", "working"], { env });
    execFileSync("bash", [controller, "sidebar", "collapsed"], { env });
    writeFileSync(staleOnce, "");
    execFileSync("bash", [controller, "sidebar", "expanded", "pane-1"], { env });

    const runtime = join(stateHome, "ghost-in-the-machine");
    assert.equal(readFileSync(join(runtime, "sidebar.state"), "utf8"), "expanded\n");
    assert.equal(readFileSync(join(runtime, "active.state"), "utf8"), "working\n");
    assert.equal(
      readFileSync(join(runtime, "ghostty-state.conf"), "utf8"),
      `custom-shader = ${join(root, "shaders/variants/working.glsl")}\n`,
    );
  } finally {
    rmSync(stateHome, { recursive: true, force: true });
  }
});
