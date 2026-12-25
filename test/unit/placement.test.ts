import { test } from 'node:test';
import assert from 'node:assert/strict';
import { place } from '../../src/renderer/ui/place.ts';

const viewport = { width: 800, height: 600 }, size = { width: 200, height: 100 };
test('a card starts at its button and opens below', () => {
  assert.deepEqual(place({ x: 40, y: 30, width: 30, height: 30 }, size, viewport), { x: 40, y: 64 });
});
test('a card without room ends at its button, or opens above', () => {
  assert.deepEqual(place({ x: 750, y: 30, width: 30, height: 30 }, size, viewport), { x: 580, y: 64 });
  assert.deepEqual(place({ x: 500, y: 550, width: 30, height: 30 }, size, viewport), { x: 500, y: 446 });
});
test('a card larger than the window stays at the margin', () => {
  assert.deepEqual(place({ x: 5, y: 5, width: 30, height: 30 }, { width: 900, height: 700 }, viewport), { x: 8, y: 8 });
});
test('pointer menus start at the pointer, flip at each edge and stay inside small windows', () => {
  const menu = { width: 100, height: 80 }, small = { width: 300, height: 200 };
  const at = (x: number, y: number, card = menu) => place({ x, y, width: 0, height: 0 }, card, small);
  assert.deepEqual(at(10, 10), { x: 10, y: 10 });
  assert.deepEqual(at(290, 190), { x: 190, y: 110 });
  assert.deepEqual(at(290, 10), { x: 190, y: 10 });
  assert.deepEqual(at(10, 190), { x: 10, y: 110 });
  assert.deepEqual(at(5, 5, { width: 400, height: 300 }), { x: 0, y: 0 });
});
