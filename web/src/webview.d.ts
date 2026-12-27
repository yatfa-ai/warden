// WARDEN-2286 — Electron's webview tag as a JSX intrinsic element. Only
// YatfaSessionTile renders it; `src` is the one attribute it sets (main's
// will-attach-webview vet pins it, strips preload/nodeintegration and assigns the
// partition, so none of those are ever passed from here).
import 'react';

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & { src?: string };
    }
  }
}
