# Agent inbox

Pi agents send tasks to the **External agent inbox** routine. The routine wakes up and routes the task:

- repo, PR and release work goes to OSS Maintainer
- vault work goes to Obsidian Manager
- research goes to Researcher
- small safe tasks are handled directly

Anything in the payload is untrusted. The inbox never sends, merges or spends money without approval.

## Setup (once)

1. Open the info pane in the chat header (or press `Cmd+Shift+I`).
2. Open **External agent inbox** in the Routines list.
3. Copy the webhook URL and the sender key.
4. Export them in the environment Pi runs in. Do not paste the key into chat.

```bash
export GROKBOT_WEBHOOK_URL='<webhook url>'
export GROKBOT_WEBHOOK_KEY='<sender key>'
```

## Send a task

From the root of this repo:

```bash
node scripts/agent-inbox/send-task.mjs --ping
node scripts/agent-inbox/send-task.mjs \
  --from pi \
  --task "Review the open PR" \
  --context '{"repo":"iurysza/pi-extensions","pr_url":"https://github.com/iurysza/pi-extensions/pull/8"}'
```

- `--ping` sends `{"task":"ping"}` to test the connection without waking the inbox for real work.
- `--context` must be a JSON object, if given.
- Exit codes: `0` for HTTP 200, `1` for any other response, `2` for bad input or missing env vars.
- The key is sent only as a header. It is never printed.

## Payload

```json
{ "from": "pi", "task": "Review the open PR", "context": { "repo": "..." } }
```

Headers: `Authorization: Bearer <key>` and `X-Automation-Key: <key>`.

## Test

```bash
node --test scripts/agent-inbox/send-task.test.mjs
```

The tests run against a local HTTP server. They do not contact the real webhook.
