import { createHash } from 'node:crypto';
import { registrableDomain } from '../../shared/address-display.ts';
import type { Store } from './db.ts';

export const FAVICON_MAX_BYTES = 256 * 1024;
export const FAVICON_MAX_AGE = 30 * 86400_000;
export const FAVICON_CACHE_BYTES = 20 * 1024 * 1024;

function webUrl(url: string): URL | null {
  const parsed = URL.parse(url);
  return parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed : null;
}

export function faviconOrigin(url: string): string | null {
  return webUrl(url)?.origin ?? null;
}

function faviconPage(url: string) {
  const parsed = webUrl(url);
  if (!parsed) return null;
  const { origin } = parsed;
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  return { origin, path, url: origin + path };
}

export function faviconPageKey(url: string): string | null { return faviconPage(url)?.url ?? null; }

export function faviconType(type: string): boolean { return /^image\/(?:png|jpeg|gif|webp|ico|x-icon|vnd\.microsoft\.icon|avif|svg\+xml|bmp)(?:\s*;|\s*$)/i.test(type); }

const DELETE_ORPHANS = `
  DELETE FROM favicon_blobs
  WHERE NOT EXISTS (SELECT 1 FROM favicon_pages WHERE favicon_pages.hash=favicon_blobs.hash)
    AND NOT EXISTS (SELECT 1 FROM favicons WHERE favicons.hash=favicon_blobs.hash)
`;

export class Favicons {
  private store: Store;
  constructor(store: Store) { this.store = store; }

  get(url: string, now = Date.now()): string | null {
    const page = faviconPage(url);
    if (!page) return null;
    const cutoff = now - FAVICON_MAX_AGE;
    const row = this.store.prepare(`
      SELECT b.data FROM favicon_pages p JOIN favicon_blobs b ON b.hash=p.hash
      WHERE p.origin=? AND p.updated>? AND
        (p.path=? OR (p.path<>'/' AND substr(?,1,length(p.path)+1)=p.path || '/'))
      ORDER BY length(p.path) DESC LIMIT 1
    `).get(page.origin, cutoff, page.path, page.path)
      ?? this.store.prepare(`
        SELECT b.data FROM favicons f JOIN favicon_blobs b ON b.hash=f.hash
        WHERE f.origin=? AND f.updated>?
      `).get(page.origin, cutoff);
    return row ? `data:image/png;base64,${Buffer.from(row.data as Uint8Array).toString('base64')}` : null;
  }

  hasPage(url: string, now = Date.now()): boolean {
    const page = faviconPage(url);
    return !!page && !!this.store.prepare('SELECT 1 FROM favicon_pages WHERE url=? AND updated>?').get(page.url, now - FAVICON_MAX_AGE);
  }

  getForShortcut(url: string, now = Date.now()): string | null {
    const page = faviconPage(url);
    if (!page) return null;
    const exact = this.get(url, now);
    const { protocol, hostname, port } = new URL(page.origin);
    if (exact || port) return exact;
    const domain = registrableDomain(hostname);
    const www = `www.${domain}`;
    const alias = hostname === www ? domain : hostname === domain && domain.includes('.') && !/^[\d.]+$/.test(domain) ? www : null;
    const aliasIcon = alias ? this.get(`${protocol}//${alias}${page.path}`, now) : null;
    if (aliasIcon || protocol !== 'http:') return aliasIcon;
    return this.get(`https://${hostname}${page.path}`, now) ?? (alias ? this.get(`https://${alias}${page.path}`, now) : null);
  }

  put(url: string, data: Uint8Array, iconUrl = '', now = Date.now(), options?: { originOnly?: boolean }): void {
    const page = faviconPage(url);
    if (!page || !data.length || data.length > FAVICON_MAX_BYTES) return;
    const hash = createHash('sha256').update(data).digest('hex');
    const cutoff = now - FAVICON_MAX_AGE;
    this.transaction(() => {
      this.store.prepare('DELETE FROM favicon_pages WHERE updated<=?').run(cutoff);
      this.store.prepare('DELETE FROM favicons WHERE updated<=?').run(cutoff);
      this.store.prepare('INSERT INTO favicon_blobs VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET updated=excluded.updated').run(hash, data, now);
      if (!options?.originOnly) {
        this.store.prepare(`
          INSERT INTO favicon_pages VALUES(?,?,?,?,?,?)
          ON CONFLICT(url) DO UPDATE SET icon_url=excluded.icon_url,hash=excluded.hash,updated=excluded.updated
        `).run(page.url, page.origin, page.path, iconUrl, hash, now);
      }
      const rootFallback = iconUrl === '' || iconUrl === `${page.origin}/favicon.ico`;
      if (options?.originOnly || page.path === '/' || rootFallback) {
        this.store.prepare(`
          INSERT INTO favicons VALUES(?,?,?)
          ON CONFLICT(origin) DO UPDATE SET hash=excluded.hash,updated=excluded.updated WHERE ?
        `).run(page.origin, hash, now, options?.originOnly || page.path === '/' ? 1 : 0);
      }
      this.store.db.exec(DELETE_ORPHANS);
      this.store.prepare(`
        DELETE FROM favicon_blobs WHERE hash IN (
          SELECT hash FROM (
            SELECT hash,SUM(length(data)) OVER (ORDER BY updated DESC,hash) AS total FROM favicon_blobs
          ) WHERE total>?
        )
      `).run(FAVICON_CACHE_BYTES);
    });
  }

  clear(url?: string): void {
    if (url === undefined) {
      this.store.db.exec('DELETE FROM favicon_blobs');
      return;
    }
    const origin = faviconOrigin(url);
    if (!origin) return;
    this.transaction(() => {
      this.store.prepare('DELETE FROM favicon_pages WHERE origin=?').run(origin);
      this.store.prepare('DELETE FROM favicons WHERE origin=?').run(origin);
      this.store.db.exec(DELETE_ORPHANS);
    });
  }

  private transaction(work: () => void): void {
    this.store.db.exec('BEGIN');
    try {
      work();
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
  }
}
