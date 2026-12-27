'use strict';
// The GUEST preload of a yatfa Session pane (WARDEN-2290; contract WARDEN-2237
// section 8.1, pane -> Warden). Warden owns it: vetPaneAttach in yatfa-pane.cjs
// points every pane's web view at THIS file and at no other.
//
// WHAT IT DOES. The pane page (a normal page on the yatfa origin) reports with
// `window.postMessage({ source: 'yatfa-pane', version: 1, type, ... }, origin)`.
// This script runs in the web view's isolated world, listens for those messages
// on `window`, REBUILDS each accepted one from a whitelist and forwards it to the
// host (the <webview> element in Warden's renderer) with
// `ipcRenderer.sendToHost('yatfa-pane', msg)`.
//
// THE OTHER WAY (WARDEN-2295; contract section 8.2, Warden -> pane). The host
// sends `webview.send('yatfa-warden', msg)` (font_size, theme, focus). This
// script rebuilds each from a whitelist and posts it to the page's own window,
// `window.postMessage({ source: 'warden', version: 1, type, ... }, origin)`.
// That is the only thing it does with host messages; the page gets no handle.
//
// WHAT IT NEVER DOES. It exposes nothing to the page (no contextBridge, no
// globals), handles no credential (the bearer is attached by Electron main to
// network requests, never seen here), and forwards nothing it did not rebuild:
// unknown versions, types and fields are dropped.
//
// SANDBOX. The preload runs sandboxed, so it must be ONE self-contained file:
// a sandboxed `require` can load only `electron` and a few built-ins, never a
// sibling module. That is why the validation below is not shared with
// web/src/lib/yatfaPaneMessages.ts, which re-validates what the host receives
// (the renderer must not trust the guest).
//
// Keep CHANNEL / the type set / the caps in step with yatfaPaneMessages.ts, and
// HOST_CHANNEL / the outbound type set in step with yatfaPaneOutbound.ts.

const { ipcRenderer } = require('electron');

const CHANNEL = 'yatfa-pane';
const HOST_CHANNEL = 'yatfa-warden';
const HOST_SOURCE = 'warden';
const SOURCE = 'yatfa-pane';
const VERSION = 1;
const STATES = ['connecting', 'live', 'disconnected', 'ended'];
const CAPABILITIES = ['font_size', 'theme', 'focus'];
const MAX_ID = 64;
const MAX_NAME = 200;
const MAX_REASON = 200;

// A string within `max`: the string, `undefined` when `v` is not a string, and
// `null` when it is too long (the whole message is then dropped).
function str(v, max) {
  if (typeof v !== 'string') return undefined;
  return v.length <= max ? v : null;
}

// { id, name } when both are in-cap strings; null when either is oversize;
// undefined when `v` is not an agent object.
function agent(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const id = str(v.id, MAX_ID);
  const name = str(v.name, MAX_NAME);
  if (id === null || name === null) return null;
  if (id === undefined || name === undefined) return undefined;
  return { id, name };
}

// The rebuilt message, or null when `data` is not an accepted v1 message.
function rebuild(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.source !== SOURCE || data.version !== VERSION) return null;
  const out = { source: SOURCE, version: VERSION, type: data.type };
  switch (data.type) {
    case 'ready': {
      const a = agent(data.agent);
      if (a === null) return null;
      if (a) out.agent = a;
      out.capabilities = Array.isArray(data.capabilities)
        ? data.capabilities.filter((c) => CAPABILITIES.includes(c)).filter((c, i, all) => all.indexOf(c) === i)
        : [];
      return out;
    }
    case 'agent': {
      const id = str(data.id, MAX_ID);
      const name = str(data.name, MAX_NAME);
      if (typeof id !== 'string' || typeof name !== 'string') return null;
      out.id = id;
      out.name = name;
      return out;
    }
    case 'state':
      if (!STATES.includes(data.state)) return null;
      out.state = data.state;
      out.running = data.running === true;
      return out;
    case 'waiting':
      out.waiting = data.waiting === true;
      return out;
    case 'access_ended': {
      const reason = str(data.reason, MAX_REASON);
      if (reason === null) return null;
      if (reason !== undefined) out.reason = reason;
      return out;
    }
    default:
      return null;
  }
}

window.addEventListener('message', (event) => {
  // Only the page's own window, on its own origin: a frame inside the page, or a
  // message posted from another origin, is never forwarded.
  if (!event || event.source !== window || event.origin !== window.location.origin) return;
  const msg = rebuild(event.data);
  if (msg) ipcRenderer.sendToHost(CHANNEL, msg);
});

// The page-bound message rebuilt from what the host sent, or null. Only the three
// section 8.2 types; every other type and every extra field is dropped.
function rebuildOutbound(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const out = { source: HOST_SOURCE, version: VERSION, type: data.type };
  switch (data.type) {
    case 'font_size':
      if (typeof data.size !== 'number' || !Number.isFinite(data.size)) return null;
      out.size = data.size;
      return out;
    case 'theme':
      if (data.theme !== 'light' && data.theme !== 'dark') return null;
      out.theme = data.theme;
      return out;
    case 'focus':
      if (typeof data.focused !== 'boolean') return null;
      out.focused = data.focused;
      return out;
    default:
      return null;
  }
}

ipcRenderer.on(HOST_CHANNEL, (_event, data) => {
  const msg = rebuildOutbound(data);
  if (msg) window.postMessage(msg, window.location.origin);
});
