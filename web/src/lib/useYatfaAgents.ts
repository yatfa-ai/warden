// The yatfa agents feed hook (WARDEN-2274): ONE EventSource on
// GET /api/yatfa/agents/stream while the `yatfaAgents` experimental switch is on,
// folded into the pure reducer in yatfaAgents.ts. Switch off (or unmounted) → the
// source is closed and NO request is made at all.
//
// After a terminal `ended` frame the source is closed and never reopened: the
// server ended the feed on purpose (access ended, disconnected). A transport
// error is different — the list is KEPT (not blanked) and `reconnecting` is set
// until the next frame. EventSource retries a dropped connection by itself; when
// it gives up (readyState CLOSED — e.g. the 404 `feature_off` an optimistic
// switch-on can race) one explicit retry is scheduled here.

import { useEffect, useReducer, useState } from 'react';
import { useFeature } from '@/lib/appConfigHooks';
import { applyYatfaFrame, INITIAL_YATFA_AGENTS, type YatfaAgentsState } from '@/lib/yatfaAgents';

export const YATFA_AGENTS_STREAM_URL = '/api/yatfa/agents/stream';
/** The frame names the route writes; the payload's own `type` decides what a frame means. */
export const YATFA_FRAME_EVENTS = ['agents', 'state', 'ended'] as const;
/** Delay before reopening a source the browser gave up on. */
export const YATFA_RETRY_MS = 5_000;

type Action = { kind: 'frame'; data: unknown } | { kind: 'reset' };

function reduce(state: YatfaAgentsState, action: Action): YatfaAgentsState {
  return action.kind === 'reset' ? INITIAL_YATFA_AGENTS : applyYatfaFrame(state, action.data);
}

export interface YatfaAgentsFeed {
  readonly enabled: boolean;
  readonly state: YatfaAgentsState;
  /** True between a transport error and the next frame; the list is kept meanwhile. */
  readonly reconnecting: boolean;
}

/**
 * `active: false` keeps the feed closed even with the switch on, so a caller that
 * only sometimes needs the list (PaneGrid, for a session pane's agent name) opens
 * no second stream while it has no use for one. Defaults to true.
 */
export function useYatfaAgents({ active = true }: { active?: boolean } = {}): YatfaAgentsFeed {
  const featureOn = useFeature('yatfaAgents');
  const enabled = featureOn && active;
  const [state, dispatch] = useReducer(reduce, INITIAL_YATFA_AGENTS);
  const [reconnecting, setReconnecting] = useState(false);

  useEffect(() => {
    if (!enabled) return undefined;
    dispatch({ kind: 'reset' });
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let done = false; // an `ended` frame, or this effect cleaned up

    const open = () => {
      timer = null;
      const es = new EventSource(YATFA_AGENTS_STREAM_URL);
      source = es;
      es.onopen = () => setReconnecting(false);
      for (const name of YATFA_FRAME_EVENTS) {
        es.addEventListener(name, (e) => {
          if (done) return;
          setReconnecting(false);
          dispatch({ kind: 'frame', data: (e as MessageEvent).data });
          if (name === 'ended') { done = true; es.close(); }
        });
      }
      es.onerror = () => {
        if (done) return;
        setReconnecting(true);
        if (es.readyState === EventSource.CLOSED) {
          es.close();
          timer = setTimeout(open, YATFA_RETRY_MS);
        }
      };
    };
    open();

    return () => {
      done = true;
      if (timer) clearTimeout(timer);
      source?.close();
      setReconnecting(false);
    };
  }, [enabled]);

  return { enabled, state: enabled ? state : INITIAL_YATFA_AGENTS, reconnecting: enabled && reconnecting };
}
