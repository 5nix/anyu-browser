// How much of an environment's folder is rebuildable cache, site data or downloads, read from disk without Electron.
import type { Stats } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProfileStorage, SiteStorage } from '../shared/ipc.ts';

/** Chromium directories that are rebuilt on demand. Nothing holding user or site state belongs here. */
export const CACHE_DIRS: readonly string[] = ['Cache', 'Code Cache', 'GPUCache', 'GPUPersistentCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache', 'GrShaderCache', 'ShaderCache', 'Shared Dictionary'];

/** What sites write when a session lives directly in the `browser` root (Partitions hold nothing but sites' sessions). */
const SITE_DATA = /^(Cookies.*|Network|IndexedDB|Service Worker|Local Storage|Session Storage|File System|WebStorage|blob_storage|databases|SharedStorage.*)$/;

const PARALLEL = 32;
const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const MAX_SITES = 100;

// Chromium deletes and locks files while we look; those count as nothing.
function gone(error: unknown): undefined {
  if (['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
  throw error;
}
const stat = (path: string): Promise<Stats | undefined> => lstat(path).catch(gone);
const list = async (path: string): Promise<string[]> => (await readdir(path).catch(gone)) ?? [];

/** `path` joined with `names`, only if every step below `path` is a real directory and not a link out of it. */
async function realDir(path: string, ...names: string[]): Promise<string | undefined> {
  for (const name of names) {
    path = join(path, name);
    if (!(await stat(path))?.isDirectory()) return undefined;
  }
  return path;
}

async function subdirs(path: string | undefined): Promise<{ name: string; path: string }[]> {
  if (!path) return [];
  const found = [];
  for (const name of await list(path)) {
    const child = await realDir(path, name);
    if (child) found.push({ name, path: child });
  }
  return found;
}

export async function cacheDirs(profileDir: string): Promise<string[]> {
  const browser = await realDir(profileDir, 'browser');
  if (!browser) return [];
  const sessions = [browser, ...(await subdirs(await realDir(browser, 'Partitions'))).map(p => p.path)];
  const found: string[] = [];
  for (const session of sessions) {
    for (const name of CACHE_DIRS) {
      const dir = await realDir(session, name);
      if (dir) found.push(dir);
    }
  }
  return found;
}

/** Visits everything under `root` without following links, a bounded number of entries at a time. */
function walk<T>(root: string, tag: T, tagOf: (parent: T, name: string, directory: boolean) => T, onFile: (tag: T, bytes: number) => void): Promise<void> {
  const queue = [{ path: root, name: '', parent: tag }];
  let active = 0;
  async function visit({ path, name, parent }: (typeof queue)[number]): Promise<void> {
    const info = await stat(path);
    if (!info) return;
    const own = name ? tagOf(parent, name, info.isDirectory()) : parent;
    if (info.isFile()) onFile(own, info.size);
    else if (info.isDirectory()) for (const child of await list(path)) queue.push({ path: join(path, child), name: child, parent: own });
  }
  return new Promise((resolve, reject) => {
    const pump = (): void => {
      // Last in, first out keeps the queue short on wide trees.
      while (active < PARALLEL && queue.length) {
        active++;
        visit(queue.pop()!).then(() => { active--; pump(); }, reject);
      }
      if (!active && !queue.length) resolve();
    };
    pump();
  });
}

export async function directorySize(path: string): Promise<number> {
  let total = 0;
  await walk(path, null, () => null, (_, bytes) => { total += bytes; });
  return total;
}

type Category = 'cache' | 'siteData' | 'downloads' | 'other';
type Place = Category | 'profile' | 'browser' | 'partitions' | 'partition';

function place(parent: Place, name: string, directory: boolean): Place {
  const cache = directory && CACHE_DIRS.includes(name);
  if (parent === 'profile') return directory && name === 'browser' ? 'browser' : directory && name === 'downloads' ? 'downloads' : 'other';
  if (parent === 'browser') return directory && name === 'Partitions' ? 'partitions' : cache ? 'cache' : SITE_DATA.test(name) ? 'siteData' : 'other';
  if (parent === 'partitions') return directory ? 'partition' : 'other';
  if (parent === 'partition') return cache ? 'cache' : 'siteData';
  return parent;
}

export async function measureProfile(id: string, profileDir: string): Promise<ProfileStorage> {
  const sums: Record<Category, number> = { cache: 0, siteData: 0, downloads: 0, other: 0 };
  // Only files are summed, and a file is always tagged with a category.
  // The folder itself may be a link the user made to another disk; links inside it are not followed.
  const root = await realpath(profileDir).catch(() => profileDir);
  await walk<Place>(root, 'profile', place, (tag, bytes) => { sums[tag as Category] += bytes; });
  return { id, total: sums.cache + sums.siteData + sums.downloads + sums.other, ...sums };
}

function webOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Chromium's database identifier, `scheme_host_port`: port 0 is the default one, IPv6 colons are written as `_`. */
function identifierOrigin(name: string): string | undefined {
  const match = /^(https?)_(.+)_(\d+)$/.exec(name.replace(/\.indexeddb\.(leveldb|blob)$/, ''));
  if (!match) return undefined;
  const [, scheme, host, port] = match;
  const address = host.startsWith('[') ? host.replaceAll('_', ':') : host;
  return webOrigin(`${scheme}://${address}${port === '0' ? '' : `:${Number(port)}`}`);
}

/** The origin in a CacheStorageIndex protobuf: storage_key (field 3), or the older origin (field 2). */
function indexOrigin(data: Buffer): string | undefined {
  let at = 0;
  const varint = (): number => {
    let value = 0;
    for (let scale = 1; at < data.length; scale *= 128) {
      const byte = data[at++];
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
    }
    return NaN;
  };
  const fields = new Map<number, string>();
  while (at < data.length) {
    const tag = varint();
    const wire = tag % 8;
    if (wire === 0) varint();
    else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 2) {
      const length = varint();
      if (!(length <= data.length - at)) return undefined;
      const field = Math.floor(tag / 8);
      if (field === 2 || field === 3) fields.set(field, data.toString('utf8', at, at + length));
      at += length;
    } else return undefined;
  }
  // A partitioned StorageKey is `<origin>/^0<top-level site>`; the data is the first one's.
  const key = fields.get(3) ?? fields.get(2);
  return key === undefined ? undefined : webOrigin(key.split('^')[0]);
}

async function cacheOrigin(dir: string): Promise<string | undefined> {
  const file = join(dir, 'index.txt');
  const info = await stat(file);
  if (!info?.isFile() || info.size > MAX_INDEX_BYTES) return undefined;
  const data = await readFile(file).catch(gone);
  return data && indexOrigin(data);
}

/** Best effort: storage whose owner is not named on disk (cookies, local storage, scripts) is left out. */
export async function measureSites(profileDir: string): Promise<SiteStorage[]> {
  const session = await realDir(profileDir, 'browser', 'Partitions', 'cave');
  if (!session) return [];
  const sizes = new Map<string, number>();
  const add = async (origin: string | undefined, path: string): Promise<void> => {
    if (origin) sizes.set(origin, (sizes.get(origin) ?? 0) + await directorySize(path));
  };
  for (const db of await subdirs(await realDir(session, 'IndexedDB'))) await add(identifierOrigin(db.name), db.path);
  for (const caches of await subdirs(await realDir(session, 'Service Worker', 'CacheStorage'))) await add(await cacheOrigin(caches.path), caches.path);
  // Third-party and named buckets are numbered; only a Cache Storage index inside says whose a bucket is.
  for (const bucket of await subdirs(await realDir(session, 'WebStorage'))) {
    const caches = await realDir(bucket.path, 'CacheStorage');
    if (!caches) continue;
    let origin = await cacheOrigin(caches);
    for (const inner of await subdirs(caches)) origin ??= await cacheOrigin(inner.path);
    await add(origin, bucket.path);
  }
  return [...sizes].filter(([, bytes]) => bytes > 0).map(([origin, bytes]) => ({ origin, bytes }))
    .sort((a, b) => b.bytes - a.bytes).slice(0, MAX_SITES);
}
