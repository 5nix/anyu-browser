import { parse } from 'tldts';
import type { SearchEngine, SearchPresetId } from './ipc.ts';

export const SEARCH_PRESETS: readonly { id: SearchPresetId; label: string; template: string }[] = [
  { id: 'duckduckgo', label: 'DuckDuckGo', template: 'https://duckduckgo.com/?q={query}' },
  { id: 'google', label: 'Google', template: 'https://www.google.com/search?q={query}' },
  { id: 'bing', label: 'Bing', template: 'https://www.bing.com/search?q={query}' },
];

const PRESET_TEMPLATES = new Map<SearchPresetId, string>(SEARCH_PRESETS.map((preset) => [preset.id, preset.template]));

export const DEFAULT_SEARCH_ENGINE: SearchEngine = { kind: 'duckduckgo' };

export function isSearchEngine(value: unknown): value is SearchEngine {
  if (!value || typeof value !== 'object') return false;
  const engine = value as Record<string, unknown>;
  if (typeof engine.kind === 'string' && PRESET_TEMPLATES.has(engine.kind as SearchPresetId)) return true;
  if (engine.kind !== 'custom' || typeof engine.template !== 'string' || engine.template.length > 2048) return false;
  if (engine.template.split('{query}').length !== 2) return false;
  try {
    const url = new URL(engine.template.replace('{query}', 'test'));
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

/** URL-like input without the address bar's search fallback. */
export function inputUrl(input: string): string | null {
  const s = input.trim();
  if (/^(https?|about|data|blob):/i.test(s)) return s;
  if (!/^(localhost|[\w-]+(\.[\w-]+)+|\[[0-9a-f:]+\])(:\d+)?([/?#]\S*)?$/i.test(s) || /\s/.test(s)) return null;
  const host = s.match(/^(localhost|\[[0-9a-f:]+\]|[^:/?#]+)/i)![0];
  const local = /^localhost$/i.test(host) || /^\[/.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host);
  return `${local ? 'http' : 'https'}://${s}`;
}

/** Address bar input to URL: URLs and bare hostnames load, anything else is a search. */
export function toUrl(input: string, search: SearchEngine = DEFAULT_SEARCH_ENGINE): string {
  const s = input.trim();
  if (!s) return 'about:blank';
  return inputUrl(s) ?? searchUrl(s, search);
}

export function searchUrl(query: string, search: SearchEngine): string {
  const engine = isSearchEngine(search) ? search : DEFAULT_SEARCH_ENGINE;
  const template = engine.kind === 'custom'
    ? engine.template
    : (PRESET_TEMPLATES.get(engine.kind) ?? SEARCH_PRESETS[0].template);
  const text = query.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  return template.replace('{query}', encodeURIComponent(text));
}

export function searchEngineName(search: SearchEngine): string {
  if (search.kind === 'custom' && isSearchEngine(search)) {
    return new URL(search.template.replace('{query}', 'test')).hostname;
  }
  return SEARCH_PRESETS.find(preset => preset.id === search.kind)?.label ?? SEARCH_PRESETS[0].label;
}

/** A plain-text selection needs a stronger URL signal than address bar input. */
export function selectedUrl(text: string): string | null {
  const value = text.trim();
  if (!value || value.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(value)) return null;
  if (/^https?:\/\//i.test(value)) return /^https?:\/\/[^/?#]/i.test(value) && URL.canParse(value) ? value : null;

  const host = /^([\p{L}\p{N}\p{M}.-]+|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#]|$)/iu.exec(value)?.[1];
  if (!host) return null;
  const candidate = `https://${value}`;
  const url = URL.parse(candidate);
  if (!url) return null;
  if (url.hostname === 'localhost' || url.hostname.startsWith('[')) return candidate;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) return host === url.hostname ? candidate : null;
  if (url.hostname.startsWith('.')) return null;
  const { domain, isIcann } = parse(url.hostname);
  return domain && isIcann ? candidate : null;
}

export function canBookmarkUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function canBookmarkTab(tab: { kind: string; url: string; crashed: boolean; error: unknown } | null | undefined): boolean {
  return !!tab && tab.kind === 'web' && !tab.crashed && !tab.error && canBookmarkUrl(tab.url);
}

export const MAX_SUBSCRIPTION_URL_LENGTH = 2048;

export type SubscriptionBlockReason = 'empty' | 'tooLong' | 'invalidUrl' | 'needsOpenGate';

export function subscriptionUrlError(value: string): 'empty' | 'tooLong' | 'invalidUrl' | null {
  const url = value.trim();
  if (!url) return 'empty';
  if (url.length > MAX_SUBSCRIPTION_URL_LENGTH) return 'tooLong';
  if (!URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol)) return 'invalidUrl';
  return null;
}

export function isSubscriptionUrl(value: string): boolean {
  return subscriptionUrlError(value) === null;
}

export function subscriptionFetchBlock(
  url: string,
  via: 'direct' | 'proxy',
  gateOpen: boolean,
): SubscriptionBlockReason | null {
  const urlErr = subscriptionUrlError(url);
  if (urlErr) return urlErr;
  if (via === 'proxy' && !gateOpen) return 'needsOpenGate';
  return null;
}

