/**
 * TalkTo notices as tidy cards, display only.
 *
 * The talkto-plugin delivers inbound messages with `pi.sendUserMessage(text)`. Its delivery check
 * waits for a `message_start` user message with exactly that text, and the herdr-chats observer
 * (`talkto-chats.ts`) reads the same `input` and `message_start` events. So the notice must stay a
 * plain user message: rewriting it in `input` (as the Herdr `<hc>` card does) would make the plugin
 * think it was never delivered and send it again.
 *
 * Instead this swaps how Pi draws such a user message. `UserMessageComponent.rebuild` gets a
 * wrapper: for a TalkTo notice it shows the tidy card instead of the Markdown. The session entry,
 * the model's context, /export and every observer still see the original text.
 */
import { DIM, RESET } from "./render.js";
import { cardParts, ExpandedCard, WidthAwareLines } from "./cards/card.js";
import type { TidyMode } from "./config.js";
import { noticePreviewRows, parseTalkToNotice, talktoNoticeSpec, type TalkToNotice } from "./cards/specs/talkto-notice.js";

type Line = { render(width: number): readonly string[]; invalidate(): void };
type UserMessage = {
  text?: unknown;
  clear(): void;
  addChild(child: Line): void;
  [EXPANDED]?: boolean;
};
type UserMessageProto = { rebuild: (this: UserMessage) => void; setExpanded?: (this: UserMessage, expanded: boolean) => void };

export interface NoticeViewSettings {
  mode: () => TidyMode;
  icons: () => boolean;
  expandedMaxLines: () => number;
  /** Ctrl+O state for messages drawn before their first toggle. */
  expanded: () => boolean;
  /** The user message background; identity when there is no theme yet. */
  background: () => ((text: string) => string) | undefined;
}

const HOOK = Symbol.for("iurysza.tidy.talkto-notice-view");
const EXPANDED = Symbol.for("iurysza.tidy.talkto-notice-view.expanded");
type HookState = { original: UserMessageProto["rebuild"]; hadSetExpanded: boolean; settings?: NoticeViewSettings; owner: symbol };
type HookTarget = UserMessageProto & { [HOOK]?: HookState };

/** The card component for one parsed notice. Reads expansion and settings at render time. */
export function noticeCard(notice: TalkToNotice, settings: NoticeViewSettings, expanded: () => boolean): Line {
  let expandedCard: ExpandedCard | undefined;
  const parts = (open: boolean) => cardParts(
    { spec: talktoNoticeSpec, args: notice as any, result: {} },
    { mode: settings.mode(), icons: settings.icons(), expanded: open, isPartial: false },
  );
  return {
    invalidate() { expandedCard?.invalidate(); },
    render(width: number) {
      const background = settings.background();
      if (expanded()) {
        expandedCard ??= new ExpandedCard(() => parts(true), (text) => (settings.background() ?? ((t: string) => t))(text), settings.expandedMaxLines);
        return expandedCard.render(width);
      }
      const { head } = parts(false);
      const extra = settings.mode() === "default" ? noticePreviewRows(notice).map((row) => `${DIM}${row}${RESET}`) : [];
      return new WidthAwareLines([...head, ...extra], background).render(width);
    },
  };
}

/**
 * Wraps `rebuild` on Pi's UserMessageComponent prototype. Idempotent and reload-safe: a later
 * install replaces the settings, and dispose restores the original when the wrapper is on top.
 */
export function installTalkToNoticeView(proto: unknown, settings: NoticeViewSettings) {
  const target = proto as HookTarget;
  if (!target || typeof target.rebuild !== "function") return { installed: false, activate() {}, dispose() {} };
  const owner = Symbol();
  let state = target[HOOK];
  if (!state) {
    const shared: HookState = { original: target.rebuild, hadSetExpanded: Object.hasOwn(target, "setExpanded"), owner };
    state = shared;
    Object.defineProperty(target, HOOK, { value: shared, configurable: true });
    target.rebuild = function talktoNoticeRebuild(this: UserMessage) {
      shared.original.call(this);
      const view = shared.settings;
      if (!view) return;
      try {
        const notice = typeof this.text === "string" ? parseTalkToNotice(this.text) : undefined;
        if (!notice) return;
        this.clear();
        this.addChild(noticeCard(notice, view, () => this[EXPANDED] ?? view.expanded()));
      } catch {
        // Display sugar only: on any surprise keep Pi's own rendering.
        shared.original.call(this);
      }
    };
    // Ctrl+O reaches every chat child with a setExpanded method. Plain user messages ignore it.
    if (!shared.hadSetExpanded) {
      target.setExpanded = function talktoNoticeSetExpanded(this: UserMessage, expanded: boolean) {
        this[EXPANDED] = expanded;
      };
    }
  }
  state.owner = owner;
  state.settings = settings;
  const shared = state;
  return {
    installed: true,
    /** Takes the hook back after a shutdown, unless a newer install owns it. */
    activate() {
      if (shared.owner === owner) shared.settings = settings;
    },
    dispose() {
      if (shared.owner !== owner) return;
      shared.settings = undefined;
    },
  };
}
