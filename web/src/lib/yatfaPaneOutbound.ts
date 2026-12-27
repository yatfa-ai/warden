// WARDEN-2295 — what Warden tells a yatfa Session pane (contract WARDEN-2237
// section 8.2, Warden -> pane). Pure, import-free.
//
// The tile sends these through the web view (`send(YATFA_WARDEN_CHANNEL, msg)`);
// the guest preload (electron/yatfa-pane-preload.cjs) rebuilds each from a
// whitelist and posts it on the pane's window as `{ source: 'warden', version: 1,
// type, ... }`. The caller resolves the theme id to its light/dark mode (the
// theme roster lives in themes.ts; this file stays import-free).

/** The channel the host sends on (`webview.send`), and the guest preload listens on. */
export const YATFA_WARDEN_CHANNEL = 'yatfa-warden';

export type PaneThemeMode = 'light' | 'dark';

export type OutboundMessage =
  | { type: 'font_size'; size: number }
  | { type: 'theme'; theme: PaneThemeMode }
  | { type: 'focus'; focused: boolean };

/** What the pane follows. */
export interface OutboundState {
  /** The terminal font size in px; rounded to an integer when sent. */
  fontSize: number;
  mode: PaneThemeMode;
  focused: boolean;
}

/** All three messages, in the order font_size, theme, focus (the set sent on `ready`). */
export function fullOutbound(s: OutboundState): OutboundMessage[] {
  return [
    { type: 'font_size', size: Math.round(s.fontSize) },
    { type: 'theme', theme: s.mode },
    { type: 'focus', focused: s.focused },
  ];
}

/** Only the messages whose value differs between `prev` and `next` (none when equal). */
export function diffOutbound(prev: OutboundState, next: OutboundState): OutboundMessage[] {
  const before = fullOutbound(prev);
  return fullOutbound(next).filter((m, i) => JSON.stringify(m) !== JSON.stringify(before[i]));
}
