# Agent links

`packages/pi-ext/extensions/agent-links/` shows live Herdr addresses in Pi chat as `Name·t22n`, with `·t22n` dimmed. It changes the display only.

## Behaviour

- Agents write `asked t22n to rebase`. Inside Herdr, Pi shows `asked Project Layer Lead·t22n to rebase`.
- The stored message stays `t22n`. So do `/export`, compaction, Inbox replies and what other agents read.
- The address stays plain terminal text, with no OSC 8 link. Herdr's built-in Cmd+click sees a live address and opens its peek, and the peek has a "Go to" button.
- Only addresses in the live `hc ls --json` list change. Dead or unknown addresses stay as written.
- A code span that is exactly one live address, such as `` `t28c` ``, is shown as plain `Name·t28c` instead of code. Models wrap addresses in backticks most of the time.
- These are skipped:
  - any other code span (`` `hc send t28c hi` ``, `` `foo/t28c` ``), code blocks and existing link labels
  - addresses glued to a word, path or flag, such as `herdr-t3`, `/t3` or `x.t3`
  - addresses that already have their name next to them: `Name (t22n)`, `Name [t22n]`, `Name·t22n`, `Name: t22n` or `t22n (Name)`. For code spans the check spans the neighbouring tokens, so `` Name (`t22n`) `` stays as written. Only the exact name counts: `` proj Lead `t29j` `` still gains the name

## Names

The **human readable name** of an agent is what the Herdr sidebar shows for it (herdr inbox `shared/name.js`), for example "Agent Infra Lead" for a Lead whose tab is `👑 Agent Infra Lead`. `buildLabelMap` follows that rule as far as `hc` data allows:

1. A sub-agent (has `parent`): nexus's `project.title` label, else its `name` label. Sub-agents never take their tab's name.
2. A top-level terminal: its `name` label, else the tab part of `where` with leading emoji removed. The tab name goes to the only unnamed top-level terminal in that tab. If the tab holds one agent beside shells, the agent gets it. If several agents share the tab, the oldest one (`created_ms`) gets it, as in the sidebar.
3. Otherwise no name. This also applies when the name is a number, the address itself, or a program or shell name (`pi`, `zsh`, `env`).

`hc ls --json` has no labels or creation times. `needsDetail` names the few terminals that need them (sub-agents, agents sharing a tab), and the refresher runs `hc get <t> --json` once per such address, cached. If `hc get` fails, the map is what `hc ls` alone gives.

Known gaps against the sidebar: Smart Rename pane names, `pi.session` labels and live window titles are not in `hc` output, so they are not used.

## Shared with tool cards

`setLabels` also writes the map to `extensions/shared/agent-names.ts`, a store on `globalThis` under `Symbol.for("pi-ext.agent-names")`. Extensions are bundled separately, so a plain module would not be shared. Tidy cards read it:

| Surface | Before | After |
| --- | --- | --- |
| Incoming `<hc from="t2zw">` card | `from @t2zw` | `from @Agent Infra Lead (t2zw)` |
| `hc send` / `hc put` cards | `@t2zw` | `@Agent Infra Lead (t2zw)` |
| Other `hc` cards (`wait`, `read`, ...) | `wait t2zw` | `wait @Agent Infra Lead (t2zw)` |
| Plannotator message relayed by `<hc from>` | `via t2zw` | `via Agent Infra Lead` (expanded: `via @Agent Infra Lead (t2zw)`) |
| Pi subagent `steer`/`answer`/`get result` | `@0a1b2c3d` | `@auth-audit (0a1b2c3d)` |

A name the message itself carries (`<hc from="t2zw Name">`, `hc send` JSON) wins over the map. With no name, cards show the address. Pi subagent launch names are recorded from the `Agent` tool's `tool_result` event and rebuilt from the session branch on `session_start` and `session_tree`; renders only read them.

## Cost and timing

- Does nothing when `HC_TERMINAL_ID` is unset.
- `hc` is found on `PATH`. Missing, slow or unexpected output keeps the last map, and cards fall back to the address.
- `hc ls --json` runs asynchronously, with a 3 s timeout and one call in flight at a time:
  - forced on `session_start`
  - on `turn_start` and `message_start`, at most once every 10 s
- There are no timers.
- Rendering reads only the cached map. When the map changes, the extension calls `tui.invalidate()` and `requestRender()` once, so earlier messages show the names too.
- The seam is a patch on `Markdown.prototype.renderInlineTokens` (pi-tui). It copies changed token arrays and never changes the lexer's cached tokens.

## Herdr click check (14 Dec 2026, Herdr.app 0.1.21)

These forms were printed in a Herdr terminal and Cmd+clicked on the address. Every one opened the peek of `t28c`:

- `t28c`
- `Name·t28c`
- `Name\x1b[2m·t28c\x1b[22m`
- `Name · t28c`
- `Name \x1b[2m·t28c`

Cmd+clicking `herdr-t3` did nothing. The `·` (U+00B7) separator does not need spaces, and the SGR dim codes do not affect detection.

## Width

`·` is 1 column. `visibleWidth`, `wrapTextWithAnsi`, `truncateToWidth` and `width-guard`'s `clampLines` stay within the width. Tests cover widths from 5 to 25 columns. SGR 22 ends bold as well as dim, so the rewrite turns bold back on inside `**…**` and then restores the enclosing style.
