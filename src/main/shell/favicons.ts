import { net, type Session, type WebContents } from 'electron';
import { EventEmitter } from 'node:events';
import { browserSession } from '../network.ts';
import { FAVICON_MAX_BYTES, faviconOrigin, faviconPageKey, faviconType, type Favicons } from '../store/favicons.ts';

const PNG_PREFIX = 'data:image/png;base64,';

function webIconUrl(url: string): boolean {
  if (!faviconOrigin(url)) return false;
  const { username, password } = new URL(url);
  return !username && !password;
}

// Runs in the sandboxed chrome, whose CSP allows only data: images. SVG in an image cannot
// execute scripts or load external resources, and only the resulting PNG leaves this renderer.
async function rasterizeIcon(source: string): Promise<string | null> {
  const image = new Image();
  // Wait for the resource, then let canvas decode it synchronously. Image.decode() can
  // wait on the compositor even though a detached icon does not need to be presented.
  const loaded = await new Promise<boolean>((resolve) => {
    const done = (ok: boolean) => { clearTimeout(timeout); resolve(ok); };
    const timeout = setTimeout(() => done(false), 2500);
    image.onload = () => done(true);
    image.onerror = () => done(false);
    image.src = source;
  });
  if (!loaded) return null;
  const { naturalWidth: width, naturalHeight: height } = image;
  if (!width || !height || width > 4096 || height > 4096) return null;

  const canvas = document.createElement('canvas');
  const size = 64;
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const scale = size / Math.max(width, height);
  const scaledWidth = width * scale;
  const scaledHeight = height * scale;
  context.drawImage(image, (size - scaledWidth) / 2, (size - scaledHeight) / 2, scaledWidth, scaledHeight);
  return canvas.toDataURL('image/png');
}

async function decodeIcon(chrome: WebContents, source: string): Promise<Buffer | null> {
  if (chrome.isDestroyed()) return null;
  const code = `(${rasterizeIcon.toString()})(${JSON.stringify(source)})`;
  const png: unknown = await chrome.executeJavaScript(code);
  if (typeof png !== 'string' || !png.startsWith(PNG_PREFIX)) return null;
  return Buffer.from(png.slice(PNG_PREFIX.length), 'base64');
}

function isAuthPage(url: string): boolean {
  const path = URL.parse(url)?.pathname ?? '';
  const decoded = path.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return /(?:^|\/)(?:log-?in|sign-?in|sso|oauth2?)(?:[\/._-]|$)/i.test(decoded);
}

export function mayAttributeRedirect(from: string, to: string): boolean {
  if (!webIconUrl(to) || isAuthPage(to)) return false;
  const a = URL.parse(from), b = URL.parse(to);
  if (!a || !b) return false;
  if (a.origin === b.origin) return true;
  if (a.port || b.port) return false;
  const sameOrWww = b.hostname === a.hostname || b.hostname === `www.${a.hostname}` || a.hostname === `www.${b.hostname}`;
  return sameOrWww && (b.protocol === a.protocol || (a.protocol === 'http:' && b.protocol === 'https:'));
}

type IconLink = { url: string; rel?: string; type?: string; sizes?: string };

function readIconLinks(root: ParentNode, base: string): IconLink[] {
  const links: IconLink[] = [];
  const baseHref = root.querySelector('base[href]')?.getAttribute('href');
  if (baseHref && URL.canParse(baseHref, base)) base = new URL(baseHref, base).href;
  for (const link of root.querySelectorAll('link[href][rel]')) {
    const rel = link.getAttribute('rel')?.toLowerCase().split(/\s+/).find(token =>
      ['icon', 'apple-touch-icon', 'apple-touch-icon-precomposed', 'mask-icon'].includes(token));
    if (links.length >= 64) break;
    const href = link.getAttribute('href');
    if (!rel || !href || href.length > 256 * 1024 || !URL.canParse(href, base)) continue;
    if (!link.matches('[media]') || matchMedia(link.getAttribute('media')!).matches) {
      links.push({ url: new URL(href, base).href, rel, type: link.getAttribute('type') ?? '', sizes: link.getAttribute('sizes') ?? '' });
    }
  }
  return links;
}

function shortcutHeadLinks(html: string, page: string, read: typeof readIconLinks): IconLink[] {
  // Template contents stay inert while the browser parses attributes and character references.
  const template = document.createElement('template');
  template.innerHTML = html;
  const head: Element[] = [];
  for (const element of template.content.children) {
    if (!/^(?:BASE|LINK|META|NOSCRIPT|SCRIPT|STYLE|TEMPLATE|TITLE)$/.test(element.tagName)) break;
    head.push(element);
  }
  template.content.replaceChildren(...head);
  return read(template.content, page);
}

function iconScore(icon: IconLink): number {
  const { url, rel, type, sizes } = icon;
  if (rel === 'mask-icon') return -1000;
  const path = URL.parse(url)?.pathname.toLowerCase() ?? '';
  if (type === 'image/svg+xml' || path.endsWith('.svg') || url.startsWith('data:image/svg+xml')) return 300;
  const size = Math.max(0, ...Array.from((sizes ?? '').matchAll(/(\d+)x(\d+)/gi), m => Math.min(Number(m[1]), Number(m[2]))));
  return Math.min(size, 128)
    + (rel?.startsWith('apple-touch-icon') ? 100 : 0)
    + (path.endsWith('.png') || type === 'image/png' ? 20 : 0)
    - (path.endsWith('.ico') ? 20 : 0);
}

type ResponseBody = { url: string; type: string; data: Buffer };
const HEAD_BYTES = 64 * 1024;

function fetchBody(ses: Session, url: string, kind: 'head' | 'icon', signal: AbortSignal, canBrowse: () => boolean, allowRedirect: (target: string) => boolean): Promise<ResponseBody | null> {
  const active = () => !signal.aborted && canBrowse();
  if (!active()) return Promise.resolve(null);
  return new Promise((resolve) => {
    const request = net.request({ url, session: ses, credentials: 'include', redirect: 'manual', cache: 'no-store', bypassCustomProtocolHandlers: true });
    const finish = (body: ResponseBody | null) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      resolve(body);
    };
    const stop = () => { finish(null); request.abort(); };
    const timeout = setTimeout(stop, 5000);
    signal.addEventListener('abort', stop, { once: true });
    let redirects = 0;
    let current = url;
    request.on('redirect', (_status, _method, target) => {
      if (active() && redirects++ < 5 && webIconUrl(target) && allowRedirect(target)) {
        current = target;
        request.followRedirect();
      } else stop();
    });
    request.on('error', () => finish(null));
    request.once('login', (_info, callback) => { callback(); stop(); });
    request.once('response', (response) => {
      response.on('error', () => finish(null));
      const type = String(response.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
      const generic = !type || type === 'application/octet-stream' || type === 'binary/octet-stream';
      const accepted = kind === 'head' ? type === 'text/html' || type === 'application/xhtml+xml' : generic || faviconType(type);
      if (!active() || response.statusCode < 200 || response.statusCode >= 300 || !accepted ||
          (kind === 'icon' && Number(response.headers['content-length']) > FAVICON_MAX_BYTES)) {
        stop();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const complete = () => finish(active() && size ? { url: current, type: generic ? 'image/png' : type, data: Buffer.concat(chunks) } : null);
      response.once('end', complete);
      response.on('data', (chunk: Buffer) => {
        if (!active()) { stop(); return; }
        if (kind === 'icon' && size + chunk.length > FAVICON_MAX_BYTES) { stop(); return; }
        const part = kind === 'head' ? chunk.subarray(0, HEAD_BYTES - size) : chunk;
        chunks.push(part);
        size += part.length;
        if (kind === 'head' && size >= HEAD_BYTES) {
          complete();
          request.abort();
        }
      });
    });
    request.end();
  });
}

type TabIconContext = { page: WebContents; active: () => boolean; cache: boolean };

// Share downloads in flight. Failed URLs can be fetched again on a later page load.
export class FaviconFetcher extends EventEmitter<{ stored: [] }> {
  private pending = new Map<string, Promise<string | null>>();
  private shortcuts = new Map<string, Promise<void>>();
  private controller = new AbortController();

  constructor(private cache: Favicons, private canBrowse: () => boolean) { super(); }
  get(page: string): string | null { return this.cache.get(page); }
  getForShortcut(page: string): string | null { return this.cache.getForShortcut(page); }

  cancelRequests(): void {
    this.controller.abort();
    this.controller = new AbortController();
    this.pending = new Map();
    this.shortcuts = new Map();
  }

  clear(url?: string): void {
    this.cancelRequests();
    this.cache.clear(url);
  }

  async load(page: string, urls: string[], chrome: WebContents, tab: TabIconContext): Promise<string | null> {
    if (!webIconUrl(page) || !this.canBrowse() || !tab.active()) return null;
    const signal = this.controller.signal;
    const code = `(${readIconLinks.toString()})(document.head || document, ${JSON.stringify(page)})`;
    const links: IconLink[] = await tab.page.executeJavaScriptInIsolatedWorld(31, [{ code }]).catch(() => []);
    const known = new Set(links.map(link => link.url));
    for (const url of urls.slice(0, 64)) if (!known.has(url)) links.push({ url });
    return this.resolve(page, page, links, chrome, signal, tab.active, tab.cache && !isAuthPage(page));
  }

  loadShortcut(page: string, chrome: WebContents): Promise<void> {
    if (!this.canBrowse() || !webIconUrl(page) || isAuthPage(page) || chrome.isDestroyed() || this.cache.hasPage(page)) return Promise.resolve();
    const key = faviconPageKey(page)!;
    const existing = this.shortcuts.get(key);
    if (existing) return existing;
    const pending = this.shortcuts;
    const task = this.discoverShortcut(page, chrome, this.controller.signal).catch(() => undefined).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  private async discoverShortcut(page: string, chrome: WebContents, signal: AbortSignal): Promise<void> {
    let unsafeRedirect = false;
    const response = await fetchBody(browserSession(), page, 'head', signal, this.canBrowse, target => {
      unsafeRedirect = !mayAttributeRedirect(page, target);
      return !unsafeRedirect;
    });
    if (unsafeRedirect || signal.aborted || !this.canBrowse() || chrome.isDestroyed()) return;
    let links: IconLink[] = [];
    if (response) {
      const html = response.data.toString('utf8').split(/<\/head\s*>|<body[\s>]/i, 1)[0];
      const code = `(${shortcutHeadLinks.toString()})(${JSON.stringify(html)}, ${JSON.stringify(response.url)}, ${readIconLinks.toString()})`;
      links = await chrome.executeJavaScript(code).catch(() => []);
    }
    await this.resolve(page, response?.url ?? page, links, chrome, signal, () => !this.cache.hasPage(page), true, true);
  }

  private async resolve(page: string, documentUrl: string, links: IconLink[], chrome: WebContents, signal: AbortSignal, current: () => boolean, cache: boolean, shortcutDiscovery = false): Promise<string | null> {
    const active = () => !signal.aborted && this.canBrowse() && !chrome.isDestroyed() && current();
    const fallback = `${new URL(documentUrl).origin}/favicon.ico`;
    const sorted = links.sort((a, b) => iconScore(b) - iconScore(a));
    const candidates = new Set(sorted.filter(link => link.rel !== 'mask-icon').map(link => link.url).filter(url => url !== fallback).slice(0, 16));
    candidates.add(fallback);
    for (const { url, rel } of sorted) {
      if (rel === 'mask-icon') candidates.add(url);
      if (candidates.size >= 18) break;
    }
    for (const url of candidates) {
      if (!active()) return null;
      const inline = url.length <= FAVICON_MAX_BYTES && /^data:(image\/[^;,]+)[;,]/i.exec(url);
      let source: string | null = null;
      if (inline && faviconType(inline[1])) source = url;
      else if (webIconUrl(url)) source = await this.download(url, signal);
      if (!source || !active()) continue;
      const data = await decodeIcon(chrome, source).catch(() => null);
      if (!active()) return null;
      if (data?.length) {
        if (cache) {
          const originOnly = shortcutDiscovery && url === fallback && !links.some(link => link.url === fallback);
          this.cache.put(page, data, inline ? 'data:' : url, Date.now(), originOnly ? { originOnly: true } : undefined);
          this.emit('stored');
        }
        return PNG_PREFIX + data.toString('base64');
      }
    }
    return null;
  }

  private download(url: string, signal: AbortSignal): Promise<string | null> {
    const existing = this.pending.get(url);
    if (existing) return existing;
    const pending = this.pending;
    const task = fetchBody(browserSession(), url, 'icon', signal, this.canBrowse, target => !isAuthPage(target))
      .then(body => body && `data:${body.type};base64,${body.data.toString('base64')}`)
      .catch(() => null)
      .finally(() => pending.delete(url));
    pending.set(url, task);
    return task;
  }
}
