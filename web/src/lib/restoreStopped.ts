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
