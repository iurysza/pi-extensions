# Process lifecycle

How the provider keeps one `agy acp` server alive for a Pi session, and how it makes sure none outlives Pi. Tests: `tests/stability-driver.test.ts`, `tests/process-registry.test.ts`, `tests/stability-long-tool.test.ts`.

## One server per session

- The driver spawns nothing until the first turn. The first `streamSimple` call starts `agy acp` and runs `initialize`.
- Every later turn reuses the process. A turn passes the stored conversation id; the connection holds that session and prompts it again without `session/load`.
- `session_shutdown` closes the driver (also on `/new` and `/resume`); the next turn spawns again.

## Reconnect

- agy dies mid-turn (crash, `kill -9`, broken pipe): the connection exit fails the turn at once with `Antigravity session exited unexpectedly (signal ...); it restarts on the next turn`. Partial text stays in the transcript. Nothing hangs on a timer.
- agy dies between turns: the next turn finds the connection dead, spawns a new server, and `session/load`s the stored conversation. If the new server does not know it, the driver creates a fresh session and the history sync supplies the context (`onSessionLoadFailed`).
- Known gap: a turn that starts in the few milliseconds between agy dying and Node delivering its exit event fails once. The turn after it works.

## Cancel (Esc)

Pi's `AbortSignal` sends `session/cancel` once. agy settles the prompt as `cancelled`, the turn ends as aborted with its partial output, and the server stays up for the next turn. Parked bridged tool calls are released when the turn settles (`ToolRoundTrips.failAll`); escalated calls keep running on purpose. If agy ignores the cancel for 10 s the server is killed and the next turn respawns.

## Permissions

`session/request_permission` goes to a Pi dialog (`ctx.ui.select`) when Pi has a UI. Without one (print mode, RPC without UI) or with `approvals.mode: deny` the request is answered at once with the reject option: no park, no handler call, no timer. A dialog is dismissed through its `AbortSignal` when the request ends without the human (Esc, park timeout, server death).

## No orphans

| Pi ends by | What kills agy and its MCP children |
| --- | --- |
| `/quit`, `session_shutdown` | `driver.close()` SIGTERMs the process group, then SIGKILL after 750 ms |
| `process.exit`, uncaught exit | exit hook SIGTERMs every live group (never SIGKILL: agy runs native commands in their own process groups and only stops them itself on SIGTERM or stdin EOF, so SIGKILL orphans them), waits up to 1.5 s, then removes the pid record and staged home of every server that went. One that is still there keeps both for the next start's sweep |
| SIGINT / SIGTERM | Pi's own handler runs shutdown, then the exit hook tidies up. With no host handler, the ONE shared handler in `registerExitCleanup` runs every registered cleanup (bridge config dir, agy SIGTERM and tidy-up) and re-raises. Registrations share one list, so the bridge registering first no longer hides the connection cleanup. |
| SIGKILL (nothing runs) | agy exits when its stdin closes (measured on agy 1.5.21, also mid-stream). Backstop: `acp-pids/<pi pid>-<agy pid>.json`, swept at the next Pi start |

The sweep kills a recorded server only if its owner Pi is dead, the pid is alive, and its command line still contains the recorded needles (binary name and `acp`), so a reused pid is left alone. The loopback MCP server lives inside Pi and closes with it.

## Long tool calls

agy cancels any MCP `tools/call` at 180 s, and the limit is not configurable. A bridged call still running after about 20 s is acked with a poll handle, and the model fetches the result through `bridge_poll_result`, which waits at most 110 s per request. See `ACP-PROTOCOL-REFERENCE.md` for the full escalation and handoff rules.
