import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { openStore, Favicons, faviconOrigin, faviconType, FAVICON_CACHE_BYTES, FAVICON_MAX_BYTES, migrations, FAVICON_MAX_AGE, Sessions, clearBrowsingData } from '../../src/main/store/index.ts';

test('favicon URLs and types accept web image inputs only', () => {
  assert.equal(faviconOrigin('https://example.com/a'), 'https://example.com');
  for (const url of ['file:///tmp/x', 'data:image/png,a', 'not a url']) assert.equal(faviconOrigin(url), null);
  for (const type of ['image/png', 'image/x-icon; charset=binary', 'image/webp', 'image/svg+xml']) assert.equal(faviconType(type), true);
  for (const type of ['text/html', 'image/png-malicious']) assert.equal(faviconType(type), false);
});
test('favicon cache expires, enforces size and clears with browsing data', () => {
  const store = openStore(':memory:');
  try {
    const cache = new Favicons(store), now = Date.now();
    cache.put('https://example.com/a', Buffer.from('abc'), '', now);
    assert.equal(cache.get('https://example.com/b', now), 'data:image/png;base64,YWJj');
    assert.equal(cache.get('http://example.com/', now), null);
    assert.equal(cache.get('https://example.com/', now + FAVICON_MAX_AGE), null);
    cache.put('https://big.example/', Buffer.alloc(FAVICON_MAX_BYTES + 1), '', now);
    assert.equal(cache.get('https://big.example/', now), null);
    cache.clear('https://example.com/'); assert.equal(cache.get('https://example.com/', now), null);
    cache.put('https://example.com/', Buffer.from('abc'), '', now); clearBrowsingData(store);
    assert.equal(cache.get('https://example.com/', now), null);
    assert.equal(store.prepare('SELECT COUNT(*) AS count FROM favicon_pages').get()?.count, 0);
    assert.equal(store.prepare('SELECT COUNT(*) AS count FROM favicon_blobs').get()?.count, 0);
  } finally { store.close(); }
});

test('shortcut favicon lookup prefers the exact origin, then www, then HTTPS', () => {
  const store = openStore(':memory:');
  try {
    const cache = new Favicons(store), now = Date.now();
    cache.put('https://www.example.com/', Buffer.from('secure alias'), '', now);
    assert.equal(cache.getForShortcut('http://example.com/path', now), cache.get('https://www.example.com/', now));
    cache.put('https://example.com/', Buffer.from('secure'), '', now);
    assert.equal(cache.getForShortcut('http://example.com/', now), cache.get('https://example.com/', now));
    cache.put('http://www.example.com/', Buffer.from('alias'), '', now);
    assert.equal(cache.getForShortcut('http://example.com/', now), cache.get('http://www.example.com/', now));
    cache.put('http://example.com/', Buffer.from('exact'), '', now);
    assert.equal(cache.getForShortcut('http://example.com/', now), cache.get('http://example.com/', now));
    cache.put('https://www.example.com/maps', Buffer.from('maps'), '', now);
    assert.equal(cache.getForShortcut('https://example.com/maps', now), icon('secure'));
    assert.equal(cache.getForShortcut('https://shop.example.com/', now), null);
    cache.put('https://www.shop.example.com/', Buffer.from('nested www'), '', now);
    assert.equal(cache.getForShortcut('https://shop.example.com/', now), null);
    assert.equal(cache.getForShortcut('https://example.com:8443/', now), null);
    assert.equal(cache.getForShortcut('http://example.com/', now + FAVICON_MAX_AGE), null);
  } finally { store.close(); }
});

const icon = (value: string) => 'data:image/png;base64,' + Buffer.from(value).toString('base64');

test('favicon lookup prefers the normalized page and longest segment prefix within the exact origin', () => {
  const store = openStore(':memory:');
  try {
    const cache = new Favicons(store);
    cache.put('https://google.com/', Buffer.from('root'));
    cache.put('https://google.com/maps/?q=test#place', Buffer.from('maps'), 'https://google.com/maps.svg');
    cache.put('https://google.com/maps/place', Buffer.from('place'));
    cache.put('https://google.com/map', Buffer.from('map'));
    cache.put('https://google.com/finance', Buffer.from('finance'));
    cache.put('https://docs.google.com/', Buffer.from('docs'));
    cache.put('https://mail.google.com/', Buffer.from('mail'));

    assert.equal(cache.getForShortcut('https://google.com/maps#home'), icon('maps'));
    assert.equal(cache.get('https://google.com/maps/place/foo'), icon('place'));
    assert.equal(cache.get('https://google.com/maps/placebo'), icon('maps'));
    assert.equal(cache.get('https://google.com/finance/'), icon('finance'));
    assert.equal(cache.get('https://google.com/mapper'), icon('root'));
    assert.equal(cache.get('https://google.com/'), icon('root'));
    assert.equal(cache.getForShortcut('https://docs.google.com/document'), icon('docs'));
    assert.equal(cache.getForShortcut('https://mail.google.com/inbox'), icon('mail'));
    assert.equal(cache.getForShortcut('https://drive.google.com/'), null);
    cache.clear('https://google.com/maps');
    assert.equal(cache.get('https://google.com/maps'), null);
    assert.equal(cache.get('https://docs.google.com/'), icon('docs'));
    assert.equal(store.prepare('SELECT COUNT(*) AS count FROM favicon_blobs').get()?.count, 2);
  } finally { store.close(); }
});

test('favicon cap counts shared blobs once and evicts the oldest mappings', () => {
  const store = openStore(':memory:');
  try {
    const cache = new Favicons(store), now = Date.now();
    cache.put('https://older.example/', Buffer.alloc(FAVICON_MAX_BYTES), '', now - 1);
    const capacity = FAVICON_CACHE_BYTES / FAVICON_MAX_BYTES;
    for (let i = 1; i <= capacity; i++) {
      const data = Buffer.alloc(FAVICON_MAX_BYTES, i);
      cache.put(`https://example.com/app/${i}`, data, '', now);
      cache.put(`https://apps.example/${i}`, data, '', now);
    }
    assert.equal(cache.get('https://older.example/', now), null);
    assert.equal(store.prepare('SELECT SUM(length(data)) AS size FROM favicon_blobs').get()?.size, FAVICON_CACHE_BYTES);
    assert.equal(store.prepare('SELECT COUNT(*) AS count FROM favicon_pages').get()?.count, 2 * capacity);
  } finally { store.close(); }
});

test('migration v5 preserves v4 sessions and origin icons and deduplicates identical content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anyu-favicons-'));
  try {
    const file = join(dir, 'store.db');
    const legacy = new DatabaseSync(file);
    try {
      for (const migration of migrations.filter(m => m.version <= 4)) legacy.exec(migration.up);
      legacy.exec('PRAGMA user_version=4');
      const insert = legacy.prepare('INSERT INTO favicons VALUES(?,?,?)');
      insert.run('https://example.com', Buffer.from('legacy'), 1);
      insert.run('https://www.example.com', Buffer.from('legacy'), 2);
      legacy.exec(`INSERT INTO sessions(saved,data) VALUES(1,'{"version":1}')`);
    } finally { legacy.close(); }

    const store = openStore(file);
    try {
      const cache = new Favicons(store);
      assert.equal(store.prepare('PRAGMA user_version').get()?.user_version, 5);
      assert.deepEqual(new Sessions(store).latest(), { version: 1 });
      assert.equal(cache.get('https://example.com/app', 2), icon('legacy'));
      assert.equal(cache.get('https://example.com/app', 1 + FAVICON_MAX_AGE), null);
      assert.equal(store.prepare('SELECT COUNT(*) AS count FROM favicon_blobs').get()?.count, 1);
      cache.clear('https://example.com');
      assert.equal(cache.get('https://www.example.com', 2), icon('legacy'));
      cache.clear();
      assert.equal(store.prepare('SELECT COUNT(*) AS count FROM favicons').get()?.count, 0);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
