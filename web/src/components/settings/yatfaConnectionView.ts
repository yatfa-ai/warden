// The pure half of the yatfa connection panel (WARDEN-2260): turns what
// GET /api/yatfa/status returns into the view model the panel draws. No React, no
// imports — `node --test` loads it by file path.
//
// CREDENTIAL RULES: the view is built field by field from the status payload, so
// nothing that is not named here can reach the screen — not a token, not a
// device secret, not an unknown extra key. The one-time `userCode` and the
// approval link exist in the view ONLY while the state is awaiting_approval.

export type YatfaState =
  | 'disconnected'
  | 'awaiting_approval'
  | 'connected'
  | 'access_ended'
  | 'failed'
  | 'unreadable';

export type YatfaStorage = 'keychain' | 'file' | 'none';

export interface YatfaOutcome {
  kind: string;
  message: string;
}

/** The slice of the /api/yatfa/status payload this view reads. */
export interface YatfaStatus {
  state?: string;
  origin?: string | null;
  name?: string | null;
  storage?: string;
  lastOutcome?: { kind?: unknown; message?: unknown } | null;
  userCode?: string;
  approvalUrl?: string;
  expiresAt?: number;
}

export interface YatfaButtons {
  connect: boolean;
  cancel: boolean;
  openBrowser: boolean;
  check: boolean;
  disconnect: boolean;
}

export interface YatfaView {
  state: YatfaState;
  headline: string;
  /** A sentence under the headline (the origin line while waiting); null when there is none. */
  detail: string | null;
  /** The server's plain-words account of the last attempt, VERBATIM; null when there is none. */
  outcome: YatfaOutcome | null;
  /** The credential-storage sentence; null unless a credential exists. */
  storageLine: string | null;
  /** The one-time approval code; non-null ONLY while awaiting approval. */
  userCode: string | null;
  /** Whole seconds until the request expires, clamped at 0; null unless awaiting approval. */
  secondsLeft: number | null;
  buttons: YatfaButtons;
  /** True only while awaiting approval — the one state the panel polls in. */
  shouldPoll: boolean;
}

export const STORAGE_LINES: Readonly<Record<'keychain' | 'file', string>> = {
  keychain: "Kept in this computer's keychain.",
  file: 'No keychain is available here, so it is kept in a file only you can read.',
};

const STATES: readonly YatfaState[] = ['disconnected', 'awaiting_approval', 'connected', 'access_ended', 'failed', 'unreadable'];

const FALLBACK_OUTCOME = 'Something went wrong with the yatfa connection.';

function asState(raw: unknown): YatfaState {
  return STATES.includes(raw as YatfaState) ? (raw as YatfaState) : 'disconnected';
}

function str(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

/** The storage sentence for a credential kept somewhere; null for 'none' or anything else. */
export function storageLine(storage: unknown): string | null {
  return storage === 'keychain' || storage === 'file' ? STORAGE_LINES[storage] : null;
}

/**
 * May the approval link be opened? Only when it points at the very origin the
 * connection is being made to. A link anywhere else is never opened (the code is
 * still shown); an unparseable link is refused.
 */
export function canOpenApproval(status: Pick<YatfaStatus, 'origin' | 'approvalUrl'> | null | undefined): boolean {
  const origin = str(status?.origin);
  const link = str(status?.approvalUrl);
  if (!origin || !link) return false;
  try {
    const u = new URL(link);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return u.origin === origin;
  } catch {
    return false;
  }
}

/** Whole seconds left until `expiresAt` (epoch ms), clamped at 0. */
export function secondsLeft(expiresAt: unknown, nowMs: number): number {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return 0;
  return Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
}

function outcomeOf(raw: YatfaStatus['lastOutcome']): YatfaOutcome | null {
  if (!raw || typeof raw !== 'object') return null;
  // Only `kind` and `message` are read; `reason` and anything else is dropped.
  return { kind: str(raw.kind) ?? 'unknown', message: str(raw.message) ?? FALLBACK_OUTCOME };
}

export function buildYatfaView(status: YatfaStatus | null | undefined, nowMs: number): YatfaView {
  const s = status ?? {};
  const state = asState(s.state);
  const origin = str(s.origin);
  const name = str(s.name);
  const awaiting = state === 'awaiting_approval';
  const hasCredential = s.storage === 'keychain' || s.storage === 'file';

  let headline: string;
  let detail: string | null = null;
  switch (state) {
    case 'awaiting_approval':
      headline = 'Waiting for you to approve in your browser';
      detail = origin ? `Approve this computer on ${origin}. Check the code below matches the page.` : null;
      break;
    case 'connected':
      headline = origin ? (name ? `Connected to ${origin} as ${name}` : `Connected to ${origin}`) : 'Connected to yatfa';
      break;
    case 'access_ended':
      headline = origin ? `Access to ${origin} has ended` : 'Access to yatfa has ended';
      break;
    case 'failed':
      headline = 'Could not connect to yatfa';
      break;
    case 'unreadable':
      headline = 'The saved yatfa connection could not be read';
      break;
    default:
      headline = 'Not connected to yatfa';
  }

  const buttons: YatfaButtons = {
    connect: state === 'disconnected' || state === 'failed' || state === 'unreadable',
    cancel: awaiting,
    openBrowser: awaiting && canOpenApproval(s),
    check: state === 'connected' || state === 'access_ended',
    disconnect: state === 'connected' || state === 'access_ended' || state === 'unreadable' || (state === 'failed' && hasCredential),
  };

  return {
    state,
    headline,
    detail,
    outcome: awaiting ? null : outcomeOf(s.lastOutcome),
    storageLine: awaiting ? null : storageLine(s.storage),
    userCode: awaiting ? str(s.userCode) : null,
    secondsLeft: awaiting ? secondsLeft(s.expiresAt, nowMs) : null,
    buttons,
    shouldPoll: awaiting,
  };
}

// ---- What to do with a reply to GET /api/yatfa/status ----------------------------
//
// The server reads the switch per request, so right after the person turns it ON
// the panel (mounted from the optimistic config cache) can ask before the PUT that
// saves the switch has landed and be told `feature_off`. That reply is "not yet",
// not "never": retry a few times before concluding the switch is really off.

/** How many times a feature_off reply is retried before the panel hides itself. */
export const FEATURE_OFF_RETRIES = 4;
/** Wait between those retries, in ms. */
export const FEATURE_OFF_RETRY_MS = 700;

export type StatusReplyAction = 'show' | 'retry' | 'off' | 'ignore';

/**
 * `show`: the reply is a status payload, draw it. `retry`: feature_off but retries
 * remain, ask again shortly. `off`: feature_off persists, clear the status and stop
 * polling. `ignore`: no reply or some other failure, leave things as they are.
 */
export function statusReplyAction(
  reply: { ok: boolean; status: number; error?: unknown } | null | undefined,
  retriesUsed: number,
): StatusReplyAction {
  if (!reply) return 'ignore';
  if (reply.status === 404 && reply.error === 'feature_off') {
    return retriesUsed < FEATURE_OFF_RETRIES ? 'retry' : 'off';
  }
  return reply.ok ? 'show' : 'ignore';
}
