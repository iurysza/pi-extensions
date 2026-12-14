import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  type CacheLane,
  cacheLaneKey,
  lastUsedLane,
  predictCacheSwitchImpact,
  recordAssistantUsage,
  scanCacheHistory,
} from "./src/predictor.js";
import {
  CACHE_WARNING_ICON,
  cacheMayBeStale,
  cacheWarmTimestamp,
  idleThresholdMs,
} from "./src/freshness.js";
import { createFooterSlotRegistration } from "./src/footer-slot.js";

const STATUS_KEY = "pi-cache-hit-predictor";
// After Pi decides to warm, watch the branch this long for the persisted warm entry.
const WARM_WATCH_MS = 60_000;
const WARM_WATCH_STEP_MS = 1_000;
// setTimeout overflows above 2^31-1 ms and would fire at once.
const MAX_TIMER_MS = 2_147_483_647;

interface ModelIdentity {
  provider: string;
  api: string;
  id: string;
}

function laneFor(model: ModelIdentity, thinkingLevel: string): CacheLane {
  return {
    provider: model.provider,
    api: model.api,
    model: model.id,
    thinkingLevel,
  };
}

function sameLane(left: CacheLane, right: CacheLane): boolean {
  return cacheLaneKey(left) === cacheLaneKey(right);
}

export default function cacheHitPredictor(pi: ExtensionAPI) {
  const footerSlot = createFooterSlotRegistration(pi.events, STATUS_KEY, 200);
  let history = scanCacheHistory([]);
  let pendingPredictionTimer: ReturnType<typeof setTimeout> | undefined;
  // One-shot timer for the moment the selected lane turns stale.
  let staleTimer: ReturnType<typeof setTimeout> | undefined;
  // Short poll that runs only while a background cache warm may be landing.
  // Timers use the session_start/reset context, as each event gets a fresh ctx object.
  let warmWatch: ReturnType<typeof setInterval> | undefined;
  let warmWatchUntil = 0;
  let idleCtx: ExtensionContext | undefined;
  let displayedLane: CacheLane | undefined;
  let selectedLane: CacheLane | undefined;
  // Keep the source anchored to a real response, not intermediate selections.
  let activeLane: CacheLane | undefined;
  let thresholdMs = idleThresholdMs(process.env.PI_CACHE_IDLE_MINUTES);
  let lastStatus: string | undefined;

  const renderStatus = (ctx: ExtensionContext) => {
    const snapshot = selectedLane && history.lanes.get(cacheLaneKey(selectedLane));
    const stale = cacheMayBeStale(snapshot?.refreshedAt, Date.now(), thresholdMs);
    const text = ctx.mode === "tui" && (displayedLane || stale)
      ? ctx.ui.theme.fg("warning", CACHE_WARNING_ICON)
      : undefined;
    if (text !== lastStatus) {
      ctx.ui.setStatus(STATUS_KEY, text);
      lastStatus = text;
    }
    scheduleStaleCheck(snapshot?.refreshedAt, stale);
  };

  const clearStaleTimer = () => {
    if (staleTimer) clearTimeout(staleTimer);
    staleTimer = undefined;
  };

  const stopWarmWatch = () => {
    if (warmWatch) clearInterval(warmWatch);
    warmWatch = undefined;
  };

  const clearTimers = () => {
    if (pendingPredictionTimer) clearTimeout(pendingPredictionTimer);
    pendingPredictionTimer = undefined;
    clearStaleTimer();
    stopWarmWatch();
  };

  // The warning only changes when the selected lane crosses the idle threshold, so wake once
  // then instead of polling. Once stale there is nothing to wait for until a response or warm.
  function scheduleStaleCheck(refreshedAt: number | undefined, stale: boolean) {
    clearStaleTimer();
    const ctx = idleCtx;
    if (!ctx || stale || refreshedAt === undefined || !Number.isFinite(refreshedAt)) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, refreshedAt + thresholdMs - Date.now()));
    staleTimer = setTimeout(() => {
      staleTimer = undefined;
      absorbWarming(ctx);
      renderStatus(ctx);
    }, delay);
    staleTimer.unref?.();
  }

  // Pi's warmer persists successful refreshes without emitting message_end.
  function absorbWarming(ctx: ExtensionContext): boolean {
    const snapshot = activeLane && history.lanes.get(cacheLaneKey(activeLane));
    if (!snapshot) return false;
    const entries = ctx.sessionManager.getBranch();
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (Date.parse(entry.timestamp) <= (snapshot.refreshedAt ?? 0)) break;
      const warmedAt = cacheWarmTimestamp(entry, activeLane);
      if (warmedAt !== undefined) {
        snapshot.refreshedAt = warmedAt;
        return true;
      }
    }
    return false;
  }

  function startWarmWatch() {
    const ctx = idleCtx;
    if (!ctx) return;
    warmWatchUntil = Date.now() + WARM_WATCH_MS;
    if (warmWatch) return;
    warmWatch = setInterval(() => {
      const warmed = absorbWarming(ctx);
      if (warmed || Date.now() >= warmWatchUntil) stopWarmWatch();
      if (warmed) renderStatus(ctx);
    }, WARM_WATCH_STEP_MS);
    warmWatch.unref?.();
  }

  const reset = (ctx: ExtensionContext) => {
    clearTimers();
    displayedLane = undefined;
    lastStatus = undefined;
    ctx.ui.setStatus(STATUS_KEY, undefined);
    history = scanCacheHistory(ctx.sessionManager.getBranch(), pi.getThinkingLevel());
    activeLane = lastUsedLane(ctx.sessionManager.getBranch(), pi.getThinkingLevel());
    selectedLane = ctx.model ? laneFor(ctx.model, pi.getThinkingLevel()) : undefined;
    thresholdMs = idleThresholdMs(process.env.PI_CACHE_IDLE_MINUTES);
    idleCtx = ctx.mode === "tui" && thresholdMs > 0 ? ctx : undefined;
    renderStatus(ctx);
  };

  const showImpact = (ctx: ExtensionContext, dest: CacheLane) => {
    selectedLane = dest;
    displayedLane = undefined;
    if (activeLane && !sameLane(activeLane, dest)) {
      const usage = ctx.getContextUsage();
      const impact = predictCacheSwitchImpact(
        history, activeLane, dest, usage?.tokens ?? null,
        usage?.contextWindow ?? ctx.model?.contextWindow ?? null,
      );
      if (impact.lostTokens > 0) displayedLane = dest;
    }
    renderStatus(ctx);
  };

  const schedulePrediction = (
    ctx: ExtensionContext,
    model: ModelIdentity,
    thinkingLevel: string,
  ) => {
    const dest = laneFor(model, thinkingLevel);
    if (pendingPredictionTimer) clearTimeout(pendingPredictionTimer);
    pendingPredictionTimer = setTimeout(() => {
      pendingPredictionTimer = undefined;
      showImpact(ctx, dest);
    }, 0);
  };

  pi.on("session_start", async (_event, ctx) => {
    footerSlot.register();
    reset(ctx);
  });
  pi.on("session_tree", async (_event, ctx) => reset(ctx));
  pi.on("session_compact", async (_event, ctx) => reset(ctx));

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant"
      || event.message.stopReason === "aborted"
      || event.message.stopReason === "error") return;
    const responseLane = laneFor({
      provider: event.message.provider,
      api: event.message.api,
      id: event.message.model,
    }, pi.getThinkingLevel());
    recordAssistantUsage(history, event.message, responseLane);
    activeLane = responseLane;
    if (!selectedLane) selectedLane = responseLane;
    if (displayedLane && sameLane(displayedLane, responseLane)) displayedLane = undefined;
    renderStatus(ctx);
  });

  // Pi asks before each background warm; the warm entry lands once the request returns.
  pi.on("cache_warming_decision", async (event) => {
    if (event.action !== "stop") startWarmWatch();
  });

  pi.on("thinking_level_select", async (event, ctx) => {
    if (event.level === event.previousLevel || !ctx.model) return;
    schedulePrediction(ctx, ctx.model, event.level);
  });

  pi.on("model_select", async (event, ctx) => {
    if (event.source === "restore" || !event.previousModel) {
      if (pendingPredictionTimer) clearTimeout(pendingPredictionTimer);
      pendingPredictionTimer = undefined;
      displayedLane = undefined;
      selectedLane = laneFor(event.model, pi.getThinkingLevel());
      renderStatus(ctx);
      return;
    }
    schedulePrediction(ctx, event.model, pi.getThinkingLevel());
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    clearTimers();
    idleCtx = undefined;
    displayedLane = undefined;
    selectedLane = undefined;
    lastStatus = undefined;
    ctx.ui.setStatus(STATUS_KEY, undefined);
    footerSlot.dispose();
  });
}
