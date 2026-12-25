import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureExit, acceptExit } from '../../src/main/exit-check.ts';

test('each measurement gets its own session and closes it afterwards', async () => {
  const events: string[] = [];
  const measure = (country: string) => measureExit({
    selected: async () => 'node',
    createSession: async () => { events.push('create'); return { close: async () => { events.push('close'); } }; },
    fetchTrace: async () => { events.push('fetch'); return `ip=1\nloc=${country}\n`; },
  });
  assert.equal((await measure('QM')).country, 'QM');
  assert.equal((await measure('QN')).country, 'QN');
  assert.deepEqual(events, ['create', 'fetch', 'close', 'create', 'fetch', 'close']);
});

test('a late measurement cannot update a node label', () => {
  const labels = new Map<string, string>();
  assert.equal(acceptExit(1, 2, { node: 'old', ip: '1', country: 'QM' }, labels), false);
  assert.equal(labels.size, 0);
});
