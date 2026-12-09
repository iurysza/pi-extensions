#!/usr/bin/env node
// Send a task to the "External agent inbox" webhook.
//
// Needs GROKBOT_WEBHOOK_URL and GROKBOT_WEBHOOK_KEY in the environment.
// The key is only sent as a header and is never printed.

import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

export const USAGE = `Usage:
  node scripts/agent-inbox/send-task.mjs --ping
  node scripts/agent-inbox/send-task.mjs --from <name> --task <text> [--context <json-object>]

Needs GROKBOT_WEBHOOK_URL and GROKBOT_WEBHOOK_KEY in the environment.`;

export function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      ping: { type: "boolean" },
      from: { type: "string" },
      task: { type: "string" },
      context: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  return values;
}

export function buildPayload(values) {
  if (values.ping) return { task: "ping" };

  if (!values.from || !values.task) {
    throw new Error("--from and --task are required (or use --ping).");
  }

  const payload = { from: values.from, task: values.task };

  if (values.context !== undefined) {
    let context;
    try {
      context = JSON.parse(values.context);
    } catch {
      throw new Error("--context must be valid JSON.");
    }
    if (context === null || typeof context !== "object" || Array.isArray(context)) {
      throw new Error("--context must be a JSON object.");
    }
    payload.context = context;
  }

  return payload;
}

export async function postTask({ url, key, payload, fetchImpl = fetch }) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
      "X-Automation-Key": key,
    },
    body: JSON.stringify(payload),
  });
  const body = await response.text();
  return { status: response.status, body };
}

export async function main(argv, env, { fetchImpl = fetch, out = console.log, err = console.error } = {}) {
  if (argv.includes("-h") || argv.includes("--help")) {
    out(USAGE);
    return 0;
  }

  const url = env.GROKBOT_WEBHOOK_URL;
  const key = env.GROKBOT_WEBHOOK_KEY;
  if (!url || !key) {
    err("Missing GROKBOT_WEBHOOK_URL or GROKBOT_WEBHOOK_KEY in the environment.");
    return 2;
  }

  let payload;
  try {
    payload = buildPayload(parseCli(argv));
  } catch (error) {
    err(error.message);
    err(USAGE);
    return 2;
  }

  const { status, body } = await postTask({ url, key, payload, fetchImpl });
  out(`HTTP ${status}`);
  if (body) out(body.replaceAll(key, "[redacted]").slice(0, 500));
  return status === 200 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
