// WARDEN-2224 — the live terminal pane must interpret its transport's bare-LF
// row separators as NL (carriage return + line feed), not as the DEC default
// (a pure column-preserving line feed).
//
// THE MECHANISM THIS PINNS (reproduced first-hand against the real chain):
// every local-pane transport but native local Windows streams a real tmux
// client (`tmux attach` under node-pty). The tmux client paints its screen
// updates as `content EL \n content EL \n …` — bare-LF row separators, no CR —
// which render correctly only where LF also resets the column. tmux's own
// reference interpreter applies exactly that (its pane parser does
// linefeed+carriagereturn when the pane tty has ONLCR). xterm.js's default,
// `convertEol: false`, preserves the column instead, so every row whose
// predecessor ended mid-line paints shifted right: lines clip at the right
// edge instead of wrapping, redraws land progressively lower (the input box
// smears into dozens of phantom rows), and only a full repaint re-syncs the
// picture. `convertEol: true` — which the server now announces per transport
// in a `stream_mode` frame ahead of the first pty frame — renders the identical
// stream correctly.
//
// These tests pin the two halves of the fix:
//   A. the xterm option semantics on a tmux-client-shaped stream (the corrupting
//      shape under the old default, the correct placement under the fix);
//   B. the wiring: PaneTile must apply the `stream_mode` frame's `convertEol` to
//      its Terminal, so the transport — not a hardcoded constant — decides.
//
// Run: node paneConvertEol.test.mjs   (from web/)
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '@xterm/xterm';
const { Terminal } = pkg;

const __dirname = dirname(fileURLToPath(import.meta.url));
const COLS = 77, ROWS = 31;

// A tmux-client-shaped repaint: rows separated by bare `\n` (no `\r`), each
// row's paint ending mid-line with an EL. Cyrillic + the p10k glyph class from
// the ticket's report. The client's rows have DIFFERENT lengths, which is
// exactly what makes the column-preserving reading corrupt.
const CLIENT_REPAINT =
  '\x1b[H' +
  '● Анализирую структуру проекта\x1b[K' + '\n' +
  '  Клиентский терминал должен оставаться верным\x1b[K' + '\n' +
  ' p10k prompt ──────────\x1b[K' + '\n' +
  '● Проверяю соединение\x1b[K';

async function render(convertEol) {
  const term = new Terminal({ cols: COLS, rows: ROWS, convertEol, allowProposedApi: true });
  await new Promise((res) => term.write(CLIENT_REPAINT, res));
  // No scrollback was produced (31 rows, no wrap), so the absolute buffer lines
  // 0..30 ARE the viewport.
  const rows = [];
  for (let y = 0; y < ROWS; y++) rows.push(term.buffer.active.getLine(y).translateToString(true));
  term.dispose();
  return rows;
}

// --- A. the option semantics on the tmux-client-shaped stream ---------------

{
  const rows = await render(false);
  // Row 0 paints correctly from col 0 in both readings (the cursor started home).
  assert.equal(rows[0], '● Анализирую структуру проекта', 'row 0 paints at col 0 under the DEC default');
  // THE CORRUPTION: each later row's paint starts where the previous row's text
  // ENDED, not at col 0 — row 1 is shifted right by row 0's 30-column end…
  assert.equal(rows[1], ' '.repeat(30) + '  Клиентский терминал должен оставаться верным', 'row 1 paints shifted right by row 0’s end column (the reported clipping)');
  // …and row 4 by row 3's 22-column end, compounding across the stream.
  assert.equal(rows[4], ' '.repeat(22) + '● Проверяю соединение', 'a later row is shifted by its predecessor’s end column too');
  // The prompt row is displaced a whole row down (the phantom-row smear).
  assert.equal(rows[2].trim(), '', 'row 2 is left blank: the third paint landed a row lower');
}

{
  const rows = await render(true);
  // THE FIX: every row paints from col 0, exactly as tmux's own interpreter
  // (MODE_CRLF) and the real pane screen show it.
  assert.equal(rows[0], '● Анализирую структуру проекта');
  assert.equal(rows[1], '  Клиентский терминал должен оставаться верным');
  assert.equal(rows[2], ' p10k prompt ──────────');
  assert.equal(rows[3], '● Проверяю соединение');
  for (let y = 4; y < ROWS; y++) assert.equal(rows[y], '', `row ${y} stays empty`);
}

// --- B. the wiring: the attached frame's convertEol reaches the Terminal -----

{
  // A static guard on the REAL component source (renderer-only wiring; the
  // repo's established gate for React branches without a component harness).
  const paneTile = readFileSync(resolve(__dirname, 'src/components/PaneTile.tsx'), 'utf8');
  const modeBranch = paneTile.match(/m\.type === 'stream_mode'\)\s*\{([\s\S]*?)\n      \}/);
  assert.ok(modeBranch, 'PaneTile has a stream_mode frame branch');
  assert.match(
    modeBranch[1],
    /term\.options\.convertEol = m\.convertEol/,
    'the stream_mode frame’s convertEol must be applied to term.options.convertEol',
  );
  // It must NOT ride the `attached` frame again: that frame is sent after an
  // awaited resize, i.e. after the tmux client's first repaint has streamed.
  const attachedBranch = paneTile.match(/m\.type === 'attached'\)\s*\{([^}]*)\}/);
  assert.ok(attachedBranch, 'PaneTile still has an attached-frame branch');
  assert.doesNotMatch(attachedBranch[1], /convertEol/, 'convertEol must not be applied from the late `attached` frame');
  // The wire type carries the frame.
  const types = readFileSync(resolve(__dirname, 'src/lib/types.ts'), 'utf8');
  assert.match(types, /type: 'stream_mode'; id: string; convertEol: boolean/, 'StreamMsg declares the stream_mode frame');
}

console.log('paneConvertEol: all assertions passed');
