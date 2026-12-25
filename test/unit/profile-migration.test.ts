import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore } from '../../src/main/profile.ts';

test('existing sources, external ports and exit countries complete setup only during migration', async () => {
  const { defaultProfile, normalizeProfile } = await import('../../src/shared/profile.ts');
  const base = defaultProfile('en', 'UTC');
  const complete = { started: true, identityHandled: true, personaliseHandled: true, dismissed: true, finished: true };
  const source = { proxy: { sources: [{ id: 's', name: 's', origin: { kind: 'text' }, nodes: [], updatedAt: null }], selected: null } };
  for (const old of [source, { externalProxy: { ...base.externalProxy, port: 7890 } }, { egressCountry: 'JP' }]) {
    assert.deepEqual(normalizeProfile(old, base).setup, complete);
    // Unreadable setup choices on a configured profile also mean an existing user.
    assert.deepEqual(normalizeProfile({ ...old, setup: { started: 'yes' } }, base).setup, complete);
  }
  assert.deepEqual(normalizeProfile({}, base).setup, base.setup);
  assert.deepEqual(normalizeProfile({ ...source, setup: base.setup }, base).setup, base.setup);
});

test('a configured profile from before setup is written back with setup finished and never shows it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cave-setup-'));
  try {
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ version: 1, egressCountry: 'JP' }));
    const store = await ProfileStore.open(dir);
    assert.equal(store.current.setup.finished, true);
    assert.equal(JSON.parse(await readFile(join(dir, 'profile.json'), 'utf8')).setup.finished, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('saves made at the same moment all succeed and the file keeps every one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cave-save-'));
  try {
    const store = await ProfileStore.open(dir);
    await chmod(store.file, 0o644);
    await Promise.all([store.update({ egressCountry: 'JP' }), store.update({ notifications: true })]);
    const saved = JSON.parse(await readFile(store.file, 'utf8'));
    assert.deepEqual([saved.egressCountry, saved.notifications], ['JP', true]);
    if (process.platform !== 'win32') assert.equal((await stat(store.file)).mode & 0o777, 0o600);
    // A directory in the way of the temp file makes the save fail.
    await mkdir(store.file + '.tmp');
    await assert.rejects(store.update({ egressCountry: 'US' }));
    assert.equal(store.current.egressCountry, 'JP');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
