// useTokenBudget — the live data source + DEBOUNCED one-shot alarm for the
// token-spend budget (WARDEN-415).
//
// Polls /api/budget on a slow cadence (~120s, matching the backend accumulator
// in src/server.js — which itself reuses the existing per-session token fetch on
// the same beat). /api/budget is a cheap cache read (no SSH), so this poll is
// light even when the budget is disabled. On a genuine crossing into an alerted
// state (shouldFireBudgetAlert) it fires ONCE:
//   - an in-app sonner toast (the "beautiful notification" surface) with a
//     "View sessions" action that deep-links to the All Sessions usage view, AND
//   - an OS desktop notification (the "while the founder is away" channel) when
//     the human opted into desktop alerts (the uiStore attentionDesktopAlerts
//     pref — subscribed internally, WARDEN-1408).
//
// Delivery rules (mirrors useAttentionRollup's away/at-Warden split so there is
// never a double fire):
//   - toast fires when Warden is VISIBLE (the human is here);
//   - desktop fires when HIDDEN + opted-in (the human stepped away);
//   - a breach that happened WHILE AWAY is caught up as a toast on focus-regain
//     (so the founder learns about it the moment they return), re-arming only
//     after the budget recovers.
//
// The desktop master toggle (the uiStore attentionDesktopAlerts pref) gates the
// OS notification — the same opt-in the attention alerts respect. The budget's
// own master switch (config.tokenBudgetEnabled) gates whether /api/budget
// reports an alerted state at all; when off, this hook never fires.
import { useState, useEffect, useRef } from 'react';
import { toast } from 'sonner';
import {
  type BudgetState,
  EMPTY_BUDGET,
  shouldFireBudgetAlert,
  pickBudgetChannel,
  formatBudgetMessageWith,
} from '@/lib/tokenBudget';
import { fireBudgetNotification } from '@/lib/desktopAlerts';
import { formatTokens } from '@/lib/formatTokens';
import { fetchBounded, pollerFetchOptions } from '@/lib/api';
import { useAttentionDesktopAlerts, uiStore } from '@/lib/uiStore';

// Match the backend accumulator's beat. The endpoint is a cheap cache read, so
// this stays light; aligning to BUDGET_INTERVAL_MS means a poll lands soon after
// each backend sweep rather than racing it.
const BUDGET_POLL_MS = 120_000;
// WARDEN-1144: the read gates `loading`, so it is bounded on the POLLER policy —
// no retries, deadline < the period (capped at the one-shot default, so this slow
// 120s cadence gets an 8s leash rather than a uselessly long 60s one). The next
// tick is the retry.
const FETCH_OPTS = pollerFetchOptions(BUDGET_POLL_MS);

export interface UseTokenBudgetArgs {
  /** Deep-link: open the All Sessions usage view (the offending session floats top). */
  onOpenSessions?: () => void;
  /**
   * WARDEN-2226: the Token budgets experimental-feature switch. Defaults TRUE so a
   * caller that does not pass it is unchanged; App passes the live switch. Off →
   * the poll never starts (no /api/budget traffic, no alarm) and any state left
   * from an earlier enabled stretch is not served.
   */
  enabled?: boolean;
}

export interface UseTokenBudgetResult {
  budget: BudgetState;
  /** True only during the very first fetch (before any data has arrived). */
  loading: boolean;
}

export function useTokenBudget(
  { onOpenSessions, enabled: featureEnabled = true }: UseTokenBudgetArgs = {},
): UseTokenBudgetResult {
  // WARDEN-1408 (roadmap WARDEN-1204 slice 11): the master desktop-alert opt-in
  // is subscribed from the shared uiStore instead of arriving as an arg — the
  // notification gate + the hidden-tick relaxation below re-evaluate through the
  // subscription exactly as they did through the prop. Runtime callbacks
  // (onOpenSessions) STAY explicit args — only the persisted pref moved. hostLabels
  // (WARDEN-1665, slice 45) is read from the store at alarm time inside deliver().
  const attentionDesktopAlerts = useAttentionDesktopAlerts();
  const [budget, setBudget] = useState<BudgetState>(EMPTY_BUDGET);
  const [loading, setLoading] = useState(true);

  // Live refs so the poll closure + visibility listener read current values
  // without rebuilding the interval (which would reset the cadence).
  const onOpenSessionsRef = useRef(onOpenSessions);
  onOpenSessionsRef.current = onOpenSessions;

  // --- Debounce state (refs — updating them never re-renders) ---
  // prevRef: the last observed snapshot, for the crossing detector.
  const prevRef = useRef<BudgetState | null>(null);
  // primedRef: false until the first real observation lands (baseline).
  const primedRef = useRef(false);
  // shownForBreachRef: whether the CURRENT alerted stretch has already been
  // surfaced as an in-app TOAST. Re-arms (false) only when the budget recovers,
  // so a persistent breach never repeats the toast and a fresh breach after
  // recovery fires. Stays false while only the desktop channel fired (hidden) so
  // the focus-regain catch-up can surface the toast on return — the at-Warden
  // view of the same crossing, not a repeat of one already toasted while visible.
  const shownForBreachRef = useRef(false);

  // Deliver a breach through exactly ONE channel, picked by pickBudgetChannel so
  // the toast (visible) and the desktop notification (hidden + opted-in) never
  // fire at the same instant. Returns whether the in-app TOAST fired — the caller
  // records this in shownForBreachRef so the focus-regain catch-up surfaces a
  // breach whose toast was suppressed while hidden (desktop or none) and skips
  // one already toasted while visible.
  const deliver = (b: BudgetState): boolean => {
    const { title, body } = formatBudgetMessageWith(b, formatTokens, uiStore.getState().hostLabels);
    const open = () => onOpenSessionsRef.current?.();
    const channel = pickBudgetChannel(
      document.visibilityState === 'visible',
      attentionDesktopAlerts,
    );
    if (channel === 'toast') {
      // In-app sonner: the visible-channel surface. Single one-shot per crossing.
      toast.warning(title, {
        description: body,
        duration: 12_000,
        action: { label: 'View sessions', onClick: open },
      });
    } else if (channel === 'desktop') {
      // OS notification: the away-channel surface. The toast is deliberately
      // suppressed here (hidden) and caught up on focus-regain instead.
      fireBudgetNotification(title, body, open);
    }
    return channel === 'toast';
  };

  const fetchBudget = async () => {
    try {
      const r = await fetchBounded('/api/budget', FETCH_OPTS);
      if (!r.ok) return;
      const next = (await r.json()) as BudgetState;
      if (!next || typeof next !== 'object') return;
      setBudget(next);
      evaluate(next);
    } catch {
      // A failed poll must not crash the hook or blank the progress surface.
    } finally {
      // The first fetch lands the cache; afterwards the slow-cadence poll keeps
      // it fresh. Loading stays true only until that first response resolves.
      setLoading(false);
    }
  };

  // The debounce + delivery decision, split out so fetchBudget and the
  // focus-regain listener share one implementation.
  const evaluate = (next: BudgetState) => {
    const prev = prevRef.current;
    // Baseline priming: the FIRST observation seeds prev without firing — BUT a
    // pre-existing breach at launch/reload IS surfaced once (the human just
    // opened Warden and a runaway is already burning; they should learn now,
    // unlike the attention system whose "While you were away" banner covers it).
    // deliver returns whether the toast fired; if only the desktop channel fired
    // (hidden), shownForBreachRef stays false so the catch-up surfaces the toast
    // on focus-regain.
    if (!primedRef.current) {
      primedRef.current = true;
      if (next.alerted && deliver(next)) shownForBreachRef.current = true;
      prevRef.current = next;
      return;
    }
    if (shouldFireBudgetAlert(prev, next)) {
      if (deliver(next)) shownForBreachRef.current = true;
    }
    // Re-arm when recovered (both thresholds back under) so the next breach fires.
    if (!next.alerted) shownForBreachRef.current = false;
    prevRef.current = next;
  };

  // Slow-cadence poll + immediate seed. Runs regardless of `enabled` because
  // /api/budget is a cheap cache read and reports enabled:false when off — so a
  // mid-session enable (false→true crossing) is caught naturally without extra
  // plumbing. Visibility-gated: a backgrounded tab never burns polls UNLESS the
  // human opted into desktop alerts (then the away-alarm needs a live trigger,
  // mirroring useAttentionRollup).
  useEffect(() => {
    if (!featureEnabled) return;
    void fetchBudget();
    const tick = () => {
      if (attentionDesktopAlerts || document.visibilityState === 'visible') void fetchBudget();
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      // Catch-up: a breach that crossed while away surfaces as a toast the
      // moment the human returns. It would otherwise be silently one-shot past:
      // while hidden the crossing fired only the desktop channel (or nothing,
      // when not opted in), so shownForBreachRef is still false. Now visible,
      // deliver picks the toast channel and records it shown — the at-Warden
      // surfacing of the same crossing, never a repeat of one already toasted.
      const cur = prevRef.current;
      if (cur && cur.alerted && !shownForBreachRef.current) {
        if (deliver(cur)) shownForBreachRef.current = true;
      }
      void fetchBudget();
    };
    const intervalId = window.setInterval(tick, BUDGET_POLL_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attentionDesktopAlerts, featureEnabled]);

  if (!featureEnabled) return { budget: EMPTY_BUDGET, loading: false };
  return { budget, loading };
}
