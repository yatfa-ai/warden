// A yatfa agent's Session pane as a pane-grid tile (WARDEN-2286; contract
// WARDEN-2237 section 7). The page is the yatfa origin's own
// `/warden/agents/<id>/session`, shown in an Electron <webview>.
//
// This component NEVER builds the URL and NEVER sees a token: it asks Electron
// main to prepare the pane (`prepareYatfaPane`), which teaches main the yatfa
// origin BEFORE the attach (main vets the attach synchronously) and hands back
// the exact `src`, used verbatim. The bearer is attached by main to requests for
// that origin only. Closing the tile only removes the pane — no chat, tmux
// session or kill is involved (App.closePane, never /api/kill).
//
// The pane talks back (WARDEN-2290, contract section 8.1): a Warden-owned guest
// script forwards its ready/agent/state/waiting/access_ended messages as the
// web view's `ipc-message` events; each is re-validated by parsePaneMessage and
// folded by reducePane into the header (name, state dot, "waiting for you"). When
// access ends the web view is unmounted and Warden shows its own notice instead
// of a blank or sign-in page.

import { useCallback, useEffect, useRef, useState } from 'react';
import { StatusDot, type StatusTone, type StatusVariant } from '@/components/StatusDot';
import { prepareYatfaPane } from '@/lib/electron';
import { PANE_DRAG_MIME } from '@/lib/dnd';
import {
  initialPaneView, paneMessageFromIpc, reducePane,
  type PaneAgentState, type PaneIpcEvent, type PaneView,
} from '@/lib/yatfaPaneMessages';
import { yatfaSessionPaneNotice, yatfaSessionPaneName, type YatfaSessionPaneFailure } from '@/lib/yatfaSessionPane';

type TileState =
  | { kind: 'preparing' }
  | { kind: 'ready'; src: string }
  | { kind: 'unavailable'; reason: YatfaSessionPaneFailure };

// The state dot for what the pane reports about its agent.
const PANE_DOT: Record<PaneAgentState, { tone: StatusTone; variant: StatusVariant; label: string }> = {
  live: { tone: 'green', variant: 'solid', label: 'Session live' },
  connecting: { tone: 'yellow', variant: 'pulse', label: 'Session connecting' },
  disconnected: { tone: 'gray', variant: 'ring', label: 'Session disconnected' },
  ended: { tone: 'gray', variant: 'square', label: 'Agent ended' },
};

interface Props {
  /** The pane id (`yatfa-session:<uuid>`) — the drag payload. */
  id: string;
  /** The agent's UUID, parsed from the pane id by the caller. */
  agentId: string;
  /** The agent's name from the agents feed; null/empty falls back to a neutral label. */
  name: string | null;
  focused: boolean;
  maximized: boolean;
  onFocus: () => void;
  onClose: () => void;
  onToggleMax: () => void;
}

export function YatfaSessionTile({ id, agentId, name, focused, maximized, onFocus, onClose, onToggleMax }: Props) {
  const [state, setState] = useState<TileState>({ kind: 'preparing' });
  const [attempt, setAttempt] = useState(0);
  const [pane, setPane] = useState<PaneView>(initialPaneView);
  const webviewRef = useRef<HTMLElement | null>(null);
  const src = state.kind === 'ready' ? state.src : null;
  const accessEnded = pane.accessEnded !== null;

  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'preparing' });
    setPane(initialPaneView());
    void prepareYatfaPane(agentId).then((r) => {
      if (cancelled) return;
      setState(r.ok ? { kind: 'ready', src: r.src } : { kind: 'unavailable', reason: r.reason });
    });
    return () => { cancelled = true; };
  }, [agentId, attempt]);

  // The pane's own messages. Attached while a web view is mounted; access ended
  // unmounts it (below), which removes the listener.
  useEffect(() => {
    const el = webviewRef.current;
    if (!el || src === null || accessEnded) return;
    const onIpc = (e: Event) => {
      const msg = paneMessageFromIpc(e as unknown as PaneIpcEvent);
      if (msg) setPane((v) => reducePane(v, msg));
    };
    el.addEventListener('ipc-message', onIpc);
    return () => el.removeEventListener('ipc-message', onIpc);
  }, [src, accessEnded, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const label = pane.name ?? yatfaSessionPaneName(name);
  const live = state.kind === 'ready' && !accessEnded;
  const dot = accessEnded
    ? { tone: 'gray' as StatusTone, variant: 'square' as StatusVariant, label: 'Access ended' }
    : PANE_DOT[pane.state];
  const btn = 'px-1 py-0.5 text-[10px] rounded text-muted-foreground hover:text-foreground hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

  return (
    <div
      onClick={onFocus}
      data-testid="yatfa-session-tile"
      className={`flex flex-col h-full w-full min-h-0 rounded-lg overflow-hidden border bg-background transition-all duration-200 ease-in-out ${focused ? 'border-primary shadow-lg shadow-primary/20' : 'border-border'}`}
    >
      <div
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(PANE_DRAG_MIME, id);
          e.dataTransfer.effectAllowed = 'move';
        }}
        title="drag to another workspace · double-click to maximize"
        onDoubleClick={(e) => { e.stopPropagation(); onToggleMax(); }}
        className="flex items-center gap-1 px-2 py-1 compact:py-0.5 bg-muted text-xs shrink-0 select-none cursor-grab active:cursor-grabbing"
      >
        {live ? (
          <StatusDot tone={dot.tone} variant={dot.variant} label={dot.label} />
        ) : (
          <StatusDot
            tone={state.kind === 'preparing' ? 'yellow' : 'gray'}
            variant={state.kind === 'preparing' ? 'pulse' : accessEnded ? 'square' : 'ring'}
            label={accessEnded ? 'Access ended' : state.kind === 'preparing' ? 'Opening session' : 'Session unavailable'}
          />
        )}
        <span className="truncate flex-1 font-medium">{label}</span>
        {live && pane.waiting && (
          <span className="shrink-0 rounded bg-yellow-500/20 px-1 text-[10px] text-yellow-600 dark:text-yellow-400" data-testid="yatfa-session-waiting">
            waiting for you
          </span>
        )}
        <span className="text-[10px] text-muted-foreground shrink-0">session</span>
        <button type="button" title={maximized ? 'restore' : 'maximize'} className={btn}
          onClick={(e) => { e.stopPropagation(); onToggleMax(); }}>{maximized ? '⤡' : '⤢'}</button>
        <button type="button" title="close" className={btn} data-testid="yatfa-session-close"
          onClick={(e) => { e.stopPropagation(); onClose(); }}>×</button>
      </div>
      {state.kind === 'ready' && accessEnded ? (
        <div className="flex flex-1 min-h-0 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground" data-testid="yatfa-session-access-ended">
          <p>Access to this session has ended.</p>
          {pane.accessEnded?.reason && <p>{pane.accessEnded.reason}</p>}
          <button type="button" className="rounded border border-border px-2 py-0.5 hover:bg-accent/50" onClick={(e) => { e.stopPropagation(); retry(); }}>
            Try again
          </button>
        </div>
      ) : state.kind === 'ready' ? (
        <webview src={state.src} ref={webviewRef} className="flex-1 min-h-0 w-full" data-testid="yatfa-session-webview" />
      ) : (
        <div className="flex flex-1 min-h-0 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground" data-testid="yatfa-session-notice">
          {state.kind === 'preparing' ? (
            <p>Opening {label}’s session…</p>
          ) : (
            <>
              <p>{yatfaSessionPaneNotice(state.reason)}</p>
              {state.reason !== 'no_desktop' && (
                <button type="button" className="rounded border border-border px-2 py-0.5 hover:bg-accent/50" onClick={(e) => { e.stopPropagation(); retry(); }}>
                  Try again
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
