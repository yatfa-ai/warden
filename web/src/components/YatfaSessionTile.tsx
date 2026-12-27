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

import { useCallback, useEffect, useState } from 'react';
import { StatusDot } from '@/components/StatusDot';
import { prepareYatfaPane } from '@/lib/electron';
import { PANE_DRAG_MIME } from '@/lib/dnd';
import { yatfaSessionPaneNotice, yatfaSessionPaneName, type YatfaSessionPaneFailure } from '@/lib/yatfaSessionPane';

type TileState =
  | { kind: 'preparing' }
  | { kind: 'ready'; src: string }
  | { kind: 'unavailable'; reason: YatfaSessionPaneFailure };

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

  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'preparing' });
    void prepareYatfaPane(agentId).then((r) => {
      if (cancelled) return;
      setState(r.ok ? { kind: 'ready', src: r.src } : { kind: 'unavailable', reason: r.reason });
    });
    return () => { cancelled = true; };
  }, [agentId, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const label = yatfaSessionPaneName(name);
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
        <StatusDot
          tone={state.kind === 'ready' ? 'green' : state.kind === 'preparing' ? 'yellow' : 'gray'}
          variant={state.kind === 'ready' ? 'solid' : state.kind === 'preparing' ? 'pulse' : 'ring'}
          label={state.kind === 'ready' ? 'Session open' : state.kind === 'preparing' ? 'Opening session' : 'Session unavailable'}
        />
        <span className="truncate flex-1 font-medium">{label}</span>
        <span className="text-[10px] text-muted-foreground shrink-0">session</span>
        <button type="button" title={maximized ? 'restore' : 'maximize'} className={btn}
          onClick={(e) => { e.stopPropagation(); onToggleMax(); }}>{maximized ? '⤡' : '⤢'}</button>
        <button type="button" title="close" className={btn} data-testid="yatfa-session-close"
          onClick={(e) => { e.stopPropagation(); onClose(); }}>×</button>
      </div>
      {state.kind === 'ready' ? (
        <webview src={state.src} className="flex-1 min-h-0 w-full" data-testid="yatfa-session-webview" />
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
