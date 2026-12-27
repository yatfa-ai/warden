// WARDEN-2290 — what a yatfa Session pane says back to Warden (contract
// WARDEN-2237 section 8.1, pane -> Warden). Pure, import-free.
//
// The guest preload (electron/yatfa-pane-preload.cjs) already validates and
// rebuilds every message before forwarding it, but the renderer must not trust
// the guest: `parsePaneMessage` re-validates what the host actually receives, and
// `reducePane` folds the accepted messages into what the tile shows.

/** The channel the guest preload forwards on (`ipcRenderer.sendToHost`). */
export const YATFA_PANE_CHANNEL = 'yatfa-pane';

export type PaneAgentState = 'connecting' | 'live' | 'disconnected' | 'ended';

export type PaneMessage =
  | { type: 'ready'; agent: { id: string; name: string } | null; capabilities: string[] }
  | { type: 'agent'; id: string; name: string }
  | { type: 'state'; state: PaneAgentState; running: boolean }
  | { type: 'waiting'; waiting: boolean }
  | { type: 'access_ended'; reason: string | null };

const STATES: readonly string[] = ['connecting', 'live', 'disconnected', 'ended'];
const CAPABILITIES: readonly string[] = ['font_size', 'theme', 'focus'];
const MAX_ID = 64;
const MAX_NAME = 200;
const MAX_REASON = 200;

// The string when in-cap, `undefined` when not a string, `null` when oversize.
function str(v: unknown, max: number): string | null | undefined {
  if (typeof v !== 'string') return undefined;
  return v.length <= max ? v : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * The accepted message for what the web view's `ipc-message` delivered (its
 * `args[0]`), or null. Unknown versions, types and fields are ignored; an
 * oversize string drops the whole message.
 */
export function parsePaneMessage(raw: unknown): PaneMessage | null {
  if (!isRecord(raw) || raw.source !== 'yatfa-pane' || raw.version !== 1) return null;
  switch (raw.type) {
    case 'ready': {
      let agent: { id: string; name: string } | null = null;
      if (isRecord(raw.agent)) {
        const id = str(raw.agent.id, MAX_ID);
        const name = str(raw.agent.name, MAX_NAME);
        if (id === null || name === null) return null;
        if (id !== undefined && name !== undefined) agent = { id, name };
      }
      const capabilities = Array.isArray(raw.capabilities)
        ? raw.capabilities.filter((c): c is string => typeof c === 'string' && CAPABILITIES.includes(c)).filter((c, i, all) => all.indexOf(c) === i)
        : [];
      return { type: 'ready', agent, capabilities };
    }
    case 'agent': {
      const id = str(raw.id, MAX_ID);
      const name = str(raw.name, MAX_NAME);
      return typeof id === 'string' && typeof name === 'string' ? { type: 'agent', id, name } : null;
    }
    case 'state':
      return typeof raw.state === 'string' && STATES.includes(raw.state)
        ? { type: 'state', state: raw.state as PaneAgentState, running: raw.running === true }
        : null;
    case 'waiting':
      return { type: 'waiting', waiting: raw.waiting === true };
    case 'access_ended': {
      const reason = str(raw.reason, MAX_REASON);
      if (reason === null) return null;
      return { type: 'access_ended', reason: reason === undefined || reason === '' ? null : reason };
    }
    default:
      return null;
  }
}

/** What the tile shows for one open pane. */
export interface PaneView {
  /** The name the pane reported, or null until it does. */
  name: string | null;
  state: PaneAgentState;
  running: boolean;
  waiting: boolean;
  /** Non-null once access ended; terminal until a new prepare. */
  accessEnded: { reason: string | null } | null;
}

export function initialPaneView(): PaneView {
  return { name: null, state: 'connecting', running: false, waiting: false, accessEnded: null };
}

/** Fold one accepted message into the view. After `access_ended` nothing changes it. */
export function reducePane(view: PaneView, msg: PaneMessage): PaneView {
  if (view.accessEnded) return view;
  switch (msg.type) {
    case 'ready':
      return msg.agent && msg.agent.name !== '' ? { ...view, name: msg.agent.name } : view;
    case 'agent':
      return msg.name !== '' ? { ...view, name: msg.name } : view;
    case 'state':
      return { ...view, state: msg.state, running: msg.running };
    case 'waiting':
      return { ...view, waiting: msg.waiting };
    case 'access_ended':
      return { ...view, accessEnded: { reason: msg.reason } };
  }
}

/** The shape of the Electron web view's `ipc-message` event this module reads. */
export interface PaneIpcEvent {
  channel?: unknown;
  args?: unknown;
}

/** The message in an `ipc-message` event of the web view, or null (other channel, bad args, rejected message). */
export function paneMessageFromIpc(e: PaneIpcEvent | null | undefined): PaneMessage | null {
  if (!e || e.channel !== YATFA_PANE_CHANNEL || !Array.isArray(e.args)) return null;
  return parsePaneMessage(e.args[0]);
}
