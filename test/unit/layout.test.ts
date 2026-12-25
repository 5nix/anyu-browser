import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FRAME, METRICS, MIN_SIDEBAR, between, captionHeight, pageBounds, peekBounds, sidebarWidth, trafficLights } from '../../src/shared/layout.ts';
import { Peek } from '../../src/main/shell/peek.ts';
import { Spring } from '../../src/renderer/spring.ts';
import { CALLS, EVENTS } from '../../src/shared/ipc.ts';
import { COMMANDS, accelerators, isCommand } from '../../src/shared/commands.ts';

/** Stylesheets held to the token rules in docs/DESIGN.md. */
const TOKEN_FILES = ['style.css', 'ui/ui.css', 'shell.css', 'overlay.css', 'shadow.css', 'settings.css', 'history.css', 'bookmarks.css', 'home.css', 'internal-error.css', 'welcome.css'];

const read = (file: string) => readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');

test('the page fills what the chrome leaves free and clamps at tiny sizes', () => {
  const { strip, toolbar, side, gap, caption } = METRICS;
  assert.deepEqual(pageBounds('top', 1280, 860, true), { x: gap, y: strip + toolbar, width: 1280 - 2 * gap, height: 860 - strip - toolbar - gap });
  assert.deepEqual(pageBounds('side', 1280, 860, true), { x: side, y: gap, width: 1280 - side - gap, height: 860 - 2 * gap });
  // Windows/Linux keep the caption-button band above the page card.
  assert.deepEqual(pageBounds('side', 1280, 860, false), { x: side, y: caption, width: 1280 - side - gap, height: 860 - caption - gap });
  assert.deepEqual(pageBounds('side', 100, 4, true), { x: side, y: gap, width: 0, height: 0 }, 'never negative');
});

test('hiding the chrome leaves the icons or the tab strip, and in fullscreen only an edge', () => {
  const { gap, rail, bar, caption, strip, toolbar, edge } = METRICS;
  const side = 300;
  for (const mac of [true, false]) {
    assert.deepEqual(pageBounds('side', 1280, 860, mac, side, true), { x: side, y: gap, width: 1280 - side - gap, height: 860 - 2 * gap });
    assert.deepEqual(pageBounds('top', 1280, 860, mac, side, true), { x: gap, y: strip + toolbar, width: 1280 - 2 * gap, height: 860 - strip - toolbar - gap });
    assert.deepEqual(pageBounds('top', 1280, 860, mac, side, true, 'collapsed'), { x: 0, y: edge, width: 1280, height: 860 - edge });
    assert.deepEqual(pageBounds('side', 1280, 860, mac, side, true, 'collapsed'), { x: edge, y: 0, width: 1280 - edge, height: 860 });
    assert.deepEqual(pageBounds('side', 1280, 860, mac, side, false, 'collapsed'), { x: rail, y: mac ? bar : caption, width: 1280 - rail - gap, height: 860 - (mac ? bar : caption) - gap });
    assert.deepEqual(pageBounds('top', 1280, 860, mac, side, false, 'collapsed'), { x: gap, y: mac ? bar : strip, width: 1280 - 2 * gap, height: 860 - (mac ? bar : strip) - gap });
    for (const layout of ['top', 'side'] as const) {
      const tiny = pageBounds(layout, 0, 4, mac, side, false, 'collapsed');
      assert.deepEqual([tiny.width, tiny.height], [0, 0], 'never negative');
      assert.deepEqual(pageBounds(layout, 1280, 860, mac, side, true, 'hidden'), { x: 0, y: 0, width: 1280, height: 860 });
    }
  }
  // Beside the sidebar the window buttons do not move; from the tab strip they go up to the middle of the title band.
  assert.deepEqual(trafficLights('side', 0), trafficLights('side', 1));
  assert.deepEqual(trafficLights('top', 0), trafficLights('side'));
  assert.equal(trafficLights('side').y + METRICS.light / 2, bar / 2);
  assert.equal(trafficLights('top').y + METRICS.light / 2, strip - METRICS.tab / 2);
  assert.deepEqual([captionHeight('top'), captionHeight('side')], [strip, METRICS.caption]);
  assert.deepEqual(peekBounds('side', 1280, 860, 300), { x: 0, y: 0, width: 300, height: 860 });
  assert.deepEqual(peekBounds('top', 1280, 860, 300), { x: 0, y: 0, width: 1280, height: strip + toolbar });
});

test('the page card moves with its far edges still, and a spring neither overshoots nor stops short', () => {
  const from = pageBounds('side', 1280, 860, true, 256, false, 'collapsed'), to = pageBounds('side', 1280, 860, true, 256);
  assert.deepEqual([between(from, to, 0), between(from, to, 1)], [from, to]);
  for (let share = 0; share <= 1; share += .013) {
    const r = between(from, to, share);
    assert.deepEqual([r.x + r.width, r.y + r.height], [1272, 852]);
  }
  const spring = new Spring(1);
  spring.target = 0;
  let frames = 0;
  for (let last = 1; spring.moving; frames++, last = spring.value) { spring.step(1 / 120); assert.ok(spring.value >= 0 && spring.value <= last); }
  assert.ok(frames > 24 && frames < 72, `${frames} frames`);
  // Turned round on the way it goes on a little before it comes back: no break in speed.
  spring.target = 1; for (let i = 0; i < 12; i++) spring.step(1 / 120);
  const turned = spring.value;
  spring.target = 0; spring.step(1 / 120);
  assert.ok(spring.value > turned);
});

test('the hidden chrome comes after a pause, stays while in use and leaves once', async () => {
  const seen: boolean[] = [];
  let held = false;
  const peek: Peek = new Peek(() => seen.push(peek.shown), () => held, () => false);
  peek.enter(20); peek.cancelEnter();
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(seen, [], 'passing over the edge shows nothing');
  held = true;
  peek.enter(); peek.leave();
  await new Promise((r) => setTimeout(r, 330));
  assert.deepEqual(seen, [true], 'something in it is in use');
  held = false;
  const from = Date.now();
  const moves = setInterval(() => peek.leave(), 50);
  while (peek.shown && Date.now() - from < 1000) await new Promise((r) => setTimeout(r, 10));
  clearInterval(moves);
  assert.deepEqual(seen, [true, false]);
  assert.ok(Date.now() - from < 600, 'pointer moves over the page do not put it off');
});

test('the chrome takes its frame colours from the shared values', () => {
  const tokens = read('renderer/style.css');
  const dark = tokens.slice(tokens.indexOf('prefers-color-scheme: dark'));
  assert.match(tokens.slice(0, tokens.indexOf('prefers-color-scheme: dark')), new RegExp(`--frame: ${FRAME.light.frame};`));
  assert.match(dark, new RegExp(`--frame: ${FRAME.dark.frame};`));
});

test('surfaces rise in lightness and text stays readable on all of them', () => {
  const css = read('renderer/style.css'), split = css.indexOf('prefers-color-scheme: dark');
  const luminance = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);
  const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
  for (const [theme, block] of [['light', css.slice(0, split)], ['dark', css.slice(split)]] as const) {
    const value = (name: string) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(block)![1];
    const order = theme === 'dark' ? ['frame', 'sunken', 'surface', 'band', 'pop'] : ['frame', 'sunken', 'surface', 'pop'];
    order.slice(1).forEach((name, i) => assert.ok(luminance(value(name)) >= luminance(value(order[i])), `${theme}: ${name} is not below ${order[i]}`));
    assert.ok(contrast(value('band'), value('frame')) >= 1.15, `${theme}: the toolbar stands apart from the tab strip`);
    for (const ground of ['sunken', 'surface', 'pop', 'band', 'band-field', 'field']) for (const text of ['text', 'text-2', 'text-3']) {
      assert.ok(contrast(value(text), value(ground)) >= 4.5, `${theme}: --${text} on --${ground} is ${contrast(value(text), value(ground)).toFixed(2)}`);
    }
  }
});

test('stylesheets take type, weight, shape and time from the tokens', () => {
  // Optical exceptions, each explained where it stands: glyphs inside badges and step numbers.
  for (const file of TOKEN_FILES) {
    const css = read(`renderer/${file}`).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^:root[^}]*\}/gm, '').replace(/^ {2}:root[^}]*\}/gm, '');
    const bad = [
      ...css.matchAll(/font-size:\s*(?!10px)[\d.]+px/g), ...css.matchAll(/font-weight:\s*(?!400|inherit)\d+/g),
      ...css.matchAll(/(?:transition|animation):[^;}]*?(?<![\d.])(?!0ms|0s)[\d.]+ms/g), ...css.matchAll(/(?:transition|animation):[^;}]*cubic-bezier/g),
      ...css.matchAll(/(?:padding|margin|gap):[^;}]*(?<![\d.\w-])(?:5|7|9|11|13|15|18|22|28|36|56)px/g),
    ].map((m) => m[0]);
    assert.deepEqual(bad, [], file);
    assert.equal(css.split('{').length, css.split('}').length, `${file}: braces`);
  }
});

test('only the .drag elements are drag regions, and the overlay page has none', () => {
  const drag = (css: string) => [...css.matchAll(/([^{}]*)\{[^}]*-webkit-app-region:\s*drag[^}]*\}/g)].map((m) => m[1].trim());
  assert.deepEqual(drag(read('renderer/shell.css')), ['.drag']);
  for (const file of ['renderer/overlay.css', 'renderer/settings.css', 'renderer/style.css']) assert.deepEqual(drag(read(file)), [], file);
});

test('commands have unique shortcuts and bridge names never collide', () => {
  assert.ok(isCommand('tab.new'));
  assert.ok(!isCommand('toString') && !isCommand('nope') && !isCommand(1));
  for (const mac of [true, false]) {
    const used = Object.keys(COMMANDS).flatMap((id) => accelerators(id as keyof typeof COMMANDS, mac));
    assert.equal(new Set(used).size, used.length, 'no shortcut is bound twice');
  }
  // A call and an event never share a name: both become the channel cave:<name>.
  for (const name of Object.keys(EVENTS)) assert.ok(!Object.hasOwn(CALLS, name), name);
});

test('sidebar width defaults and clamps', () => {
  assert.equal(sidebarWidth(undefined), METRICS.side);
  assert.equal(sidebarWidth(NaN), METRICS.side);
  assert.equal(sidebarWidth(100), MIN_SIDEBAR);
  assert.equal(sidebarWidth(500), 420);
  assert.equal(pageBounds('side', 1000, 800, true, 300).x, 300);
});
