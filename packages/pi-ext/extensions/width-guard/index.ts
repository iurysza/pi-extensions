// Width guard: a too-wide rendered line must never kill Pi.
//
// pi-tui's main-screen renderer throws from its render timer when any line is wider than the
// terminal. That becomes an uncaughtException and Pi exits. Core components overflow on tiny
// panes: Markdown with paddingX=1 emits "␠x␠" (3 columns) at width 2. Herdr sometimes shrinks a
// pane to 2 columns, so Pi died mid-session (see ai-artifacts/specs/2026-12-13-width-guard.md).
//
// The fix clamps lines to the terminal width at the last step before the throw check:
// TuiBase.applyLineResets, which TuiMainScreen.doRender calls on every frame right after
// compositing. Clamped lines lose their right edge, which is what the terminal would do anyway.
//
// Below MIN_RENDER_WIDTH columns nothing is readable, yet wrapping the transcript at width 2
// produced ~250,000 lines per frame. There the guard also replaces TuiBase.render with a single
// placeholder line, so a squeezed pane does almost no work until it is widened again.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const KITTY_PREFIX = "\x1b_G";
const ITERM2_PREFIX = "\x1b]1337;File=";
// Same reset pi-tui appends to every line: SGR reset plus closing any OSC 8 hyperlink.
const SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";
const GUARDED = Symbol.for("pi-ext.width-guard");
const WIDGET_KEY = "width-guard";
/** Below this many columns the transcript is not rendered at all. */
export const MIN_RENDER_WIDTH = 10;
const NARROW_PLACEHOLDER = "…";

type GuardableTui = {
	terminal?: { columns: number };
	applyLineResets?: (lines: string[]) => string[];
	render?: (width: number) => string[];
	[GUARDED]?: true;
};

function isImageLine(line: string): boolean {
	return line.includes(KITTY_PREFIX) || line.includes(ITERM2_PREFIX);
}

/** Returns lines with every non-image line clamped to `width` visible columns. Mutates in place. */
export function clampLines(lines: string[], width: number): string[] {
	const max = Math.max(1, Math.floor(width));
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		// A grapheme is at most 2 columns and at least 1 code unit, so short strings cannot overflow.
		if (line.length * 2 <= max) continue;
		if (isImageLine(line)) continue;
		if (visibleWidth(line) <= max) continue;
		lines[i] = truncateToWidth(line, max, "") + SEGMENT_RESET;
	}
	return lines;
}

/** The whole frame for a pane narrower than MIN_RENDER_WIDTH: one placeholder line. */
export function narrowFrame(width: number): string[] {
	return width >= 1 ? [NARROW_PLACEHOLDER] : [];
}

/** Wraps the TUI's per-frame line pass so no line can exceed the terminal width. Idempotent. */
export function installWidthGuard(tui: unknown): boolean {
	const target = tui as GuardableTui | null;
	if (!target || typeof target.applyLineResets !== "function" || !target.terminal) return false;
	if (target[GUARDED]) return true;
	if (typeof target.render === "function") {
		const originalRender = target.render;
		target.render = function guardedRender(this: GuardableTui, width: number) {
			return width < MIN_RENDER_WIDTH ? narrowFrame(width) : originalRender.call(this, width);
		};
	}
	const original = target.applyLineResets;
	target.applyLineResets = function guardedApplyLineResets(this: GuardableTui, lines: string[]) {
		const result = original.call(this, lines);
		try {
			return clampLines(result, this.terminal?.columns ?? Number.POSITIVE_INFINITY);
		} catch {
			return result;
		}
	};
	target[GUARDED] = true;
	return true;
}

export default function widthGuard(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		// Widget factories receive the live TUI. Grab it, render nothing, then drop the widget.
		const setWidget = ctx.ui.setWidget.bind(ctx.ui) as (
			key: string,
			content: unknown,
			options?: { placement?: string },
		) => void;
		try {
			setWidget(
				WIDGET_KEY,
				(tui: unknown) => {
					installWidthGuard(tui);
					return { render: () => [], invalidate() {} };
				},
				{ placement: "belowEditor" },
			);
		} finally {
			setWidget(WIDGET_KEY, undefined);
		}
	});
}
