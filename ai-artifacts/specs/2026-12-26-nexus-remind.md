# Safe reminder delivery

`packages/pi-ext/extensions/nexus-remind/` lets `nexus remind deliver` put a scheduled reminder into a Pi session without typing into its terminal.

## Why not `hc send`

`hc send` types text and presses Enter. `hc` 0.1.23 can guard that on `idle`, but not on `done`, which is how a Pi terminal rests after a turn. Between the status check and the keystrokes the agent can start a turn, fail, or exit to a shell that would run the text. A person's old draft can also be submitted together with the reminder.

Inside Pi, the state check and the start of the run are one synchronous step, so nothing can happen in between.

## Wire format

One JSON line each way over a Unix socket at `${NEXUS_REMIND_SOCK_DIR:-~/.local/state/nexus/remind}/<pi.session.id>.sock`.

```json
{"v":1,"id":"rem--proj--a1b2c3","occurrence":"2026-12-26T15:56:00Z","terminal":"t3bh","sessionId":"<uuid>","token":"<32 hex>","scheduled":"15:56"}
```

| Reply | Meaning | nexus |
| --- | --- | --- |
| `{"v":1,"ok":true,"mode":"immediate"}` | The message is in the session and a run started. | exit 0 |
| `{"v":1,"ok":true,"mode":"duplicate"}` | This occurrence was delivered before. | exit 0 |
| `ok:false, code:"deferred"`, reason `busy`, `error`, `human_draft` or `blocked` | Not now. | exit 75 |
| `ok:false, code:"wrong_session"` | The request or the reminder belongs to another session. | exit 75 |
| `ok:false, code:"rejected"` | Malformed or not authorized. | exit 75 |

If the socket is missing, refuses or does not answer, nexus also exits 75. It never falls back to `hc send` for Pi.

## Authorization

The request carries no message text. Pi reads `${NEXUS_ROOT:-~/.projects}/.reminders/<id>.json` and requires:

- a regular file, not a symlink, owned by this user, with no group or other permissions, at most 64 KiB, in a directory others cannot write
- the same token (constant-time comparison), id, terminal and session id as the request
- a session id that is not empty and is the active session

The socket directory must be `0700` and the socket is `0600`. This keeps other users out. Another process of the same user can read the sidecar, so it is not a boundary against that user's own programs.

Requests are limited to 4096 bytes, 2 seconds to arrive and 4 connections. Replies and logs never contain the token or request text.

## When Pi defers

- `busy`: a run, retry or compaction is active, or messages are queued. Also for 250 ms after a turn settles, for up to 5 s after a person submits a prompt, and while an earlier delivery is unconfirmed.
- `blocked`: a dialog, a permission request or a built-in screen such as `/model` is open, that is, the prompt editor does not have the focus.
- `error`: the last assistant message on this branch ended in an error.
- `human_draft`: the editor has any text, spaces included, however old.

Nothing is queued behind a running turn: Esc moves queued messages into the editor, so an earlier receipt would be wrong.

## Delivery and receipt

The reminder is a `nexus-reminder` custom message sent with `pi.sendMessage` and `triggerTurn`. That call marks Pi busy before it returns. `pi.sendUserMessage` does not: it first awaits input hooks and an auth check. A custom message also skips slash commands and prompt templates.

`occurrence` is the original scheduled time of the run (Clockwork's `CLOCKWORK_SCHEDULED_FOR`). It must stay the same across retries and differ for the next run. Pi treats it as an opaque key.

The message details hold `<id>@<occurrence>`. That session entry is the receipt, so the receipt and the message cannot disagree. It survives `/reload`, `/resume` and a restart. Pi replies `immediate` only after the entry exists, and waits at most 8 s for it.

tidy draws the message with `cards/specs/nexus-reminder.ts`.

## Socket lifecycle

- Opened on `session_start` in TUI mode when `HC_TERMINAL_ID` is set. Closed and removed on `session_shutdown`, so `/new`, `/resume`, `/fork` and `/reload` always rebind.
- A socket left by a crash refuses connections and is replaced at the next start.
- If another Pi has the same session open, the first keeps the socket and the second shows a warning.

## Known limits

- Pi writes a new session file only once it has a user or assistant message. If Pi crashes in a brand new session after `immediate` and before the first reply, that reminder is lost.
- Print, JSON and RPC modes have no socket.
- Windows is not supported; the extension does nothing there.

## Packaging

- Entry: `packages/pi-ext/extensions/nexus-remind/index.ts`. agents2 profiles list extensions explicitly, so they need this path.
- No new dependency and no settings key.
- The entry is not prebundled. The card is part of `tool-presentation`, which is, so run `npm run build:bundles` after an update.
- Sessions that are already open need `/reload` or a restart. Until then nexus defers.

## Test

`packages/pi-ext/tests/nexus-remind/live.test.mjs` drives real interactive Pi processes in a temporary home with a local fake model. It needs `python3` for a pseudo-terminal and is skipped without it.
