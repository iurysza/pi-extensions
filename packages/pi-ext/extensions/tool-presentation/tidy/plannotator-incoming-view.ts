/**
 * Incoming Plannotator text as tidy cards.
 *
 * Inbox wakes, decisions and bare feedback reach Pi through `pi.sendUserMessage`. The Inbox confirms
 * delivery in `message_start` (`role: "user"`, first line `Plannotator Inbox: … (<id>)`), and its
 * session bridge treats user messages as a takeover signal. So those stay plain user messages and
 * only their drawing changes: `UserMessageComponent.rebuild` gets a wrapper (as for TalkTo notices,
 * see talkto-notice-view.ts) that shows the card instead of the Markdown.
 *
 * `<hc from="…">`-wrapped payloads (Herdr's file browser after `plannotator annotate|review`) have no
 * watcher, so tidy's `input` handler turns them into a `plannotator-incoming` custom message instead,
 * like other `<hc>` messages; `plannotatorIncomingCard` draws both.
 */
import { DIM, RESET } from "./render.js";
import { cardParts, ExpandedCard, WidthAwareLines } from "./cards/card.js";
import type { TidyMode } from "./config.js";
import { parsePlannotatorIncoming, plannotatorIncomingSpec, plannotatorPreviewRows, type PlannotatorIncoming } from "./cards/specs/plannotator-incoming.js";

type Line = { render(width: number): readonly string[]; invalidate(): void };
type UserMessage = {
  text?: unknown;
  clear(): void;
  addChild(child: Line): void;
  [EXPANDED]?: boolean;
};
type UserMessageProto = { rebuild: (this: UserMessage) => void; setExpanded?: (this: UserMessage, expanded: boolean) => void };

export interface PlannotatorViewSettings {
  mode: () => TidyMode;
  icons: () => boolean;
  expandedMaxLines: () => number;
  /** Ctrl+O state for messages drawn before their first toggle. */
  expanded: () => boolean;
  /** The user message background; identity when there is no theme yet. */
  background: () => ((text: string) => string) | undefined;
}

const HOOK = Symbol.for("iurysza.tidy.plannotator-incoming-view");
const EXPANDED = Symbol.for("iurysza.tidy.plannotator-incoming-view.expanded");
type HookState = { original: UserMessageProto["rebuild"]; settings?: PlannotatorViewSettings; owner: symbol };
type HookTarget = UserMessageProto & { [HOOK]?: HookState };

/** The card for one parsed payload. Reads expansion and settings at render time. */
export function plannotatorIncomingCard(model: PlannotatorIncoming, settings: PlannotatorViewSettings, expanded: () => boolean): Line {
  let expandedCard: ExpandedCard | undefined;
  const parts = (open: boolean) => cardParts(
    { spec: plannotatorIncomingSpec, args: model as any, result: {} },
    { mode: settings.mode(), icons: settings.icons(), expanded: open, isPartial: false },
  );
  return {
    invalidate() { expandedCard?.invalidate(); },
    render(width: number) {
      if (expanded()) {
        expandedCard ??= new ExpandedCard(() => parts(true), (text) => (settings.background() ?? ((t: string) => t))(text), settings.expandedMaxLines);
        return expandedCard.render(width);
      }
      const { head } = parts(false);
      const extra = settings.mode() === "default" ? plannotatorPreviewRows(model).map((row) => `${DIM}${row}${RESET}`) : [];
      return new WidthAwareLines([...head, ...extra], settings.background()).render(width);
    },
  };
}

/**
 * Wraps `rebuild` on Pi's UserMessageComponent prototype. Idempotent and reload-safe: a later
 * install replaces the settings, and dispose makes the wrapper inert when it still owns it.
 * Composes with the TalkTo wrapper in either order: each only redraws text it parses.
 */
export function installPlannotatorIncomingView(proto: unknown, settings: PlannotatorViewSettings) {
  const target = proto as HookTarget;
  if (!target || typeof target.rebuild !== "function") return { installed: false, activate() {}, dispose() {} };
  const owner = Symbol();
  let state = target[HOOK];
  if (!state) {
    const shared: HookState = { original: target.rebuild, owner };
    state = shared;
    Object.defineProperty(target, HOOK, { value: shared, configurable: true });
    target.rebuild = function plannotatorIncomingRebuild(this: UserMessage) {
      shared.original.call(this);
      const view = shared.settings;
      if (!view) return;
      try {
        const model = typeof this.text === "string" ? parsePlannotatorIncoming(this.text) : undefined;
        if (!model) return;
        this.clear();
        this.addChild(plannotatorIncomingCard(model, view, () => this[EXPANDED] ?? view.expanded()));
      } catch {
        // Display sugar only: on any surprise keep Pi's own rendering.
        shared.original.call(this);
      }
    };
    // Ctrl+O reaches every chat child with a setExpanded method; chain any earlier one (TalkTo's).
    const previous = target.setExpanded;
    target.setExpanded = function plannotatorIncomingSetExpanded(this: UserMessage, expanded: boolean) {
      this[EXPANDED] = expanded;
      previous?.call(this, expanded);
    };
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
