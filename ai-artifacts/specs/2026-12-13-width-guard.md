# Width guard

## Problem

Pi exits with `uncaughtException: Rendered line N exceeds terminal width (3 > 2)` when its terminal shrinks to 1 to 3 columns. pi-tui's `TuiMainScreen.doRender` throws from the render timer when any line is wider than the terminal, so the whole process dies.

At tiny widths, Pi core components overflow on their own. `Markdown` with `paddingX=1` (the italic thinking block) wraps text to 1 column (`Math.max(1, width - 2)`) and then adds a space on each side, so each line is 3 columns at width 2. Herdr sometimes gives a pane 2 columns, which triggered the crashes on 10 and 13 Dec 2026 (`~/.pi/agent/crashes.json`, dump in `~/.pi/agent/pi-tui-crash.log`).

## Fix

`packages/pi-ext/extensions/width-guard/index.ts` wraps the TUI instance's `applyLineResets`, the last per-frame pass before the width check, and clamps every non-image line to `terminal.columns` with `truncateToWidth`. The extension gets the live TUI through a widget factory on `session_start`, then removes the widget, so it renders nothing.

Cost: lines that cannot overflow are skipped by a length check. The worst case, an 85k-line transcript at width 2, takes about 7 ms per frame. That only happens in a broken-size pane.

## Limits

- It relies on the private `applyLineResets` method. If a Pi release renames it, `installWidthGuard` returns `false` and Pi behaves as before. `tests/width-guard` fails when the hook disappears, so a Pi bump shows it.
- It does not fix why the pane got 2 columns. That is a Herdr layout issue.
- Pi processes started before the guard was installed are not protected until they restart.
