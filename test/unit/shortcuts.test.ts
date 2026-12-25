import { test } from 'node:test';
import assert from 'node:assert/strict';
import { displayKeys } from '../../src/shared/commands.ts';
import { openStore, Shortcuts, clearBrowsingData } from '../../src/main/store/index.ts';

test('shortcuts persist in order, edit, enforce the limit and reset', () => {
  const store = openStore(':memory:');
  try {
    const repo = new Shortcuts(store);
    repo.save({ name: '', url: 'https://example.com' });
    repo.save({ name: 'Other', url: 'http://other.test' });
    assert.deepEqual(repo.list().map(s => s.name), ['example.com', 'Other']);
    const id = repo.list()[0].id;
    repo.save({ id, name: 'Edited', url: 'https://edited.test' });
    assert.deepEqual(repo.list().map(s => s.name), ['Edited', 'Other']);
    for (let i = 0; i < 8; i++) repo.save({ name: String(i), url: 'https://example.com' });
    assert.throws(() => repo.save({ name: 'extra', url: 'https://example.com' }));
    assert.throws(() => repo.save({ id, name: 'bad', url: 'file:///etc/passwd' }));
    repo.remove(id);
    assert.equal(repo.list().length, 9);
    clearBrowsingData(store);
    assert.deepEqual(repo.list(), []);
  } finally { store.close(); }
});

test('keyboard shortcuts are shown in the platform\'s order, with the key as it is printed', () => {
  const shown = (key: string) => [displayKeys(key, true), displayKeys(key, false)];
  assert.deepEqual(shown('CmdOrCtrl+Shift+T'), ['⇧⌘T', 'Ctrl+Shift+T']);
  assert.deepEqual(shown('CmdOrCtrl+='), ['⌘+', 'Ctrl++']);
  assert.deepEqual(shown('CmdOrCtrl+-'), ['⌘−', 'Ctrl+−']);
  assert.equal(displayKeys('Cmd+Alt+B', true), '⌥⌘B');
  assert.equal(displayKeys('Ctrl+Cmd+F', true), '⌃⌘F');
  assert.equal(displayKeys('Shift+F11', false), 'Shift+F11');
});
