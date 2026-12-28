// A yatfa agent's Session pane as a pane-grid tile (WARDEN-2286; contract
// WARDEN-2237 section 7). The page is the yatfa origin's own
// `/warden/agents/<id>/session`, shown in an Electron <webview>.
//
// This component NEVER builds the URL and NEVER sees a token: it asks Electron
// main to prepare the pane (`prepareYatfaPane`), which teaches main the yatfa
// origin BEFORE the attach (main vets the attach synchronously) and hands back
// the exact `src` and the pane's `partition`, both used verbatim (the partition
// must be an attribute of the web view when it is created: a guest joins that
// session, and the bearer hook lives on it — main refuses any other). The bearer is attached by main to requests for
// that origin only. Closing the tile only removes the pane — no chat, tmux
// session or kill is involved (App.closePane, never /api/kill).
//
// The pane talks back (WARDEN-2290, contract section 8.1): a Warden-owned guest
// script forwards its ready/agent/state/waiting/access_ended messages as the
// web view's `ipc-message` events; each is re-validated by parsePaneMessage and
// folded by reducePane into the header (name, state dot, "waiting for you"). When
// access ends the web view is unmounted and Warden shows its own notice instead
// of a blank or sign-in page.
//
// And Warden talks to the pane (WARDEN-2295, contract section 8.2): once the pane
// has sent `ready` the tile sends it `font_size`, `theme` and `focus` through the
// web view (`send`), then only what changed. Nothing is sent before `ready` or
// after access ended. The send is NOT gated on the capabilities list the pane
// reports in `ready`: the pane ignores messages it does not know, so sending all
// three is always safe and a pane that omits a capability costs nothing.

import { useCallback, useEffect, useRef, useState } from 'react';
import { StatusDot, type StatusTone, type StatusVariant } from '@/components/StatusDot';
import { prepareYatfaPane } from '@/lib/electron';
import { getThemeById } from '@/lib/themes';
import { useResolvedThemeId, useTerminalFontSize } from '@/lib/uiStore';
import {
  YATFA_WARDEN_CHANNEL, diffOutbound, fullOutbound,
  type OutboundMessage, type OutboundState,
} from '@/lib/yatfaPaneOutbound';
import { PANE_DRAG_MIME } from '@/lib/dnd';
import {
  initialPaneView, paneMessageFromIpc, reducePane,
  type PaneAgentState, type PaneIpcEvent, type PaneView,
} from '@/lib/yatfaPaneMessages';
import { yatfaSessionPaneNotice, yatfaSessionPaneName, type YatfaSessionPaneFailure } from '@/lib/yatfaSessionPane';

type TileState =
  | { kind: 'preparing' }
  | { kind: 'ready'; src: string; partition: string }
  | { kind: 'unavailable'; reason: YatfaSessionPaneFailure };

// The state dot for what the pane reports about its agent.
const PANE_DOT: Record<PaneAgentState, { tone: StatusTone; variant: StatusVariant; label: string }> = {
  live: { tone: 'green', variant: 'solid', label: 'Session live' },
  connecting: { tone: 'yellow', variant: 'pulse', label: 'Session connecting' },
  disconnected: { tone: 'gray', variant: 'ring', label: 'Session disconnected' },
  ended: { tone: 'gray', variant: 'square', label: 'Agent ended' },
};

// `send` on the web view throws before its page is loaded or once it is gone; the
// pane just misses that update.
function sendToPane(el: HTMLElement, msgs: OutboundMessage[]) {
  for (const m of msgs) {
    try { (el as unknown as { send: (channel: string, msg: unknown) => void }).send(YATFA_WARDEN_CHANNEL, m); } catch { /* not attached */ }
  }
}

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
  /** WARDEN-2321: set once the agents feed ended (Settings disconnect, lost access); null while it is open. */
  endedByFeed?: { reason: string } | null;
}

export function YatfaSessionTile({ id, agentId, name, focused, maximized, onFocus, onClose, onToggleMax, endedByFeed = null }: Props) {
  const [state, setState] = useState<TileState>({ kind: 'preparing' });
  const [attempt, setAttempt] = useState(0);
  const [pane, setPane] = useState<PaneView>(initialPaneView);
  const webviewRef = useRef<HTMLElement | null>(null);
  const fontSize = useTerminalFontSize();
  const mode = getThemeById(useResolvedThemeId())?.mode ?? 'dark';
  // What the pane should follow right now, and what it was last told (null until
  // its `ready`, and again once access ended).
  const currentRef = useRef<OutboundState>({ fontSize, mode, focused });
  currentRef.current = { fontSize, mode, focused };
  const sentRef = useRef<OutboundState | null>(null);
  const src = state.kind === 'ready' ? state.src : null;
  const accessEnded = pane.accessEnded !== null || endedByFeed !== null;

  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'preparing' });
    setPane(initialPaneView());
    sentRef.current = null;
    void prepareYatfaPane(agentId).then((r) => {
      if (cancelled) return;
      setState(r.ok ? { kind: 'ready', src: r.src, partition: r.partition } : { kind: 'unavailable', reason: r.reason });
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
      // Every `ready` (a reload of the page sends a new one) gets the full set.
      if (msg?.type === 'ready') {
        sentRef.current = currentRef.current;
        sendToPane(el, fullOutbound(currentRef.current));
      }
    };
    el.addEventListener('ipc-message', onIpc);
    return () => el.removeEventListener('ipc-message', onIpc);
  }, [src, accessEnded, attempt]);

  // After `ready`, only what changed (text size, theme, tile focus).
  useEffect(() => {
    if (accessEnded) { sentRef.current = null; return; }
    const prev = sentRef.current;
    const el = webviewRef.current;
    if (prev === null || !el) return;
    const next = { fontSize, mode, focused };
    sentRef.current = next;
    sendToPane(el, diffOutbound(prev, next));
  }, [fontSize, mode, focused, accessEnded]);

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
          {pane.accessEnded?.reason ?? endedByFeed?.reason ? <p>{pane.accessEnded?.reason ?? endedByFeed?.reason}</p> : null}
          {pane.accessEnded !== null ? (
            <button type="button" className="rounded border border-border px-2 py-0.5 hover:bg-accent/50" onClick={(e) => { e.stopPropagation(); retry(); }}>
              Try again
            </button>
          ) : (
            // The feed never reopens after `ended`, so retrying cannot help.
            <p>Connect again in Settings, then close and reopen this pane.</p>
          )}
        </div>
      ) : state.kind === 'ready' ? (
        <webview partition={state.partition} src={state.src} ref={webviewRef} className="flex-1 min-h-0 w-full" data-testid="yatfa-session-webview" />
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
