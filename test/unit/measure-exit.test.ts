// Gatekeeper.measureExit, the read-only measurement setup uses to prefill the exit country. The
// Electron sessions are replaced by a stand-in that answers the trace request itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { transformSync } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fake = `
const session = { setProxy: async () => {}, closeAllConnections: async () => {}, fetch: (...a) => globalThis.__traceFetch(...a) };
export const app = { on() {}, commandLine: { appendSwitch() {} }, configureHostResolver() {} };
export const session_ = { fromPartition: () => session, defaultSession: session };
export { session_ as session };
`;
registerHooks({
  resolve: (specifier, context, next) => specifier === 'electron' ? { url: `data:text/javascript,${encodeURIComponent(fake)}`, shortCircuit: true } : next(specifier, context),
  // The main process uses parameter properties, which type stripping alone cannot run.
  load: (url, context, next) => {
    const loaded = next(url, context);
    if (!url.endsWith('.ts') || !url.includes('/src/main/')) return loaded;
    return { format: 'module', source: transformSync(String(loaded.source), { loader: 'ts', format: 'esm', sourcefile: url }).code, shortCircuit: true };
  },
});

const { Controller } = await import('../../src/main/proxy/controller.ts');
const { Gatekeeper, HEALTH_URL } = await import('../../src/main/gatekeeper.ts');
const { defaultProfile } = await import('../../src/shared/profile.ts');
const { coreNodeName, selectedCoreName } = await import('../../src/main/proxy-sources.ts');
const { reduceGate } = await import('../../src/main/gate.ts');

const g = globalThis as unknown as { __traceFetch: (url: string) => Promise<Response> };

async function world(t: import('node:test').TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'cave-measure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = defaultProfile('en', 'UTC');
  profile.egressCountry = 'JP';
  profile.proxy.sources.push({ id: 's', name: 's', origin: { kind: 'text' }, nodes: [{ name: 'A', type: 'socks5' }, { name: 'B', type: 'socks5' }], updatedAt: null });
  profile.proxy.selected = { source: 's', node: 'A' };
  const gk = new Gatekeeper({ binary: 'none', dir, ports: { browser: 1, probe: 2, controller: 3 }, secret: 'x', profile: () => profile, saveProxy: async (patch) => void Object.assign(profile.proxy, patch) });
  let inCore = selectedCoreName(profile.proxy);
  Object.defineProperty(gk, 'core', { value: { running: true } });
  (gk.controller as unknown as { selected: () => Promise<string> }).selected = async () => inCore;
  // An open gate, so a change would be visible.
  let f = reduceGate(gk.facts, { type: 'core-up', hasNode: true });
  f = reduceGate(f, { type: 'check-finished', generation: f.generation, result: { ok: true, egress: { node: inCore, ip: '203.0.113.1', country: 'JP' } }, at: 1 });
  gk.facts = f;
  const changes: unknown[] = [];
  gk.on('change', (v) => changes.push(v));
  return { gk, profile, switchCore: (name: string) => { inCore = name; } };
}

test('measuring the exit returns the country and site and changes nothing about the gate', async (t) => {
  const { gk } = await world(t);
  const before = structuredClone(gk.facts);
  g.__traceFetch = async () => new Response('fl=1\nip=198.51.100.9\nloc=jp\ncolo=nrt\n');
  assert.deepEqual(await gk.measureExit(), { country: 'JP', colo: 'NRT' });
  assert.deepEqual(gk.facts, before);
  assert.equal(gk.open, true);
});

test('measuring rejects when the node changes while the request is out, and still leaves the gate alone', async (t) => {
  const { gk, profile, switchCore } = await world(t);
  const before = structuredClone(gk.facts);
  g.__traceFetch = async () => { profile.proxy.selected = { source: 's', node: 'B' }; return new Response('ip=198.51.100.9\nloc=us\ncolo=lax\n'); };
  await assert.rejects(gk.measureExit(), /Selected node changed/);
  assert.deepEqual(gk.facts, before);

  profile.proxy.selected = { source: 's', node: 'A' };
  const name = selectedCoreName(profile.proxy);
  g.__traceFetch = async () => { switchCore('other'); return new Response('ip=198.51.100.9\nloc=us\n'); };
  await assert.rejects(gk.measureExit(), /Selected node changed/);
  switchCore(name);
  assert.deepEqual(gk.facts, before);
});

test('measuring rejects an unusable trace or a stopped core', async (t) => {
  const { gk } = await world(t);
  g.__traceFetch = async () => new Response('garbage');
  await assert.rejects(gk.measureExit(), /Invalid exit trace/);
  Object.defineProperty(gk, 'core', { value: { running: false } });
  await assert.rejects(gk.measureExit(), /Core is not running/);
});

test('per-node latency uses only the named proxies and caps requests in flight', async t => {
  const names = ['cave:["s","港 / #1"]', 'timeout', 'invalid', 'n4', 'n5', 'n6', 'n7', 'n8'];
  const target = 'https://check.example/health?a=1&b=2';
  const calls: { url: URL; init?: RequestInit }[] = [];
  let inFlight = 0;
  let peak = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, init });
    peak = Math.max(peak, ++inFlight);
    await new Promise<void>(resolve => setImmediate(resolve));
    --inFlight;
    const name = decodeURIComponent(url.pathname.split('/')[2]);
    if (name === 'timeout') return new Response('', { status: 504 });
    return Response.json({ delay: name === 'invalid' ? 0 : 42 });
  });

  const controller = new Controller(12345, 'secret');
  const delays = await controller.nodeDelays(names, target);
  assert.equal(peak, 6);
  assert.deepEqual(calls.map(({ url }) => url.pathname), names.map(name => `/proxies/${encodeURIComponent(name)}/delay`));
  for (const { url, init } of calls) {
    assert.equal(url.origin, 'http://127.0.0.1:12345');
    assert.equal(init?.method, 'GET');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer secret');
    assert.equal(url.searchParams.get('url'), target);
    assert.equal(url.searchParams.get('timeout'), '5000');
  }
  assert.deepEqual({ ...delays }, Object.fromEntries(names.filter(name => !['timeout', 'invalid'].includes(name)).map(name => [name, 42])));
  assert.deepEqual(Object.keys(await controller.nodeDelays([], target)), []);
  assert.equal(calls.length, names.length);
});

test('testing one source preserves other delays and rechecks only for a timeout on its active node', async t => {
  const { gk, profile } = await world(t);
  profile.proxy.sources.push({
    id: 'other', name: 'other', origin: { kind: 'text' },
    nodes: [{ name: 'A', type: 'socks5' }], updatedAt: null,
  });
  const active = coreNodeName('s', 'A');
  const other = coreNodeName('other', 'A');
  t.mock.method(gk.controller, 'delays', async () => ({ [active]: 21, [other]: 35 }));
  const perNode = t.mock.method(gk.controller, 'nodeDelays', async () => ({}));
  t.mock.method(gk.controller, 'reload', async () => {});
  t.mock.method(gk.controller, 'closeConnections', async () => {});

  await gk.delays();
  await gk.delays('other');
  assert.deepEqual(perNode.mock.calls[0].arguments, [[other], HEALTH_URL]);
  assert.deepEqual((await gk.nodes()).nodes.find(row => row.source === 's' && row.name === 'A')?.delay, { status: 'measured', ms: 21 });
  assert.equal(gk.open, true);

  await gk.delays('s');
  assert.deepEqual(perNode.mock.calls[1].arguments, [[active, coreNodeName('s', 'B')], HEALTH_URL]);
  assert.deepEqual((await gk.nodes()).nodes.find(row => row.source === 'other')?.delay, { status: 'timeout' });
  assert.equal(gk.open, false);
  // The timeout is not sticky: the exit check that follows reopens the gate.
  g.__traceFetch = async () => new Response('ip=198.51.100.9\nloc=jp\n');
  for (let i = 0; i < 100 && !gk.open; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(gk.open, true);
});

test('a source the core rejects is not saved and leaves the gate open', async t => {
  const { gk, profile } = await world(t);
  Object.defineProperty(gk, 'core', { value: { running: true, check: async () => { throw new Error('rejected'); } } });
  const before = structuredClone({ facts: gk.facts, proxy: profile.proxy });
  await assert.rejects(gk.importSubscription('proxies: [{ name: X, type: nope }]', { kind: 'text' }, 'bad'), /rejected/);
  assert.deepEqual({ facts: gk.facts, proxy: profile.proxy }, before);
});

test('choosing a node while paused saves it without calling the stopped core', async t => {
  const { gk, profile } = await world(t);
  Object.defineProperty(gk, 'core', { value: { running: false } });
  gk.facts = reduceGate(gk.facts, { type: 'pause' });
  t.mock.method(gk.controller, 'select', async () => { throw new Error('fetch failed'); });
  await gk.select('s', 'B');
  assert.deepEqual(profile.proxy.selected, { source: 's', node: 'B' });
  assert.equal(gk.open, false);
});

test('pausing does not wait for the restart backoff of a crashed core', async t => {
  const { gk } = await world(t);
  Object.defineProperty(gk, 'core', { value: { running: false, stop: async () => {} } });
  t.after(() => gk.quit());
  const internals = gk as unknown as { backoff: number; onCoreExit: () => void };
  internals.backoff = 3000;
  internals.onCoreExit();
  const started = Date.now();
  await gk.pause();
  assert.ok(Date.now() - started < 1000);
  assert.equal(gk.facts.core, 'down');
});

test('a periodic re-check that never ends closes the gate when the next one is due', async t => {
  const { gk } = await world(t);
  t.mock.method(gk.controller, 'reload', async () => {});
  t.mock.method(gk.controller, 'closeConnections', async () => {});
  const internals = gk as unknown as { reverify: () => void };
  g.__traceFetch = () => new Promise(() => {});
  internals.reverify();
  assert.equal(gk.open, true);
  internals.reverify();
  for (let i = 0; i < 100 && gk.open; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(gk.open, false);
});
