import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

const source = readFileSync(new URL('../../src/main/shell/surfaces.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const { Surfaces } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

test('surface bounds acknowledge only the current open', () => {
  const bounds: unknown[] = [];
  const overlay = { setBounds: (r: unknown) => bounds.push(r), webContents: { focus() {}, isFocused: () => false } };
  const surfaces = new Surfaces({ getBounds: () => ({ width: 800, height: 600 }) } as never, overlay as never, () => null, () => {});
  surfaces.open('menu');
  const first = surfaces.state!.generation;
  surfaces.close(false);
  surfaces.open('menu');
  const second = surfaces.state!.generation;
  const rect = { x: 10, y: 20, width: 200, height: 300 };
  assert.notEqual(first, second);
  const parked = bounds.length;
  assert.equal(surfaces.setBounds(rect, 'menu', first), false);
  assert.equal(bounds.length, parked);
  assert.equal(surfaces.setBounds(rect, 'menu', second), true);
  assert.deepEqual(bounds.at(-1), rect);
});

test('every card takes the keyboard, the address suggestions leave it, and cards in the address field hang below the field', () => {
  let focused = 0;
  const overlay = { setBounds() {}, webContents: { focus: () => { focused++; }, isFocused: () => false } };
  const surfaces = new Surfaces({ getBounds: () => ({ width: 800, height: 600 }) } as never, overlay as never, () => null, () => {});
  const field = { x: 100, y: 46, width: 500, height: 32 }, star = { x: 570, y: 48, width: 28, height: 28 };
  surfaces.setAnchors({ suggestions: field, bookmarkEdit: star, status: star });
  for (const name of ['siteInfo', 'status', 'menu', 'contextMenu', 'downloads', 'bookmarkEdit', 'permission', 'httpAuth', 'restoreSession'] as const) {
    focused = 0; surfaces.open(name); assert.equal(focused, 1, name); surfaces.close();
  }
  focused = 0; surfaces.open('suggestions'); assert.equal(focused, 0); surfaces.close();
  surfaces.open('bookmarkEdit');
  assert.deepEqual(surfaces.state!.anchor, { x: 570, y: 46, width: 28, height: 32 });
  surfaces.outsidePress(575, 47);
  assert.equal(surfaces.state, null, 'beside the button is outside, even inside the field');
  surfaces.open('status');
  assert.deepEqual(surfaces.state!.anchor, star);
  surfaces.dispose();
});

test('disposing a surface cancels layout after its window closes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bounds: unknown[] = [];
  let destroyed = false;
  const content = {
    getBounds: () => {
      if (destroyed) throw new Error('window destroyed');
      return { width: 800, height: 600 };
    },
  };
  const overlay = {
    setBounds: (r: unknown) => {
      if (destroyed) throw new Error('overlay destroyed');
      bounds.push(r);
    },
    webContents: { focus() {}, isFocused: () => false },
  };
  const surfaces = new Surfaces(content as never, overlay as never, () => null, () => {});
  surfaces.open('menu');
  surfaces.close(false);
  const countBeforeDispose = bounds.length;
  surfaces.dispose();
  destroyed = true;
  surfaces.fullBounds();
  t.mock.timers.tick(200);
  assert.equal(bounds.length, countBeforeDispose);
});

