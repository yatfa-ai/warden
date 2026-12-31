// Pins the "prompt on every row after expanding a pane" bug against the REAL
// xterm: see src/lib/altBufferCapacity.ts for the mechanism.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { transformWithOxc } from 'vite';

const { Terminal } = createRequire(import.meta.url)('@xterm/xterm');
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const { code } = await transformWithOxc(read('./src/lib/altBufferCapacity.ts'), 'altBufferCapacity.ts', {});
const { syncEmptyAltBufferCapacity } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

const write = (t, d) => new Promise((r) => t.write(d, r));

// A pane mounted at xterm's 24-row default, fitted to a 21-row tile, scrolled by
// tmux, then expanded to 68 rows and fully redrawn. Returns the visible rows.
async function expandAfterMount(onResize) {
  const t = new Terminal({ allowProposedApi: true, scrollback: 10000 });
  t.onResize(() => onResize(t));
  t.resize(94, 21);
  await write(t, '\x1b[?1049h\x1b[1;21r\x1b[21;1H\n\n\n\x1b[18;3H');
  t.resize(288, 68);
  let redraw = '\x1b[1;67r\x1b[67S\x1b[1;68r\x1b[H';
  for (let i = 1; i <= 64; i++) redraw += `line ${i}\x1b[K\r\n`;
  await write(t, redraw + '❯\x1b[K\r\nrule\x1b[K\r\nfooter\x1b[K\r\nstatus');
  const b = t.buffer.active;
  const rows = Array.from({ length: t.rows }, (_, i) => b.getLine(b.baseY + i)?.translateToString(true));
  t.dispose();
  return rows;
}

const expected = [...Array.from({ length: 64 }, (_, i) => `line ${i + 1}`), '❯', 'rule', 'footer', 'status'];

test('expanding a freshly mounted short pane shows every row, not the prompt on all of them', async () => {
  assert.deepEqual(await expandAfterMount(syncEmptyAltBufferCapacity), expected);
});

test('xterm still has the bug — when this fails, altBufferCapacity.ts can be deleted', async () => {
  const rows = await expandAfterMount(() => {});
  assert.equal(rows.filter((r) => r === '❯').length, 65);
});

test('PaneTile syncs the capacity on every terminal resize', () => {
  assert.match(read('./src/components/PaneTile.tsx'),
    /term\.onResize\(\(\) => \{ syncEmptyAltBufferCapacity\(term\); fitScheduler\.noteResize\(\); \}\);/);
});
