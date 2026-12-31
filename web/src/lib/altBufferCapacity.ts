import type { Terminal } from '@xterm/xterm';

// xterm (6.0.0, still in 6.1.0-beta.340) shrinks a buffer's line capacity on
// resize only when the buffer already has lines. The alternate buffer is empty
// until tmux switches to it, so a terminal created at 80x24 and fitted to a
// 21-row tile keeps an alternate buffer with room for 24: tmux's scrolling then
// gives it 3 rows of scrollback it must never have (ybase = 3). The next grow
// (expanding the pane) leaves ybase + rows past the end of the ring, a scroll
// (CSI S) makes most rows the SAME line object, and whatever is written last —
// the prompt row — shows on every row until the next shrink rebuilds the buffer.
//
// There is no public API for the capacity, hence the guarded internal access: if
// a future xterm moves these fields this is a no-op, and altBufferCapacity.test.mjs
// (which drives the real xterm) goes red.

interface AltLines { length: number; maxLength: number }

/** Match the still-empty alternate buffer's capacity to the terminal's rows. */
export function syncEmptyAltBufferCapacity(term: Terminal): void {
  const lines = (term as unknown as { _core?: { buffers?: { alt?: { lines?: AltLines } } } })
    ._core?.buffers?.alt?.lines;
  if (lines && lines.length === 0 && lines.maxLength !== term.rows) lines.maxLength = term.rows;
}
