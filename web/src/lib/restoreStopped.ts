// Pure summary of the POST /api/respawn-stopped response (WARDEN-2250, roadmap
// WARDEN-2231): what came back, what was already running, what could not be
// reached — in plain words for the "Restore all" toast.
//
// Server contract (src/sessionRoutes.js): `{ ok, restored: ["<host>:<session>"],
// skipped: [{ id, reason: 'running' | 'unreachable' }], failed: [{ id, error }] }`.
// Anything malformed or absent is treated as empty — never thrown.
//
// Import-light on purpose (no runtime imports) so web/restoreStopped.test.mjs can
// transpile-and-import it directly.

export type RestoreToastVariant = 'success' | 'warning' | 'error';

export interface RestoreStoppedSummary {
  /** Chat ids ("<host>:<session>") that were recreated. */
  restored: string[];
  /** Skipped because the session was found still running. */
  alreadyRunning: number;
  /** Skipped because the host could not be reached (nothing was touched). */
  unreachable: number;
  failed: { id: string; error: string }[];
  toast: { variant: RestoreToastVariant; message: string };
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function summarizeRestoreStopped(response: unknown): RestoreStoppedSummary {
  const r = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
  const restored = asArray(r.restored).filter((x): x is string => typeof x === 'string');
  let alreadyRunning = 0;
  let unreachable = 0;
  for (const s of asArray(r.skipped)) {
    const reason = s && typeof s === 'object' ? (s as { reason?: unknown }).reason : undefined;
    if (reason === 'running') alreadyRunning += 1;
    else if (reason === 'unreachable') unreachable += 1;
  }
  const failed = asArray(r.failed).flatMap((f) => {
    if (!f || typeof f !== 'object') return [];
    const { id, error } = f as { id?: unknown; error?: unknown };
    return [{ id: typeof id === 'string' ? id : '', error: typeof error === 'string' ? error : 'unknown error' }];
  });

  const parts: string[] = [];
  if (alreadyRunning > 0) parts.push(`${alreadyRunning} ${plural(alreadyRunning, 'was', 'were')} already running`);
  if (unreachable > 0) parts.push(`${unreachable} could not be reached (not touched)`);
  if (failed.length > 0) parts.push(`${failed.length} failed to restart`);
  const tail = parts.length ? ` — ${parts.join(', ')}` : '';

  let message: string;
  let variant: RestoreToastVariant;
  if (restored.length === 0 && parts.length === 0) {
    message = 'Nothing to restore';
    variant = 'success';
  } else {
    const head = restored.length === 0
      ? 'Restored no chats'
      : `Restored ${restored.length} ${plural(restored.length, 'chat', 'chats')}`;
    message = `${head}${tail}`;
    if (failed.length > 0) variant = restored.length === 0 ? 'error' : 'warning';
    else variant = unreachable > 0 ? 'warning' : 'success';
  }
  return { restored, alreadyRunning, unreachable, failed, toast: { variant, message } };
}

// ---- "Restore all" confirmation preview (WARDEN-2268, roadmap WARDEN-2231) ----
//
// The host view's "Restore all" starts every confirmed-dead saved tmux chat of the
// host in one POST, so it asks first. This is the pure preview behind that dialog:
// how many chats will start, how many of them run a command of their own (a plain
// login shell has none), and how many have been stopped for more than two weeks.
// Pass the host's FULL chat list (not a search-filtered one): the server restores
// every confirmed-dead chat of the host, so a filtered list would undercount.

/** A stopped chat counts as "long stopped" once its last activity is older than this. */
export const RESTORE_STALE_MS = 14 * 24 * 60 * 60 * 1000;

/** The Chat fields the preview reads (structural, so no runtime import of types). */
export interface RestorePreviewChat {
  host: string;
  kind?: string;
  cmd?: string;
  restoreCmd?: string;
  active?: boolean | null;
  lastActivity?: number;
}

/**
 * True when restoring this chat would ASK before running a recorded command
 * (WARDEN-2280). Mirrors `respawnChat` in src/sessionRoutes.js: it prompts only
 * for a tmux chat whose own `cmd` is empty and whose `restoreCmd` is non-blank;
 * a chat with a non-empty `cmd` ignores `restoreCmd`. Says nothing about whether
 * the chat is stopped — callers gate on that themselves.
 */
export function asksBeforeRestore(chat: { kind?: string; cmd?: string; restoreCmd?: string }): boolean {
  return chat.kind === 'tmux'
    && chat.cmd === ''
    && typeof chat.restoreCmd === 'string'
    && chat.restoreCmd.trim() !== '';
}

export interface RestoreAllPreview {
  /** Chats a restore-all will start: this host's stopped, respawnable tmux rows. */
  total: number;
  /** Of those, how many have a non-empty `cmd` of their own to run. */
  withCommand: number;
  /** Of those, how many are a plain shell (empty `cmd`). */
  plain: number;
  /** Of those, how many are a plain shell with a recorded restore command (restoring asks first). */
  asking: number;
  /** Of those, how many were last active more than 14 days ago, or have no known activity. */
  stale: number;
  /** Plain-words dialog body. */
  message: string;
}

export function describeRestoreAll(
  chats: readonly RestorePreviewChat[],
  host: string,
  now: number,
): RestoreAllPreview {
  let total = 0;
  let withCommand = 0;
  let stale = 0;
  let asking = 0;
  for (const c of chats) {
    if (c.host !== host || c.kind !== 'tmux' || c.cmd == null || c.active !== false) continue;
    total += 1;
    if (c.cmd !== '') withCommand += 1;
    if (asksBeforeRestore(c)) asking += 1;
    const last = c.lastActivity;
    if (typeof last !== 'number' || !Number.isFinite(last) || now - last > RESTORE_STALE_MS) stale += 1;
  }
  const plain = total - withCommand;

  const sentences = [`Start ${total} stopped ${plural(total, 'chat', 'chats')} on ${host}?`];
  if (withCommand > 0) {
    sentences.push(`${withCommand} will run ${plural(withCommand, 'its', 'their')} own command.`);
  }
  if (stale > 0) {
    sentences.push(`${stale} ${plural(stale, 'has', 'have')} been stopped for more than two weeks.`);
  }
  sentences.push(
    asking > 0
      ? `Each comes back in its recorded folder; ${asking} will ask before running a saved command; answering no leaves a plain shell.`
      : `Each comes back in its recorded folder; chats with a saved restore command still ask before running it.`,
  );
  return { total, withCommand, plain, asking, stale, message: sentences.join(' ') };
}
