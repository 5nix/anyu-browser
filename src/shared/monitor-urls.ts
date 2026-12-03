export const TRACE_PATH = '/cdn-cgi/trace';
export const DEFAULT_TRACE_URL = `https://www.cloudflare.com${TRACE_PATH}`;
export type MonitorPreset = { label: string; host: string; url: string };
const PRESET_ENTRIES: readonly [label: string, host: string][] = [
  ['ip.net.coffee', 'ip.net.coffee'],
  ['ChatGPT', 'chatgpt.com'],
  ['OpenAI', 'openai.com'],
  ['Claude', 'claude.ai'],
  ['Anthropic', 'anthropic.com'],
  ['Cursor', 'cursor.com'],
  ['Perplexity', 'perplexity.ai'],
  ['Grok', 'grok.com'],
  ['Poe', 'poe.com'],
  ['Midjourney', 'midjourney.com'],
  ['Discord', 'discord.com'],
  ['GitLab', 'gitlab.com'],
  ['npm', 'npmjs.org'],
  ['Notion', 'notion.so'],
  ['Canva', 'canva.com'],
  ['Medium', 'medium.com'],
  ['Cloudflare 1.1.1.1', '1.1.1.1'],
  ['Cloudflare DNS', 'cloudflare-dns.com'],
  ['Cloudflare ETH', 'www.cloudflare-eth.com'],
];
export const MONITOR_PRESETS: readonly MonitorPreset[] = PRESET_ENTRIES
  .map(([label, host]) => ({ label, host, url: `https://${host}${TRACE_PATH}` }));

export function monitorHttpsUrl(input: unknown): URL | null {
  if (typeof input !== 'string' || input.length > 2048) return null;
  const url = URL.parse(input.trim());
  return url?.protocol === 'https:' && !url.username && !url.password ? url : null;
}

export function monitorTraceSuggestion(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(value);
  const url = monitorHttpsUrl(hasScheme ? value : `https://${value}`);
  if (!url || (url.pathname === TRACE_PATH && hasScheme)) return null;
  return `${url.origin}${TRACE_PATH}`;
}

export function availableMonitorPresets(urls: string[]) {
  const added = new Set(urls.map(url => {
    const parsed = monitorHttpsUrl(url);
    return parsed ? `${parsed.origin}${parsed.pathname}` : url.trim();
  }));
  added.add(DEFAULT_TRACE_URL);
  return MONITOR_PRESETS.filter(preset => !added.has(preset.url));
}
