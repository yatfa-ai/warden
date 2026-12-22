// useAttentionRollup — the live, visibility-gated data source for the header
// AttentionBadge (WARDEN-228), extended in WARDEN-344 to also poll each open pane's
// CLASSIFIED STATE (stuck — and, until WARDEN-1360, the erroring/waiting/blocked
// guesses) so an agent actively emitting a loop no longer reads "Healthy".
//
// Three signals are folded into one AttentionRollup via the pure buildAttentionRollup:
//   - /api/health        (inactivity-based critical/warning)   — 10s cadence
//   - /api/activity/stats (recent directive/error event counts) — 10s cadence
//   - /api/agent-states   (per-open-pane classified state)      — 30s cadence  [NEW]
//
// The pane-state poll runs on a DEDICATED slower cadence (~30s, never the 10s health
// poll) and classifies ONLY the panes the human has open (passed as ?panes=), because
// it costs one batched capturePanes SSH round-trip. The Observer already batch-
// captures open panes every turn, so the SSH cost is already incurred during active
// use; this rides a slower beat. (WARDEN-344 scope item #5.)
//
// Why a standalone hook (not a shared /api/health context with HealthDashboard):
// the health side panel is collapsed by default, so the badge is the ONLY always-on
// health consumer. Duplicate /api/health polling only happens while the user has
// deliberately expanded HealthDashboard — an acceptable trade for a cheap local
// endpoint every 10s, and far smaller risk than refactoring HealthDashboard onto a
// shared context. See WARDEN-228 impl notes ("standalone hook is acceptable").
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { toast } from 'sonner';
import {
  buildAttentionRollup,
  EMPTY_ATTENTION_ROLLUP,
  isDoneTransition,
  type AttentionRollup,
} from '@/lib/attentionRollup';
import {
  shouldFireWatch,
  fireWatchNotification,
  watchReasonTone,
  formatWatchInApp,
} from '@/lib/desktopAlerts';
import { diffWatchAlerts, indexByWatchKey, applyWatchCooldown, type WatchLastFiredMap, type WatchReason } from '@/lib/chatWatch';
import { recordWatchMiss, shouldRecordMiss } from '@/lib/watchCatchup';
import { useVisiblePoller } from '@/lib/useVisiblePoller';
import { fetchBounded, pollerFetchOptions } from '@/lib/api';
import { loadStateEnteredAt, saveStateEnteredAt, computeEnteredAt } from '@/lib/stateDuration';
import { useAttentionDesktopAlerts, useAttentionStates, useWatchedChats } from '@/lib/uiStore';
import type { HealthData, ActivityStats, AgentStateRow, AgentStatesData } from '@/lib/types';

// Recent-error / recent-directive window. ActivityStats counts raw events in the
// queried window — there is NO server-side "unresolved"/"pending" flag — so a
// bounded recent window is the proxy for "needs your eye". 15 min is a glanceable
// "what just happened" horizon that doesn't grow unbounded over a long session.
// (The "While you were away" startup banner keeps its own since-last-close window;
// this is the live, always-on rollup, so it uses a fixed rolling window instead.)
export const ATTENTION_RECENT_WINDOW_MS = 15 * 60 * 1000;

// WARDEN-1360: the classifier states the passive readout no longer reports. Their
// SUMM_* regexes are substring guesses (a passing suite's "0 errors" line classifies
// as erroring; coordination prose reads waiting), so buildAttentionRollup no longer
// buckets them — and a stamp for a state that can never reach a badge section is
// write-without-reader. Stamping (below) skips these; every other state — including
// 'idle' (done rows) and any state carrying a customMatch — still stamps.
const RETIRED_GUESS_STATES: ReadonlySet<string> = new Set(['erroring', 'waiting', 'blocked']);

// WARDEN-575: how long a finished agent stays in the badge's green "Finished"
// section. A completion is a transient "just stopped" cue — long enough to notice
// when the human glances at Warden (~3 min), short enough that the section clears
// once the work is no longer news.
//
// WARDEN-1274: this is now the ONLY surface for the fleet done signal. The PING
// that used to accompany it is retired: `isDoneTransition` reads active→idle off
// the regex classifier, so a crash that returns to a prompt looked like a success
// — its own source comments name that as the worst case. The transition is fine as
// a PASSIVE green cue the human sees when they choose to glance; it was not good
// enough to interrupt them with. `isDoneTransition` itself survives to seed this
// bucket — only the interruption is gone.
const DONE_RECENT_WINDOW_MS = 3 * 60 * 1000;
// Health + activity stay on HealthDashboard's 10s cadence. Pane-state classification
// runs capturePanes (a batched SSH round-trip), so it gets a DEDICATED slower cadence.
const HEALTH_POLL_MS = 10_000;
const AGENT_STATE_POLL_MS = 30_000;
// WARDEN-571: the fleet sweep runs on its OWN slower cadence (distinct from the 30s
// open∪watched poll). It classifies the REST of the fleet — the hidden / un-watched
// agents the 30s poll never reaches — via the companion-backed sweep endpoint (no SSH
// sweep: one batched companion RPC per hidden host per sweep, never an SSH probe), so a
// hidden agent needing attention surfaces within one sweep cycle instead of reading
// HEALTHY forever. 90s sits in the ticket's 60–120s band and off the :00/:30 marks so it
// never lands on the same tick as another poll.
const FLEET_SWEEP_POLL_MS = 90_000;

// WARDEN-1144: each of the three reads is bounded by the shared deadline on the
// POLLER policy — no retries, deadline < the period. (Two of them also set a
// `loaded` flag; those existed ONLY to prime the retired alert's baseline and went
// with it in WARDEN-1274. `loading` — the first-fetch flag the badge renders on —
// is unaffected.)
// The health poll is the sharpest case that motivated the policy: on the one-shot
// defaults (3 attempts x 8s) a stalled tick would spend ~24s of attempts inside a
// 10s window, so a slow server would stack three ticks' worth of in-flight
// requests against the very event loop that is already blocked. The next tick IS
// the retry (the poller core fires unconditionally — no in-flight guard).
const HEALTH_FETCH_OPTS = pollerFetchOptions(HEALTH_POLL_MS);
const AGENT_STATE_FETCH_OPTS = pollerFetchOptions(AGENT_STATE_POLL_MS);
const FLEET_SWEEP_FETCH_OPTS = pollerFetchOptions(FLEET_SWEEP_POLL_MS);

export interface AttentionRollupState {
  rollup: AttentionRollup;
  /** True only during the very first fetch (before any data has arrived). */
  loading: boolean;
  /**
   * WARDEN-476: the watched chats' CURRENT states — the watched subset of the open ∪
   * watched rows fetched for the watch diff, exposed (pre-open-filter) so the per-chat
   * watch catch-up can reconcile away misses against current pane state on return and
   * suppress the ones whose chats have since recovered. Built from the SAME ~30s poll
   * the watch diff already rides, so this adds ZERO SSH cost. Empty before the first
   * successful poll lands; preserved (not blanked) on a transient fetch failure.
   */
  watchedStates: AgentStateRow[];
}

/**
 * Show the crafted in-app WATCH ping (WARDEN-530) for the per-chat watch channel:
 * instead of the raw OS toast — which is fragile when Warden is the focused app (OSes routinely suppress
 * banners for the focused window or under DND — the "a ping that misses a real need
 * breaks trust" failure mode) — this renders a themed sonner toast, reason-specific and
 * one-click deep-linkable, for a watched chat (open OR closed pane) that NEWLY needs the
 * human WHILE they are looking at Warden. That closes the asymmetry with the fleet: a
 * watched chat newly needing the human at-Warden previously produced only the raw OS
 * toast, not the "beautiful notification" (WARDEN-68) the bar demands.
 *
 * The tone comes from the pure watchReasonTone (red for a broken agent, amber for
 * waiting, green for completed), and the wording from the pure formatWatchInApp (agent
 * name as the title, reason + verbatim signal as the description). A stable per-key
 * sonner `id` (`warden-watch:<key>` — the SAME identity space fireWatchNotification's OS
 * `tag` uses) means a still-visible ping for the same chat UPDATES rather than stacking.
 * A one-click "Open" action deep-links via App's openChat — the same path the OS ping's
 * click uses. Auto-dismisses (sonner's transience): fires ONCE per genuine new need (the
 * transition detector + cooldown the caller already enforced) and then leaves.
 *
 * Fires ONLY on the VISIBLE branch of the watch fire-loop (the human is present and sees
 * it), so — mirroring the fleet's visible path — NO catch-up miss is recorded: the human
 * saw it, so recording it would only become stale catch-up noise. Never throws.
 */
function fireWatchInApp(
  row: AgentStateRow,
  reason: WatchReason,
  onOpenChat?: (id: string) => void,
): void {
  const { title, description } = formatWatchInApp(row, reason);
  // Themed tone maps reason → sonner variant (WARDEN-68): a broken agent (erroring/stuck)
  // → error (red); waiting → warning (amber); completed → success (green). 'critical' maps
  // to sonner's `error` (parallels the fleet's tone vocabulary); 'warning'/'success' map
  // 1:1. Called as a METHOD on `toast` (not a destructured ref) so its internal binding is
  // preserved.
  const tone = watchReasonTone(reason);
  const method: 'error' | 'warning' | 'success' = tone === 'critical' ? 'error' : tone;
  const key = row.key || row.id;
  toast[method](title, {
    description,
    // Noticeable but still transient — the same horizon the fleet's in-app ping uses.
    duration: 6000,
    // One stable ping per chat (the SAME identity space as the OS `tag`): a still-visible
    // ping for the same chat updates instead of stacking.
    ...(key ? { id: `warden-watch:${key}` } : {}),
    // One-click deep-link to the watched pane — the same openChat path the OS ping uses.
    ...(key && onOpenChat
      ? { action: { label: 'Open', onClick: () => onOpenChat(key) } }
      : {}),
  });
}

export function useAttentionRollup(
  openPanes: string[] = [],
  // Deep-link click handler for the watch ping — reuses App's openChat to land on
  // the pane that needs attention. Optional (the ping still fires without it).
  onOpenChat?: (id: string) => void,
  // WARDEN-426: the pane key the human is currently focused on. Suppresses the
  // per-chat watch ping when a watched pane transitions into a needs-you state
  // WHILE the human is present (Warden visible) AND already reading that exact
  // pane (they can already see it — it's in the OPEN-only AttentionBadge). This
  // is NOT, on its own, an away signal: `focused` is sticky workspace state that
  // is not cleared when Warden hides, so the actual away check is the
  // document.visibilityState passed at the call site (hidden → always fire). Trailing
  // + optional so existing call sites stay compatible.
  focusedPaneKey?: string | null,
  // WARDEN-2226: the Attention experimental feature switch. Off (the default) →
  // none of the three pollers start (no /api/health, /api/activity/stats or
  // /api/agent-states traffic, no remote capture) and the rollup stays empty.
  enabled: boolean = true,
): AttentionRollupState {
  // WARDEN-1408 (roadmap WARDEN-1204 slice 11; the watch set joined in WARDEN-1506,
  // slice 20): the PERSISTED prefs this hook gates on are subscribed from the shared uiStore instead of arriving as
  // parameters — the poller gates and the rollup aggregation re-evaluate through
  // their own subscriptions, exactly as they did through props. The RUNTIME inputs
  // above (openPanes / onOpenChat / focusedPaneKey) STAY explicit
  // parameters — only persisted prefs moved. The per-fact hooks live in one place
  // (uiStore.ts) so every surface reading these facts subscribes identically.
  //
  // WARDEN-1274: the master desktop-alert opt-in. It no longer gates any ATTENTION
  // alert (that channel is retired) — here it does exactly one thing: relax the
  // visibility gate on the three polls below so they keep ticking while Warden is
  // hidden. That relaxation is what keeps the WATCH ping (a user-authored literal,
  // a surviving channel) able to fire while the human is away. Do NOT reintroduce
  // a rollup-diff alert behind it.
  const attentionDesktopAlerts = useAttentionDesktopAlerts();
  // WARDEN-344: which pane states the badge counts (stuck / done since WARDEN-1360).
  const enabledStates = useAttentionStates();
  // WARDEN-378 / WARDEN-1506: pane keys the human opted into per-chat "watch" —
  // unioned into the ?panes= poll so a watched chat is classified even when its pane
  // is NOT open, and diffed for a targeted ping when it newly needs the human.
  const watchedChats = useWatchedChats();
  const [health, setHealth] = useState<HealthData | null>(null);
  const [stats, setStats] = useState<ActivityStats | null>(null);
  const [agentStates, setAgentStates] = useState<AgentStateRow[]>([]);
  // WARDEN-575: the open-pane keys that finished within DONE_RECENT_WINDOW_MS — the
  // membership set the rollup's `done` bucket reads. Kept in STATE (not a ref) so a
  // completion/refesh re-aggregates the rollup and the badge's green section updates.
  const [doneKeys, setDoneKeys] = useState<Set<string>>(() => new Set());
  // WARDEN-476: the watched chats' current states (watched subset of the fetched rows),
  // exposed for the catch-up's return-time reconciliation. See AttentionRollupState.
  const [watchedStates, setWatchedStates] = useState<AgentStateRow[]>([]);
  const [loading, setLoading] = useState(true);
  // WARDEN-571: the hidden-fleet sweep rows (stuck / watch-pattern-matched agents
  // that are NEITHER open NOR watched). Folded into the SAME rollup below so a hidden
  // agent needing attention surfaces in the badge. `sweep_skipped`
  // rows (non-companion / LOCAL hosts the cost gate never probes) are present here too
  // but match no rollup bucket, so they never count. Preserved (not blanked) on a
  // transient fetch failure, mirroring agentStates.
  const [fleetSweepStates, setFleetSweepStates] = useState<AgentStateRow[]>([]);
  // Refs so the interval closures read the LIVE open-panes set without the interval
  // being rebuilt on every openPanes change (which would reset the 10s health cadence).
  const openPanesRef = useRef(openPanes);
  openPanesRef.current = openPanes;
  // WARDEN-378: watched-chats set + the open-chat deep-link, as refs for the same
  // reason (live reads inside the interval closure without rebuilding it). And the
  // per-chat prior-state baseline the watch transition detector diffs against —
  // tracked per-key so a watched-but-closed pane's transitions are correct.
  const watchedChatsRef = useRef(watchedChats);
  watchedChatsRef.current = watchedChats;
  const onOpenChatRef = useRef(onOpenChat);
  onOpenChatRef.current = onOpenChat;
  // WARDEN-426: live focused-pane key, as a ref for the same reason (read inside
  // the interval closure without rebuilding the ~30s poll on every focus change —
  // focus shifts WHAT fires, not WHAT's classified, so it must not reset cadence).
  const focusedPaneRef = useRef(focusedPaneKey);
  focusedPaneRef.current = focusedPaneKey;
  const watchPrevRef = useRef<Record<string, AgentStateRow>>({});
  // The set of keys that were watched when the last watch diff ran. A key NEWLY
  // added to the watch set must start fresh (its first observation is a baseline,
  // not a fire) — so a stale prior carried over from a previous watch session is
  // dropped before the diff (see fetchAgentStates).
  const prevWatchedRef = useRef<Set<string> | null>(null);
  // WARDEN-452: per-key cooldown anchor for the LIVE watch-ping channel. Sibling of
  // watchPrevRef: a {key → {reason, firedAt}} map advanced each fire so a flapping
  // watched chat re-fires ONE ping per episode window, not one per re-entry once the
  // prior toast is gone (escalations override + reset). Pruned to watched keys below
  // so an un-watched key's stale anchor can't suppress a fresh re-watch's first ping.
  const watchLastFiredRef = useRef<WatchLastFiredMap>({});

  // WARDEN-575: the done-detection baseline + window for OPEN panes. `openPrevRef`
  // holds each open pane's last observed state (key → state) so a genuine
  // active→idle completion is detected via isDoneTransition (the narrowed
  // fleet-done rule — active→idle ONLY, deliberately narrower than the watch
  // subsystem's detectWatchCompleted). The ping for a finished OPEN pane reuses the
  // watch-completed delivery (success tone + "finished a task" wording), so the
  // fleet done ping and the per-watch completed ping stay in sync — no duplicate
  // wording/tone to drift.
  const openPrevRef = useRef<Record<string, string>>({});
  // key → epoch-ms the agent finished; entries older than DONE_RECENT_WINDOW_MS are
  // pruned each poll so the "Finished" section is transient.
  const doneRecentRef = useRef<Map<string, number>>(new Map());
  // WARDEN-587: key → epoch-ms the agent ENTERED its current attention state — the
  // timestamp behind the live "stuck 2h 14m" duration suffix on the badge rows. A
  // returning rare-visitor human cannot otherwise tell an agent stuck 90s from one
  // stuck 4h (they render identically today); this adds the missing time dimension so
  // the languishing rows can be triaged from the just-flipped ones. Sibling of
  // doneRecentRef above (also a key→epoch-ms Map stamped on a transition), but broader:
  // doneRecentRef tracks ONLY the active→idle finish (a transient 3-min window), while
  // enteredAtRef tracks EVERY pane's entry into its current state for the whole session.
  //
  // LAZY-HYDRATED from localStorage on the first render (the null-check below) so a
  // human who restarts Warden after lunch still reads "stuck 3h", not "stuck 0s" — the
  // persisted stamps survive across restart (success criterion #2). The null-check is
  // idempotent (a no-op after the first render) and only READS storage, so it is safe
  // in the render pass; it guarantees `.current` is non-null for every fetch/memo/effect
  // that follows. Accessed directly (not via a helper) so the `[]`-deps fetch callbacks
  // need no new dependency.
  const enteredAtRef = useRef<Map<string, number> | null>(null);
  if (enteredAtRef.current === null) {
    enteredAtRef.current = new Map(Object.entries(loadStateEnteredAt()));
  }
  // Whether the stamp map has changed since the last persist. Set on every stamp/prune,
  // cleared by the persist effect below so we only write localStorage when something
  // actually moved (bounded writes on the 30s/90s cadences).
  const enteredAtDirtyRef = useRef(false);

  const fetchHealthStats = useCallback(async () => {
    const after = new Date(Date.now() - ATTENTION_RECENT_WINDOW_MS).toISOString();
    // allSettled: a health OR stats failure must not blank the other half of the
    // rollup, and must not crash the badge. A failed half degrades to null and the
    // last good data for the other half is preserved (state isn't cleared on failure).
    const [healthRes, statsRes] = await Promise.allSettled([
      fetchBounded('/api/health', HEALTH_FETCH_OPTS).then((r) => (r.ok ? (r.json() as Promise<HealthData>) : Promise.reject(new Error(`health ${r.status}`)))),
      fetchBounded(`/api/activity/stats?after=${encodeURIComponent(after)}`, HEALTH_FETCH_OPTS).then((r) => (r.ok ? (r.json() as Promise<ActivityStats>) : Promise.reject(new Error(`stats ${r.status}`)))),
    ]);
    setHealth(healthRes.status === 'fulfilled' ? healthRes.value : null);
    setStats(statsRes.status === 'fulfilled' ? statsRes.value : null);
    setLoading(false);
  }, []);

  const fetchAgentStates = useCallback(async () => {
    const open = openPanesRef.current;
    const watched = watchedChatsRef.current;
    // WARDEN-378: watched ∪ open — a watched chat is classified even when its pane
    // isn't open (the whole point of "watch this chat, step away"). Same ~30s poll,
    // no new poller. Deduped (a watched+open pane is requested once). The server
    // resolves arbitrary ?panes= keys from the cache, so a watched-but-closed key
    // (its chat still in the catalog) resolves the same as an open one.
    const union = Array.from(new Set([...open, ...watched]));
    if (!union.length) { setAgentStates([]); setWatchedStates([]); return; }
    try {
      const res = await fetchBounded(`/api/agent-states?panes=${encodeURIComponent(union.join(','))}`, AGENT_STATE_FETCH_OPTS);
      if (res.ok) {
        const data = (await res.json()) as AgentStatesData;
        const rows = Array.isArray(data?.agents) ? data.agents : [];
        // WARDEN-378: per-chat watch transition detector. Runs on WATCHED keys only,
        // over the full fetched set (which includes watched-but-closed panes). First
        // observation is a baseline (no fire); a ping fires ONLY on a change-into a
        // needs-you state — the near-zero-false-signal bar (chatWatch.diffWatchAlerts).
        if (watched.length) {
          const curByKey = indexByWatchKey(rows);
          // Newly-watched keys (absent from the previous watched set) start fresh:
          // drop any stale prior carried over from a prior watch session so their
          // first observation is a baseline, not a fire (the
          // first-observation-is-baseline rule, applied across un/re-watch).
          const prevWatched = prevWatchedRef.current;
          if (prevWatched) {
            for (const k of watched) {
              if (!prevWatched.has(k)) delete watchPrevRef.current[k];
            }
          }
          prevWatchedRef.current = new Set(watched);
          const alerts = diffWatchAlerts(watchPrevRef.current, curByKey, watched);
          // WARDEN-452: cooldown the LIVE watch-ping channel BEFORE firing. A flapping
          // watched chat re-enters its needs-state on every poll, and each re-entry
          // would ping anew once the prior toast is dismissed / DND'd / auto-timed-out
          // (the OS `tag` only replaces a still-displayed notification). applyWatchCooldown
          // collapses such a key to ONE ping per episode window — escalations to a more
          // urgent need override + reset; same-or-lower-urgency re-entries within the
          // window are suppressed. It returns the subset that may fire + the updated
          // per-key anchor map. Suppressed alerts skip BOTH the fire AND the catch-up
          // record below — else stale awayMisses rows would undermine the catch-up's
          // own dedup. WARDEN-426's focus-gate is a second pre-fire filter on this same
          // loop (now merged on main); both must pass to fire — the cooldown runs first
          // (producing `fireable`), then the focus-gate wraps each survivor's fire+record.
          const now = Date.now();
          const { fire: fireable, lastFired: nextLastFiredRaw } = applyWatchCooldown(
            alerts,
            watchLastFiredRef.current,
            now,
          );
          // Advance the per-key baseline for watched keys. A key observed this poll
          // updates; a watched key ABSENT this poll (host blip / gone chat) KEEPS its
          // last-known state so a recover-into-needs-you still diffs correctly. The
          // map is rebuilt from watched keys only — bounded across a long session,
          // and a stale prior for an un-watched key can't surprise on a re-watch.
          const nextPrev: Record<string, AgentStateRow> = {};
          for (const k of watched) {
            const cur = curByKey[k];
            if (cur) nextPrev[k] = cur;
            else if (watchPrevRef.current[k]) nextPrev[k] = watchPrevRef.current[k];
          }
          watchPrevRef.current = nextPrev;
          // WARDEN-452: prune the cooldown anchors to watched keys (mirrors the nextPrev
          // rebuild above). The gate carried every prior anchor forward; this drops the
          // un-watched ones so the map stays bounded to watched-keys-that-fired and a
          // stale anchor can't suppress a fresh re-watch's first ping.
          const nextLastFired: WatchLastFiredMap = {};
          for (const k of watched) {
            if (nextLastFiredRaw[k]) nextLastFired[k] = nextLastFiredRaw[k];
          }
          watchLastFiredRef.current = nextLastFired;
          // WARDEN-452 + WARDEN-426 compose as two pre-fire filters on this loop,
          // both of which must pass for a ping to fire:
          //  - WARDEN-452 (cooldown): the loop runs over `fireable` — the subset of
          //    `alerts` that survived the per-key cooldown (one ping per flapping
          //    need-episode; escalations override + reset). A suppressed re-entry
          //    never reaches here, so it skips BOTH the fire AND the catch-up record.
          //  - WARDEN-426 (focus-gate): for each surviving alert, `shouldFireWatch`
          //    decides whether to actually ping given the human's focus + presence.
          for (const a of fireable) {
            // WARDEN-426: focus-gate the ping — if the human is BOTH focused on
            // this exact pane AND present (Warden visible), skip the ping: a focused
            // pane is open + visible, so they can already see it via the OPEN-only
            // AttentionBadge. `shouldFireWatch` also takes the live
            // document.visibilityState: `focused` is STICKY workspace state that is NOT
            // cleared when Warden hides, so when the human is AWAY (hidden) the ping
            // ALWAYS fires regardless of focus — that is the watch feature's purpose
            // (watch, step away, get pinged) and the badge is not visible to carry the
            // signal while away. Gating on focus alone would swallow the away-ping
            // entirely (the baseline above already advanced → no later re-fire either).
            //
            // WARDEN-530: with the gate passed, visibility now BRANCHES the delivery
            // channel:
            //   - VISIBLE  → fireWatchInApp — the crafted, themed IN-APP sonner ping, the
            //     reliable at-Warden signal (an OS banner is fragile when Warden is the
            //     focused app: OSes suppress banners for the focused window or under DND).
            //     NO catch-up record — the human is present and sees it, mirroring the
            //     fleet's visible path (which records no miss).
            //   - HIDDEN   → unchanged: fireWatchNotification (the OS away toast) + the
            //     shouldRecordMiss/recordWatchMiss recovery net (WARDEN-417).
            // The focus-gate wraps BOTH branches; the only case BOTH are skipped is
            // present + focused-on-this-pane, where neither a transient ping NOR a
            // catch-up record is wanted (the human saw it in the badge).
            if (shouldFireWatch(focusedPaneRef.current, a.row, document.visibilityState)) {
              if (document.visibilityState === 'visible') {
                // WARDEN-530: the at-Warden crafted ping — reason-specific, themed, and
                // one-click deep-linkable. No catch-up miss: the human is present.
                fireWatchInApp(a.row, a.reason, onOpenChatRef.current);
              } else {
                // WARDEN-378: fire the OS notification. WARDEN-417: capture whether
                // the OS channel DELIVERED it (false on unsupported / denied /
                // restrictive-webview) so the catch-up records ONLY what the OS
                // lost — not a duplicate channel.
                const delivered = fireWatchNotification(a.row, a.reason, onOpenChatRef.current);
                // WARDEN-417: durably record the ping for the in-app catch-up
                // surfaced on return (watchCatchup) when the OS channel LOST it
                // (delivered === false) OR the human is away (hidden — a delivered
                // ping may yet be cleared / DND'd). A ping the OS delivered to a
                // PRESENT human is NOT recorded (they saw it). shouldRecordMiss is
                // the pure, unit-tested gate carrying BOTH outcomes. Never throws.
                if (shouldRecordMiss(delivered, document.visibilityState)) recordWatchMiss(a.row, a.reason);
              }
            }
          }
        }
        // The rollup (AttentionBadge) stays OPEN-only (WARDEN-344): a watched-but-
        // closed pane does NOT inflate the fleet attention count — its signal reaches
        // the human through the targeted watch ping, not the lumped badge.
        const openSet = new Set(open);
        const openRows = rows.filter((r) => openSet.has(r.key ?? r.id));
        setAgentStates(openRows);
        // WARDEN-575: detect genuine active→idle COMPLETIONS on OPEN panes and (a)
        // keep a time-boxed "recently finished" set that feeds the badge's green
        // `done` bucket, and (b) fire a positive "agent X finished" ping on the NEW
        // transition. Watched chats are EXCLUDED here — the watch subsystem above
        // already pings their `completed` transition, so this covers the open-but-
        // NOT-watched panes (the fleet). Uses isDoneTransition (active→idle ONLY —
        // narrower than detectWatchCompleted, which the opt-in watch subsystem keeps
        // broad) + the watch-completed delivery, so wording/tone match. A crash/stall
        // → idle does NOT read as a finish here (only a genuine active→idle does).
        const watchedSetForDone = new Set(watched);
        const prevOpen = openPrevRef.current;
        const doneRecent = doneRecentRef.current;
        // WARDEN-587: the enteredAt stamp map (lazy-hydrated from localStorage; non-null
        // after the first render). Read once here so every row stamps the same live Map.
        const enteredAt = enteredAtRef.current as Map<string, number>;
        const now = Date.now();
        const nextOpenPrev: Record<string, string> = {};
        for (const r of openRows) {
          const key = r.key ?? r.id;
          nextOpenPrev[key] = r.state;
          // WARDEN-587: stamp when this key ENTERED its current state, so the badge row
          // can show a live "stuck 2h 14m" duration. Covers EVERY open row (watched
          // panes that are also open appear in the badge and need durations too), so it
          // runs BEFORE the watched done-ping `continue`. prevOpen holds each key's prior
          // state from the last poll; computeEnteredAt is the pure stamp/reset/keep rule
          // (null → keep the existing stamp):
          //   - first observation (no prev)            → stamp `now` as a baseline;
          //   - genuine transition (prev !== state)    → reset the stamp to `now`;
          //   - unchanged                              → keep the stamp (keeps growing).
          // The formatter (formatStateDuration) suppresses the sub-minute window, so a
          // first-observation baseline never reads as a false "0s"/"<1m" — the suffix
          // appears only once the state has held ≥1m (the languishing-vs-just-flipped
          // signal a returning human needs). An agent that finished (active→idle) is a
          // transition like any other, so its done row gets the finish time as its
          // enteredAt for free — the same stamp doneRecentRef records.
          //
          // WARDEN-1360: a row in a retired guess state (erroring/waiting/blocked)
          // reaches no badge section, so its stamp is skipped — but `prevOpen` still
          // advances (the state-change detector below reads it), so a later transition
          // INTO a visible state (e.g. erroring → stuck) correctly stamps fresh.
          const prev = prevOpen[key];
          if (!RETIRED_GUESS_STATES.has(r.state)) {
            const nextEnteredAt = computeEnteredAt(prev ?? null, r.state, enteredAt.has(key), now);
            if (nextEnteredAt !== null && enteredAt.get(key) !== nextEnteredAt) {
              enteredAt.set(key, nextEnteredAt);
              enteredAtDirtyRef.current = true;
            }
          }
          if (watchedSetForDone.has(key)) continue; // watched → the watch ping handles it
          if (isDoneTransition(prev ?? null, r.state)) {
            // WARDEN-1274: stamp the passive green "Finished" bucket ONLY. The ping
            // that used to fire here is retired — active→idle is inferred from the
            // regex classifier, so an agent that CRASHED back to its prompt read as a
            // finish, and the human skips reviewing the failure. As a passive cue the
            // human opts to look at, that imprecision is acceptable; as an
            // interruption it was not. Do not re-add a fire here.
            doneRecent.set(key, now);
          }
        }
        openPrevRef.current = nextOpenPrev;
        // Prune the recently-finished window: drop entries older than the horizon, and
        // drop a key whose pane is no longer idle (it went active again → no longer
        // "just finished"). A pane ABSENT this poll keeps its entry (host blip).
        const currentlyIdleKeys = new Set(openRows.filter((r) => r.state === 'idle').map((r) => r.key ?? r.id));
        for (const [k, t] of doneRecent) {
          if (now - t > DONE_RECENT_WINDOW_MS || (nextOpenPrev[k] !== undefined && !currentlyIdleKeys.has(k))) {
            doneRecent.delete(k);
          }
        }
        setDoneKeys(new Set(doneRecent.keys()));
        // WARDEN-476: expose the watched chats' CURRENT states — the WATCHED subset of
        // the pre-open-filter `rows` (which include watched-but-closed panes the open
        // filter above just discarded). This is the data the per-chat watch catch-up
        // reconciles away misses against on return, so a miss whose chat recovered is
        // suppressed. It is already in-flight on THIS same poll (fetched for the watch
        // diff above), so it adds zero SSH cost. Built before the open filter drops the
        // watched-but-closed rows — those are exactly the chats the catch-up covers.
        const watchedSet = new Set(watched);
        setWatchedStates(rows.filter((r) => watchedSet.has(r.key ?? r.id)));
      }
    } catch {
      // A failed state poll must not blank the other halves or crash the badge.
    }
  }, []);

  // WARDEN-571: the hidden-fleet sweep fetch. Classifies every active chat that is
  // NEITHER open NOR watched, so a hidden agent stuck-looping / waiting for input /
  // error-spamming surfaces in the badge instead of reading HEALTHY forever. The sweep
  // is companion-backed (no SSH sweep — one batched companion RPC per hidden host per
  // sweep); non-companion / LOCAL hosts come back `sweep_skipped` and never inflate the
  // count. The result folds into the SAME rollup (see the useMemo below), so the existing
  // badge + opt-in alert fire for a hidden agent that newly needs attention — Snooze
  // (WARDEN-551), mute, and the
  // excludeFocusedPane (WARDEN-482) exclusion all apply unchanged because the rows are
  // ordinary AgentStateRow's bucketed by the same buildAttentionRollup.
  const fetchFleetStates = useCallback(async () => {
    const open = openPanesRef.current;
    const watched = watchedChatsRef.current;
    // The sweep set = the whole fleet MINUS what the 30s open∪watched poll already
    // covers. Pass the union as ?exclude= so the sweep never re-classifies (or double-
    // counts) a pane the faster poll owns.
    const exclude = Array.from(new Set([...open, ...watched]));
    try {
      const res = await fetchBounded(`/api/agent-states/fleet?exclude=${encodeURIComponent(exclude.join(','))}`, FLEET_SWEEP_FETCH_OPTS);
      if (res.ok) {
        const data = (await res.json()) as AgentStatesData;
        const rows = Array.isArray(data?.agents) ? data.agents : [];
        // Defensive: a pane that just became open/watched between this sweep and the
        // last must NOT contribute a sweep row — it is now owned by the 30s poll, and a
        // stale sweep copy would double-count it for up to one sweep cycle. The server
        // already excludes these via ?exclude=; this is the belt-and-suspenders guard.
        const owned = new Set([...open, ...watched]);
        const sweptRows = rows.filter((r) => !owned.has(r.key ?? r.id));
        // WARDEN-587: stamp an enteredAt baseline for a hidden-fleet row the FIRST sweep
        // it appears. The sweep has no per-key prior-state baseline (unlike the open-pane
        // loop), so a swept agent's duration starts when first swept — the documented
        // approximation (same as its classification today). A swept key that was already
        // stamped (prior sweep, or persisted across restart) keeps its stamp. sweep_skipped
        // rows match no attention bucket and never render, but stamping them is harmless
        // (they carry no row into the rollup) and keeps the map bounded to real keys.
        const enteredAt = enteredAtRef.current as Map<string, number>;
        const sweepNow = Date.now();
        for (const r of sweptRows) {
          // WARDEN-1360: a retired guess state reaches no badge section — no stamp.
          if (RETIRED_GUESS_STATES.has(r.state)) continue;
          const key = r.key ?? r.id;
          if (!enteredAt.has(key)) { enteredAt.set(key, sweepNow); enteredAtDirtyRef.current = true; }
        }
        // WARDEN-587: prune the stamp map to currently-live keys — bounded growth.
        // Relocated here from the rollup useMemo: mutating a persistence-feeding ref
        // inside a memo is a side-effect anti-pattern React may double-invoke under
        // StrictMode (the doneRecentRef sibling prunes in a fetch callback for the
        // same reason). This
        // callback is the natural home for the SHARED map's prune because it alone has
        // the freshest data from BOTH sources natively — `open`/`watched` via the refs
        // above and `sweptRows` from the fetch just above — so one prune is correct with
        // no per-source split, AND it runs even when no pane is open (the sweep covers the
        // hidden fleet regardless, so open-pane-only fetchAgentStates can't own this).
        //
        // BLIP SAFETY (success criterion #2 — a transient catalog miss must not wipe
        // persisted durations): liveness is tested against the open∪watched KEY SET
        // (human intent — the panes the human currently has open/watched), NOT the
        // resolved rows. A catalog blip empties /api/agent-states (openRows → []) but
        // leaves the open∪watched key set unchanged, so an open pane that didn't resolve
        // this poll is still "live" and its persisted stamp is KEPT. The prior useMemo
        // prune tested the RESOLVED rows, so a blip (empty openRows + a non-empty
        // concurrent sweep) deleted EVERY open-pane stamp and the persist effect wrote the
        // emptied map to localStorage — wiping restart continuity for all open panes.
        //
        // A key is pruned only when it left open∪watched (the human closed/un-watched it)
        // AND is not currently swept (the hidden-fleet sweep still owns it — preserves
        // duration continuity across a close→sweep transition). A recovered hidden agent
        // (no longer swept, not open) is pruned — its duration is moot.
        const liveKeys = new Set<string>([...open, ...watched]);
        for (const r of sweptRows) liveKeys.add(r.key ?? r.id);
        let prunedStamps = false;
        for (const k of Array.from(enteredAt.keys())) {
          if (!liveKeys.has(k)) { enteredAt.delete(k); prunedStamps = true; }
        }
        if (prunedStamps) enteredAtDirtyRef.current = true;
        setFleetSweepStates(sweptRows);
      }
      // A failed sweep must not blank the rollup (mirrors fetchAgentStates) — leave the
      // prior sweep rows in place.
    } catch {
      // best-effort: keep the last good sweep rows.
    }
  }, []);

  // Health + stats on the 10s cadence (unchanged from WARDEN-228). Visibility-
  // gated: a backgrounded tab never burns requests; on regaining focus we poll
  // immediately because state may be stale while hidden. EXCEPT when desktop
  // alerts are opted in (WARDEN-259), where the poll keeps running while hidden
  // (runWhileHidden) so the rollup is CURRENT the instant the human returns
  // instead of showing a stale fleet until the next tick. (Consolidated
  // WARDEN-753.) WARDEN-1274 left this cadence EXACTLY as it was: the alert that
  // originally motivated the relaxation is retired, but changing when the poll
  // runs would change what the passive readout shows for the same fleet state,
  // and this slice preserves that byte-for-byte.
  useVisiblePoller(fetchHealthStats, HEALTH_POLL_MS, [fetchHealthStats, attentionDesktopAlerts, enabled], {
    runWhileHidden: () => attentionDesktopAlerts,
    enabled,
  });

  // Pane states on the dedicated ~30s cadence (WARDEN-344). Classifies the OPEN
  // panes ∪ the watched-chats set (WARDEN-378 — a watched chat is classified even
  // when its pane isn't open); an empty union is a cheap no-op. Re-fires immediately
  // when the open-panes OR watched set changes so a freshly-watched / freshly-opened
  // pane surfaces within a poll, not after 30s — that immediate re-fire is exactly
  // why openPanes/watchedChats are in the deps (the hook tears down + rebuilds, re-
  // mount-polling on the change). Visibility relaxation fires while hidden when
  // desktop alerts are opted in OR any chat is watched (step-away case): WARDEN-378,
  // a watched chat must keep being classified while Warden is hidden (the human
  // stepped away — the watch's whole premise). That second clause is the LOAD-BEARING
  // one after WARDEN-1274: the surviving watch ping is fired from this very poll, so
  // removing the relaxation would silently kill the away-watch. (Consolidated
  // WARDEN-753.)
  useVisiblePoller(
    fetchAgentStates,
    AGENT_STATE_POLL_MS,
    [fetchAgentStates, attentionDesktopAlerts, openPanes, watchedChats, enabled],
    { runWhileHidden: () => attentionDesktopAlerts || watchedChats.length > 0, enabled },
  );

  // Fleet sweep on a DEDICATED slow cadence (~90s — distinct from the 30s open∪watched
  // poll above) so a HIDDEN agent needing attention surfaces within one sweep cycle
  // (WARDEN-571). The sweep is companion-backed (no SSH sweep — one batched companion RPC
  // per hidden host per sweep; the 30s subscription TTL evicts between sweeps). It runs
  // whenever its results would be ACTED on — Warden visible (the badge shows them) OR
  // desktop alerts opted in (runWhileHidden, so the badge is current on return) —
  // mirroring the 30s poll's visibility relaxation. The exclude set is read LIVE via refs (openPanesRef/watchedChatsRef), so
  // opening/watching a pane (which SHRINKS the sweep set) never rebuilds this slow
  // cadence — responsiveness for those panes is the 30s poll's job; this is the
  // background sweep for everything else. (Consolidated WARDEN-753.)
  useVisiblePoller(fetchFleetStates, FLEET_SWEEP_POLL_MS, [fetchFleetStates, attentionDesktopAlerts, enabled], {
    runWhileHidden: () => attentionDesktopAlerts,
    enabled,
  });

  // Derive the rollup from the three signals + the per-state toggle. useMemo so a
  // toggle change re-aggregates without a refetch, and so the badge only re-renders
  // when something that affects the count actually changed.
  // WARDEN-571: the hidden-fleet sweep rows are folded in HERE — alongside the open-
  // pane agentStates — so a hidden agent needing attention (stuck / watch-pattern
  // matched) appears as a needs-attention row. sweep_skipped rows match no
  // bucket and never count. buildAttentionRollup is unchanged (it buckets by state);
  // the fold is purely the concatenation here.
  //
  // WARDEN-344 invariant preserved: the rollup stays OPEN-only — a WATCHED-but-closed
  // pane surfaces via the targeted watch ping, not the lumped badge. The sweep's purpose
  // is precisely the HIDDEN / un-watched fleet, so a sweep row whose pane is currently
  // OPEN or WATCHED is dropped before the merge. This also closes the ≤1-sweep-cycle
  // stale window (a pane swept, then newly opened/watched) so the invariant never
  // transiently breaks and an open pane is never double-counted (its open row in
  // agentStates is always the current one). agentStates is already open-only.
  //
  // WARDEN-575: doneKeys — the open-pane keys that finished within
  // DONE_RECENT_WINDOW_MS — seeds the rollup's green `done` bucket (a passive, transient
  // "just finished" cue in the badge). It does NOT affect the increase-only alert gate
  // (done is excluded from `total` in buildAttentionRollup), so the sweep fold above and
  // the done bucket compose without either perturbing the other.
  const rollup = useMemo(() => {
    const covered = new Set([...openPanes, ...watchedChats]);
    const sweepRows = fleetSweepStates.filter((r) => !covered.has(r.key ?? r.id));
    // WARDEN-587: attach each row's enteredAt stamp (the epoch-ms it entered its current
    // state) so the badge rows + directed callout can render a live duration suffix.
    // PURE READ of the stamp map only — the map is mutated (stamped on transition in
    // fetchAgentStates / fetchFleetStates, pruned to live keys in fetchFleetStates) in the
    // FETCH CALLBACKS, never here. Mutating a persistence-feeding ref inside useMemo is a
    // side-effect anti-pattern: React may double-invoke a memo under StrictMode / concurrent
    // rendering, and a discarded recompute can desync the dirty flag + map. The map is also
    // pruned there (not here) so a transient catalog blip can't wipe persisted durations —
    // see fetchFleetStates for the blip-safe liveness test (success criterion #2).
    const stamps = enteredAtRef.current;
    const allRows = [...agentStates, ...sweepRows];
    const stamped = stamps
      ? allRows.map((r) => {
          const enteredAt = stamps.get(r.key ?? r.id);
          return typeof enteredAt === 'number' ? { ...r, enteredAt } : r;
        })
      : allRows;
    return buildAttentionRollup(health, stats, stamped, { enabledStates, doneKeys });
  }, [health, stats, agentStates, fleetSweepStates, openPanes, watchedChats, enabledStates, doneKeys]);

  // WARDEN-587: persist the enteredAt stamp map to localStorage whenever a poll changed
  // it (a transition/first-observation stamp in fetchAgentStates/fetchFleetStates, or a
  // prune in fetchFleetStates). Runs after each poll updates the row state (the deps), so
  // a restart hydrates the same durations and a returning human reads "stuck 3h", not
  // "stuck 0s". Bound to one write per poll cycle via the dirty flag. Reads the ref
  // directly (no helper) so there is no extra dependency.
  useEffect(() => {
    if (!enteredAtDirtyRef.current) return;
    enteredAtDirtyRef.current = false;
    const map = enteredAtRef.current;
    if (map) saveStateEnteredAt(Object.fromEntries(map));
  }, [agentStates, fleetSweepStates]);

  // WARDEN-2226: switched off, the hook reports nothing — whatever a previous
  // (enabled) stretch left in state is not served as a live rollup.
  if (!enabled) return { rollup: EMPTY_ATTENTION_ROLLUP, loading: false, watchedStates: NO_WATCHED_STATES };
  return { rollup, loading, watchedStates };
}

const NO_WATCHED_STATES: AgentStateRow[] = [];
