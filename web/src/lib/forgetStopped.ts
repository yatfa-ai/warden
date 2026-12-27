// Pure helpers behind the host view's "Clear stopped (N)" button (WARDEN-2288,
// roadmap WARDEN-2231): the toast summary of POST /api/forget-stopped and the
// confirm-dialog preview.
//
// Server contract (src/sessionRoutes.js): `{ ok, cleared: ["<host>:<session>"],
// skipped: [{ id, reason: 'running' | 'unreachable' }] }`. Anything malformed or
// absent is treated as empty — never thrown.
//
// Import-light on purpose (no runtime imports) so web/forgetStopped.test.mjs can
// transpile-and-import it directly.

export type ForgetToastVariant = 'success' | 'warning' | 'error';

export interface ForgetStoppedSummary {
  /** Chat ids ("<host>:<session>") that were removed from Warden's list. */
  cleared: string[];
  /** Kept because the session was found still running. */
  alreadyRunning: number;
  /** Kept because the host could not be reached (nothing was touched). */
  unreachable: number;
  toast: { variant: ForgetToastVariant; message: string };
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function summarizeForgetStopped(response: unknown): ForgetStoppedSummary {
  const r = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
  const cleared = asArray(r.cleared).filter((x): x is string => typeof x === 'string');
  let alreadyRunning = 0;
  let unreachable = 0;
  for (const s of asArray(r.skipped)) {
    const reason = s && typeof s === 'object' ? (s as { reason?: unknown }).reason : undefined;
    if (reason === 'running') alreadyRunning += 1;
    else if (reason === 'unreachable') unreachable += 1;
  }

  const parts: string[] = [];
  if (alreadyRunning > 0) parts.push(`${alreadyRunning} ${plural(alreadyRunning, 'was', 'were')} already running (kept)`);
  if (unreachable > 0) parts.push(`${unreachable} could not be reached (not touched)`);
  const tail = parts.length ? ` — ${parts.join(', ')}` : '';

  let message: string;
  let variant: ForgetToastVariant;
  if (cleared.length === 0 && parts.length === 0) {
    message = 'Nothing to clear';
    variant = 'success';
  } else if (cleared.length === 0) {
    message = `Nothing was cleared${tail}`;
    variant = unreachable > 0 ? 'error' : 'warning';
  } else {
    message = `Cleared ${cleared.length} stopped ${plural(cleared.length, 'chat', 'chats')}${tail}`;
    variant = unreachable > 0 ? 'warning' : 'success';
  }
  return { cleared, alreadyRunning, unreachable, toast: { variant, message } };
}

/** The Chat fields the preview reads (structural, so no runtime import of types). */
export interface ForgetPreviewChat {
  host: string;
  kind?: string;
  cmd?: string;
  restoreCmd?: string;
  active?: boolean | null;
}

export interface ForgetStoppedPreview {
  /** Stopped saved tmux chats of this host (an upper bound: the server re-probes). */
  total: number;
  /** Of those, how many have a recorded command/restore command that is forgotten too. */
  withCommand: number;
  /** Plain-words dialog body. */
  message: string;
}

/** True when `c` is a stopped saved tmux chat of `host` — the rows a clear can remove. */
export function isClearableStopped(c: ForgetPreviewChat, host: string): boolean {
  return c.host === host && c.kind === 'tmux' && c.active === false;
}

/**
 * Pass the host's FULL chat list (not a search-filtered one): the server clears
 * every confirmed-dead chat of the host, so a filtered list would undercount.
 */
export function describeForgetStopped(chats: readonly ForgetPreviewChat[], host: string): ForgetStoppedPreview {
  let total = 0;
  let withCommand = 0;
  for (const c of chats) {
    if (!isClearableStopped(c, host)) continue;
    total += 1;
    if ((typeof c.cmd === 'string' && c.cmd.trim() !== '') || (typeof c.restoreCmd === 'string' && c.restoreCmd.trim() !== '')) {
      withCommand += 1;
    }
  }
  const sentences = [
    `Remove up to ${total} stopped ${plural(total, 'chat', 'chats')} on ${host} from Warden's list? Warden checks each one again first and clears only those still stopped.`,
    `Running chats, your files and Claude's conversation history are never touched.`,
  ];
  if (withCommand > 0) {
    sentences.push(
      `${withCommand} ${plural(withCommand, 'has', 'have')} a remembered folder and command that ${plural(withCommand, 'is', 'are')} forgotten too, so ${plural(withCommand, 'it', 'they')} can no longer be restored.`,
    );
  }
  return { total, withCommand, message: sentences.join(' ') };
}
