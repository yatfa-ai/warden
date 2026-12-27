// WARDEN-2286 — Electron's webview tag as a JSX intrinsic element. Only
// YatfaSessionTile renders it; `src` and `partition` are the attributes it sets, both
// handed over verbatim by Electron main (WARDEN-2297: the partition must be on the
// element at creation; will-attach-webview only checks it, and strips
// preload/nodeintegration, so those are never passed from here).
import 'react';

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & { src?: string; partition?: string };
    }
  }
}
