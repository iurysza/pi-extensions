// Every credential in this file is synthetic.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import secretEnvExtension, {
  isEnvDumpCommand,
  isSecretsPath,
  loadSecretFiles,
  parseShellEnvFile,
  redactSecrets,
  registerSecretEnv,
} from "../src/index.ts";
import { collectSecretEnv, mergeSecrets } from "../src/redact.ts";

function withHome(files, run) {
  const home = mkdtempSync(path.join(tmpdir(), "pi-secret-env-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(home, ".config", name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    return run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const parseZsh = (content) =>
  withHome({ "zsh/.secrets.zsh": content }, (home) =>
    parseShellEnvFile(path.join(home, ".config", "zsh", ".secrets.zsh")),
  );

test("parses shell assignments without executing them", () => {
  const parsed = parseZsh(
    [
      "# export COMMENTED_TOKEN=fake-commented",
      "export JIRA_API_TOKEN=fake-jira-plain # trailing comment",
      'export TYPESAFE_API_KEY="fake typesafe \\"dq\\" \\$5"',
      "NO_EXPORT_TOKEN='fake single # not a comment'",
      "  export INDENTED=fake\\ escaped",
      "export ANSI_TOKEN=$'fake\\'ansi\\x41\\tend'",
      "export CONCAT=fake'-mid-'\"end\"; echo ignored",
      "export ONE=fake-one TWO=fake-two",
      "typeset -gx TYPED=fake-typed",
      "export MULTI='fake-line-1",
      "INNER=fake-line-2'",
      "export AFTER=fake-after",
      'export PATH="/fake/bin:$PATH"',
      "export COMMAND=$(touch /should/never/run)",
      "export TICKS=`whoami`",
      "LIST=(a b)",
      "",
    ].join("\n"),
  );
  assert.deepEqual(parsed, {
    JIRA_API_TOKEN: "fake-jira-plain",
    TYPESAFE_API_KEY: 'fake typesafe "dq" $5',
    NO_EXPORT_TOKEN: "fake single # not a comment",
    INDENTED: "fake escaped",
    ANSI_TOKEN: "fake'ansiA\tend",
    CONCAT: "fake-mid-end",
    ONE: "fake-one",
    TWO: "fake-two",
    TYPED: "fake-typed",
    MULTI: "fake-line-1\nINNER=fake-line-2",
    AFTER: "fake-after",
  });
});

test("loads every secret file and tolerates missing ones", () => {
  const files = {
    "ai/secrets.env": "SHARED_API_KEY=fake-from-ai\nSPACED=fake a # b\n",
    "zsh/.secrets.zsh": "export SHARED_API_KEY='fake-from-zsh'\n",
    "pi/cursor-session.env": 'export CURSOR_SESSION_TOKEN="fake-cursor%3A%3Asession"\n',
  };
  withHome(files, (home) => {
    const { injected, redactOnly } = loadSecretFiles(home);
    assert.deepEqual(injected, { SHARED_API_KEY: "fake-from-ai", SPACED: "fake a # b" });
    assert.deepEqual(redactOnly, {
      SHARED_API_KEY: ["fake-from-zsh"],
      CURSOR_SESSION_TOKEN: ["fake-cursor%3A%3Asession"],
    });
    const out = redactSecrets(
      "x fake-from-ai y fake-from-zsh z",
      mergeSecrets(injected, redactOnly),
    );
    assert.equal(out, "x [REDACTED] y [REDACTED] z");
  });
  withHome({}, (home) =>
    assert.deepEqual(loadSecretFiles(home), { injected: {}, redactOnly: {} }),
  );
});

test("injects only the shared AI file and redacts the others", async () => {
  const ai = `FAKE_AI_${process.pid}`;
  const zsh = `FAKE_ZSH_${process.pid}`;
  const cursor = `CURSOR_SESSION_FAKE_${process.pid}`;
  const files = {
    "ai/secrets.env": `${ai}=fake-ai-value\n`,
    "zsh/.secrets.zsh": `export ${zsh}='fake-zsh-value'\n`,
    "pi/cursor-session.env": `${cursor}=fake-cursor-value\n`,
  };
  const handlers = new Map();
  const realHome = process.env.HOME;
  try {
    withHome(files, (home) => {
      process.env.HOME = home; // os.homedir() reads it, so no real file is touched
      secretEnvExtension({ on: (name, fn) => handlers.set(name, fn) });
    });
    assert.equal(process.env[ai], "fake-ai-value");
    assert.equal(zsh in process.env, false);
    assert.equal(cursor in process.env, false);

    let output = "";
    await handlers.get("user_bash")({}).operations.exec(
      `echo "\${${ai}-unset} \${${zsh}-unset} \${${cursor}-unset}"`,
      tmpdir(),
      { env: { PATH: process.env.PATH }, onData: (chunk) => (output += chunk) },
    );
    assert.equal(output.trim(), "fake-ai-value unset unset");

    const result = await handlers.get("tool_result")({
      content: [{ type: "text", text: "fake-ai-value fake-zsh-value fake-cursor-value ok" }],
    });
    assert.equal(result.content[0].text, "[REDACTED] [REDACTED] [REDACTED] ok");
  } finally {
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    for (const key of [ai, zsh, cursor]) delete process.env[key];
  }
});

test("collects secret-shaped environment variables only", () => {
  const env = Object.freeze({
    OSC7577_TOKEN: "fake-osc-value",
    TALKTO_ID: "fake-talkto-value",
    SITE_COOKIE: "fake-cookie-value",
    PATH: "/usr/bin",
    HOME: "/fake/home",
    MAX_OUTPUT_TOKENS: "128000",
  });
  assert.deepEqual(Object.keys(collectSecretEnv(env)), [
    "OSC7577_TOKEN",
    "TALKTO_ID",
    "SITE_COOKIE",
  ]);
});

test("redacts inherited values, including ones a file value replaces", async () => {
  const key = `PI_SECRET_ENV_FAKE_${process.pid}_TOKEN`;
  const other = `PI_SECRET_ENV_OTHER_${process.pid}_TOKEN`;
  process.env[key] = "fake-inherited-old";
  process.env[other] = "fake-inherited-only";
  const handlers = new Map();
  try {
    registerSecretEnv({ on: (name, fn) => handlers.set(name, fn) }, { [key]: "fake-file-new" });
    assert.equal(process.env[key], "fake-file-new");
    assert.equal(process.env[other], "fake-inherited-only");
    const result = await handlers.get("tool_result")({
      content: [{ type: "text", text: "fake-inherited-old fake-file-new fake-inherited-only ok" }],
    });
    assert.equal(result.content[0].text, "[REDACTED] [REDACTED] [REDACTED] ok");
  } finally {
    delete process.env[key];
    delete process.env[other];
  }
});

test("redacts an environment leaked through pgrep -fl", () => {
  const secrets = { JIRA_API_TOKEN: "fake-jira-123", OPAQUE: "fake opaque value" };
  const line =
    "4242 pi JIRA_API_TOKEN=fake-jira-123 OPAQUE=fake opaque value " +
    "UNKNOWN_API_KEY=fake-unknown-1 TALKTO_SESSION=fake-unknown-2 HOME=/fake/home fake-jira-123";
  assert.equal(
    redactSecrets(line, secrets),
    "4242 pi JIRA_API_TOKEN=[REDACTED] OPAQUE=[REDACTED] " +
      "UNKNOWN_API_KEY=[REDACTED] TALKTO_SESSION=[REDACTED] HOME=/fake/home [REDACTED]",
  );
});

test("masks overlapping, encoded and quoted values whole", () => {
  assert.equal(
    redactSecrets("fake-base-extended fake-base", { A: "fake-base", B: "fake-base-extended" }),
    "[REDACTED] [REDACTED]",
  );
  const secrets = { ODD: 'fake"a/b+c$&' };
  assert.equal(redactSecrets(JSON.stringify({ v: secrets.ODD }), secrets), '{"v":"[REDACTED]"}');
  assert.equal(redactSecrets(encodeURIComponent(secrets.ODD), secrets), "[REDACTED]");
  assert.equal(redactSecrets('NEW_SECRET="fake two words" ok', {}), "NEW_SECRET=[REDACTED] ok");
});

test("leaves ordinary output alone", () => {
  const secrets = { FLAG: "true", OFF: "0", SHORT: "abcde", EMPTY: "" };
  const text = "true 0 abcde PATH=/bin HOME=/x Bearer authentication ?page=2&sort=key";
  assert.equal(redactSecrets(text, secrets), text);
  assert.equal(redactSecrets("SHORT=abcde", secrets), "SHORT=[REDACTED]");
});

test("redacts URL credentials and bearer tokens", () => {
  assert.equal(
    redactSecrets("https://fake.test/x?token=fake1&page=2&access_token=fake2#top", {}),
    "https://fake.test/x?token=[REDACTED]&page=2&access_token=[REDACTED]",
  );
  assert.equal(
    redactSecrets('-H "Authorization: Bearer fake.jwt-value_1"', {}),
    '-H "Authorization: Bearer [REDACTED]"',
  );
});

test("redaction stays fast on long uppercase output", () => {
  const started = performance.now();
  redactSecrets("A".repeat(200_000), { FAKE_TOKEN: "fake-value" });
  assert.ok(performance.now() - started < 2000);
});

test("recognises secret files", () => {
  for (const target of [
    "~/.config/ai",
    "~/.config/ai/secrets.env",
    "~/.config/opencode/secrets.env",
    "~/.config/zsh/.secrets.zsh",
    "/fake/home/.config/zsh/.secrets.zsh",
    "cd ~/.config/zsh && cat .secrets.zsh",
    "source '$HOME/.config/pi/cursor-session.env'",
    "cursor-session.env",
  ]) {
    assert.equal(isSecretsPath(target), true, target);
  }
  for (const target of ["", "~/.config/zsh/.zshrc", "~/.config/pi/settings.json", "src/secrets.ts"]) {
    assert.equal(isSecretsPath(target), false, target);
  }
});

const BLOCKED = [
  "env",
  " env ",
  "/usr/bin/env",
  "env | sort",
  "env > /tmp/fake",
  "env 2>&1 | head",
  "env -0",
  "env -u FOO",
  "env FOO=bar",
  "env FOO=bar env",
  "printenv",
  "printenv | grep FAKE",
  "printenv FAKE_API_KEY",
  "export",
  "export -p",
  "declare -x",
  "typeset -px",
  "set",
  "set | grep FAKE",
  "cd /tmp && env",
  "false || printenv",
  "echo hi; set",
  "echo hi\nenv",
  "echo hi & env",
  "(env)",
  "{ env; }",
  "if true; then env; fi",
  "echo $(env)",
  'echo "all: $(printenv)"',
  "echo `env`",
  "diff <(env) /dev/null",
  "FOO=1 env",
  "command env",
  "sudo -u root env",
  "bash -lc 'cd /tmp && env'",
  "env bash -c env",
  "eval 'env | sort'",
  "bash <<EOF\nenv\nEOF",
  "ps -E",
  "ps -Eww",
  "ps -axE",
  "ps -auxE",
  "ps -p 123 -wwE",
  "ps -o pid,command -E",
  "ps e",
  "ps eww",
  "ps eww 123",
  "ps auxe",
  "ps we",
  "ps axe | grep pi",
  "/bin/ps eww",
  "true && ps auxeww",
];
const ALLOWED = [
  "",
  "set -e",
  "set -euo pipefail",
  "set -euo pipefail; echo ok",
  "set +x",
  "set -- a b",
  "env FOO=bar cmd",
  "env -u FOO cmd | head",
  "env -i",
  "env -iu FOO cmd",
  "env -S 'node --test'",
  "env --version",
  "/usr/bin/env node script.js",
  "printenv PATH",
  "export FOO=bar",
  "declare -A map",
  "declare -f",
  "command -v env",
  "which env",
  "echo env",
  "echo 'a; env | b'",
  'git commit -m "block env; set | ps eww"',
  "ls # ; env",
  "grep -rn env src | grep set",
  "npm run env",
  "NAMES=(env set)",
  "case $x in env) echo 1 ;; set) echo 2 ;; esac",
  "cat > table.md <<'EOF'\n| env | set |\nenv\nEOF\necho done",
  "ps",
  "ps aux",
  "ps aux | grep node",
  "ps auxww",
  "ps -ef",
  "ps -e",
  "ps -ax",
  "ps -eo pid,args",
  "ps -eo pid,etime,command",
  "ps axo pid,etime",
  "ps -o etime= -p 123",
  "ps -p $PID -o etime",
  "ps -u Eve",
  "ps -C Emacs",
  "pgrep -fl pi",
  "pgrep -fl node | head",
];

test("blocks commands that dump the environment", () => {
  for (const command of BLOCKED) assert.equal(isEnvDumpCommand(command), true, command);
});

test("allows commands that only look like a dump", () => {
  for (const command of ALLOWED) assert.equal(isEnvDumpCommand(command), false, command);
});
