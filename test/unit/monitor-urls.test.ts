import { test } from 'node:test';
import assert from 'node:assert/strict';
import { availableMonitorPresets, DEFAULT_TRACE_URL, monitorHttpsUrl, monitorTraceSuggestion, TRACE_PATH } from '../../src/shared/monitor-urls.ts';

test('monitor input suggests the standard path and supports custom HTTPS traces', () => {
  const standard = 'https://example.com/cdn-cgi/trace';
  assert.equal(monitorTraceSuggestion(' example.com '), standard);
  assert.equal(monitorTraceSuggestion('https://example.com'), standard);
  assert.equal(monitorTraceSuggestion('https://example.com/page?q=1'), standard);
  assert.equal(monitorTraceSuggestion('example.com/cdn-cgi/trace'), standard);
  assert.equal(monitorTraceSuggestion(standard), null);
  assert.equal(monitorHttpsUrl('https://example.com/custom')?.pathname, '/custom');
  assert.equal(monitorHttpsUrl('http://example.com/custom'), null);
  assert.equal(monitorTraceSuggestion('http://example.com/custom'), null);
  assert.equal(monitorTraceSuggestion(''), null);
});

test('quick-add excludes configured and built-in trace endpoints', () => {
  const presets = availableMonitorPresets(['https://DISCORD.COM:443/cdn-cgi/trace?x=1', DEFAULT_TRACE_URL]);
  assert.ok(presets.length > 0);
  assert.ok(presets.every(({ url, host }) => url === `https://${host}${TRACE_PATH}`));
  assert.ok(presets.every(({ url }) => url !== DEFAULT_TRACE_URL && url !== 'https://discord.com/cdn-cgi/trace'));
});
