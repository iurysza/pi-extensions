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

1. The `name` label, when it is set.
2. Otherwise the tab part of `where` with leading emoji removed (`👑 Project Layer Lead` becomes `Project Layer Lead`). This applies only to a top-level terminal that is the only unnamed top-level terminal in its tab. Sub-agents never take their tab's name.
3. Otherwise no rewrite. This also applies when the name is a number, the address itself, or a program or shell name (`pi`, `zsh`, `env`).

## Cost and timing

- Does nothing when `HC_TERMINAL_ID` is unset.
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
