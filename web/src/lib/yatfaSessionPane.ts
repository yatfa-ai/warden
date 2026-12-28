// WARDEN-2286 — the pane id of a yatfa agent's Session pane. Pure, import-free.
//
// A Session pane lives in a workspace's `openPanes` beside Docker/tmux chat ids,
// so its id must never collide with a chat key: `yatfa-session:<agent UUID>`.
// The agent id is the yatfa agent's canonical lowercase-or-uppercase UUID — the
// same shape electron/yatfa-pane.cjs insists on before it will build a pane URL —
// and anything else is NOT a session pane id.

export const YATFA_SESSION_PANE_PREFIX = 'yatfa-session:';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The pane id for an agent, or null when `agentId` is not a canonical UUID. */
export function yatfaSessionPaneId(agentId: string): string | null {
  return typeof agentId === 'string' && UUID_RE.test(agentId) ? `${YATFA_SESSION_PANE_PREFIX}${agentId}` : null;
}

/** The agent UUID behind a session pane id, or null for any other id (look-alikes included). */
export function parseYatfaSessionPaneId(id: unknown): string | null {
  if (typeof id !== 'string' || !id.startsWith(YATFA_SESSION_PANE_PREFIX)) return null;
  const agentId = id.slice(YATFA_SESSION_PANE_PREFIX.length);
  return UUID_RE.test(agentId) ? agentId : null;
}

/** Why a session pane cannot show its page — every reason `prepareYatfaPane` can give. */
export type YatfaSessionPaneFailure = 'no_desktop' | 'feature_off' | 'not_connected' | 'failed';

/** Plain words for each failure; the tile never renders blank and never shows a raw reason code. */
export function yatfaSessionPaneNotice(reason: YatfaSessionPaneFailure): string {
  switch (reason) {
    case 'no_desktop':
      return 'Session panes open in the Warden desktop app only.';
    case 'feature_off':
      return 'yatfa agents are switched off in Settings (Experimental).';
    case 'not_connected':
      return 'Warden is not connected to yatfa. Connect it in Settings, then try again.';
    default:
      return 'Could not open this agent’s session. Try again.';
  }
}

/** The tile header's name for an agent: its feed name, else a neutral label. */
export function yatfaSessionPaneName(agentName: string | null | undefined): string {
  return typeof agentName === 'string' && agentName !== '' ? agentName : 'yatfa agent';
}

/**
 * WARDEN-2321 — a Session pane's own account of why the agents feed ended, or
 * null while the feed is open. The feed's terminal `ended` frame never reopens
 * (until the pane is closed and opened again), so every ended state is folded
 * into the pane's access-ended notice, each in neutral plain words: a transient
 * `failed` therefore reads as "lost its link", never as a revoked account, and
 * closing then reopening the pane starts a fresh feed. The server's `message`
 * is NEVER used (it may name the account — same rule as ACCESS_ENDED_LINE).
 */
export function yatfaPaneEndedByFeed(ended: { readonly state: string } | null): { reason: string } | null {
  if (ended === null || typeof ended !== 'object') return null;
  switch (ended.state) {
    case 'disconnected':
      return { reason: 'Warden was disconnected from yatfa.' };
    case 'access_ended':
      return { reason: 'Your yatfa access ended.' };
    case 'unreadable':
      return { reason: 'Warden could not read its yatfa connection.' };
    default:
      return { reason: 'Warden lost its link to yatfa.' };
  }
}
