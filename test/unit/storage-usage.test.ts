import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cacheDirs, directorySize, measureProfile, measureSites } from '../../src/main/storage-usage.ts';

function tree(t: TestContext, files: Record<string, number | Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), 'anyu-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'number' ? Buffer.alloc(content) : content);
  }
  return root;
}
const session = 'browser/Partitions/cave';

test('sizes are split into categories that add up, and links are not followed', async t => {
  const outside = tree(t, { 'big': 5000 });
  const root = tree(t, {
    'profile.json': 1,
    'downloads/file': 2,
    'browser/Local State': 4,
    'browser/Cookies': 8,
    'browser/GPUCache/data': 16,
    [`${session}/Code Cache/js/a`]: 32,
    [`${session}/Service Worker/CacheStorage/x/entry`]: 64,
    [`${session}/Preferences`]: 128,
  });
  symlinkSync(outside, join(root, session, 'Cache'), 'junction');
  symlinkSync(outside, join(root, 'browser/Partitions/linked'), 'junction');
  assert.deepEqual(await measureProfile('p', root), { id: 'p', total: 255, cache: 48, siteData: 200, downloads: 2, other: 5 });
  assert.deepEqual((await cacheDirs(root)).sort(), [join(root, 'browser/GPUCache'), join(root, session, 'Code Cache')].sort());
  assert.equal(await directorySize(outside), 5000);
  assert.equal(await directorySize(join(root, 'missing')), 0);
});

test('site storage is attributed to origins, largest first', async t => {
  const field = (number: number, value: string) => Buffer.concat([Buffer.from([number * 8 + 2, value.length]), Buffer.from(value)]);
  const index = (key: string) => Buffer.concat([field(1, 'cache'), field(3, key)]);
  const root = tree(t, {
    [`${session}/IndexedDB/https_a_b.example_0.indexeddb.leveldb/log`]: 10,
    [`${session}/IndexedDB/https_a_b.example_0.indexeddb.blob/1`]: 20,
    [`${session}/IndexedDB/http_[__1]_8080.indexeddb.leveldb/log`]: 5,
    [`${session}/IndexedDB/chrome-extension_abc_0.indexeddb.leveldb/log`]: 99,
    [`${session}/Service Worker/CacheStorage/0a/index.txt`]: index('https://c.example/^0https://top.example'),
    [`${session}/Service Worker/CacheStorage/0a/uuid/data`]: 500,
    [`${session}/Service Worker/CacheStorage/0b/index.txt`]: Buffer.from([0x1a, 0x7f, 0x00]),
    [`${session}/WebStorage/7/CacheStorage/index.txt`]: index('https://d.example/'),
    [`${session}/WebStorage/7/IndexedDB/indexeddb.leveldb/log`]: 1000,
  });
  const sites = await measureSites(root);
  assert.deepEqual(sites.map(s => s.origin), ['https://d.example', 'https://c.example', 'https://a_b.example', 'http://[::1]:8080']);
  assert.equal(sites[2].bytes, 30);
});
