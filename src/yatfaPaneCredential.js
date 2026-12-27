// Server-child half of the yatfa Session-pane credential handoff (WARDEN-2282).
// Electron main hosts the pane and must attach the `wdn_` bearer to its requests
// (contract WARDEN-2237 section 7.2), but the credential lives only here, in the
// server child's store (`manager.credential()` — in-process only, never on an
// HTTP route). Main asks over the fork IPC channel; this answers.
//
//   main  -> child : { type:'yatfa-pane-credential-request', id }
//   child -> main  : { type:'yatfa-pane-credential-reply', id, ok:true, origin, token }
//                  | { type:'yatfa-pane-credential-reply', id, ok:false, reason }
//   reason: 'feature_off' (the yatfaAgents switch is off) | 'not_connected'.
//
// The type names mirror electron/yatfa-cipher.cjs (PANE_REQUEST_TYPE /
// PANE_REPLY_TYPE); a test pins that they agree. NEVER-LEAK: this module logs
// nothing and a reply is never echoed anywhere but the IPC channel.

import { isFeatureOn } from './experimental.js';

export const PANE_REQUEST_TYPE = 'yatfa-pane-credential-request';
export const PANE_REPLY_TYPE = 'yatfa-pane-credential-reply';

function replyId(msg) {
  const id = msg && typeof msg === 'object' ? msg.id : undefined;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

// Build the reply for one request. Never throws, never rejects.
export async function answerPaneCredentialRequest({ cfg, manager }, msg) {
  const id = replyId(msg);
  if (!isFeatureOn(cfg, 'yatfaAgents')) {
    return { type: PANE_REPLY_TYPE, id, ok: false, reason: 'feature_off' };
  }
  let cred = null;
  try {
    cred = await manager.credential();
  } catch {
    cred = null;
  }
  if (!cred || typeof cred.origin !== 'string' || typeof cred.token !== 'string' || !cred.token) {
    return { type: PANE_REPLY_TYPE, id, ok: false, reason: 'not_connected' };
  }
  return { type: PANE_REPLY_TYPE, id, ok: true, origin: cred.origin, token: cred.token };
}

// Wire the responder to the fork channel. Returns an unsubscribe function, or
// null when there is no channel (a standalone server registers no listener).
export function attachPaneCredentialResponder({ cfg, manager, send, onMessage }) {
  if (typeof send !== 'function' || typeof onMessage !== 'function') return null;
  const handler = (msg) => {
    if (!msg || typeof msg !== 'object' || msg.type !== PANE_REQUEST_TYPE) return;
    answerPaneCredentialRequest({ cfg, manager }, msg).then((reply) => {
      try { send(reply); } catch { /* channel closed — main times out */ }
    });
  };
  const off = onMessage(handler);
  return typeof off === 'function' ? off : () => {};
}
