import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shortcutUrl } from '../../src/shared/shortcut.ts';
import { canBookmarkTab, canBookmarkUrl, isSubscriptionUrl, MAX_SUBSCRIPTION_URL_LENGTH, searchEngineName, searchUrl, selectedUrl, subscriptionFetchBlock, subscriptionUrlError, toUrl } from '../../src/shared/url.ts';

test('address bar input', () => {
  assert.equal(toUrl('example.com'), 'https://example.com');
  assert.equal(toUrl('  https://example.com/a?b  '), 'https://example.com/a?b');
  assert.equal(toUrl('localhost:8080/x'), 'http://localhost:8080/x');
  assert.equal(toUrl('what is a fox'), 'https://duckduckgo.com/?q=what%20is%20a%20fox');
  assert.equal(toUrl(''), 'about:blank');
  assert.equal(toUrl('javascript:alert(1)'), 'https://duckduckgo.com/?q=javascript%3Aalert(1)');
});

test('selected text uses the search template even when it is a URL', () => {
  assert.equal(searchUrl('https://example.com/a?b=1', { kind: 'bing' }), 'https://www.bing.com/search?q=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1');
  assert.equal(searchUrl('one\ntwo', { kind: 'google' }), 'https://www.google.com/search?q=one%0Atwo');
  assert.equal(searchUrl('🦊\uD800', { kind: 'bing' }), 'https://www.bing.com/search?q=%F0%9F%A6%8A%EF%BF%BD');
  const custom = { kind: 'custom', template: 'https://search.example.com/?term={query}' } as const;
  assert.equal(searchUrl('狐 & #%', custom), 'https://search.example.com/?term=%E7%8B%90%20%26%20%23%25');
  assert.equal(searchEngineName(custom), 'search.example.com');
  assert.equal(searchEngineName({ kind: 'google' }), 'Google');
  assert.equal(searchEngineName({ kind: 'custom', template: 'invalid' }), 'DuckDuckGo');
});

test('plain-text selections recognize HTTP links and bare domains', () => {
  for (const [input, expected] of [
    ['\n https://example.com/a?b=1 \n', 'https://example.com/a?b=1'],
    ['http://localhost:8080/path', 'http://localhost:8080/path'],
    ['example.com/path', 'https://example.com/path'],
    ['example.co.uk:8443/path', 'https://example.co.uk:8443/path'],
    ['foo.bar/path', 'https://foo.bar/path'],
    ['127.0.0.1:8080/path', 'https://127.0.0.1:8080/path'],
    ['[::1]:8080', 'https://[::1]:8080'],
  ]) assert.equal(selectedUrl(input), expected, input);
  for (const input of [
    '', 'v1.2', 'file.ts', 'foo.invalid', 'foo..com', '-foo.com', 'co.uk',
    'example.com\n/path', 'example.com\nmore text', 'https://example.com/word word',
    'about:blank', 'data:text/plain,x', 'blob:https://example.com/id', 'javascript:alert(1)',
    'ftp://example.com', 'https://', 'https:///example.com', 'example.com:65536', '127.1',
    'https://example.com/' + 'a'.repeat(2048),
  ]) assert.equal(selectedUrl(input), null, input);
});

 test('search templates encode input', () => {
  assert.equal(toUrl('red fox', { kind: 'duckduckgo' }), 'https://duckduckgo.com/?q=red%20fox');
  assert.equal(toUrl('red fox', { kind: 'google' }), 'https://www.google.com/search?q=red%20fox');
  assert.equal(toUrl('red fox', { kind: 'bing' }), 'https://www.bing.com/search?q=red%20fox');
  assert.equal(toUrl('red fox', { kind: 'custom', template: 'https://example.net/search?q={query}' }), 'https://example.net/search?q=red%20fox');
  assert.equal(toUrl('red fox', { kind: 'custom', template: 'https://example.org/search?q={query}' }), 'https://example.org/search?q=red%20fox');
  assert.equal(toUrl('狐 & #% ', { kind: 'custom', template: 'https://example.com/?q={query}' }), 'https://example.com/?q=%E7%8B%90%20%26%20%23%25');
  for (const input of ['about:blank', 'data:text/plain,x', 'blob:https://example.com/id', 'http://example.com']) assert.equal(toUrl(input), input);
});


test('shortcut URLs normalize URL input without searching', () => {
  for (const [input, expected] of [
    ['example.net', 'https://example.net/'], ['example.net/path', 'https://example.net/path'],
    ['localhost:3000', 'http://localhost:3000/'], ['192.168.1.1', 'http://192.168.1.1/'],
    ['[::1]:3000', 'http://[::1]:3000/'], [' https://example.com ', 'https://example.com/'],
  ]) assert.equal(shortcutUrl(input), expected);
  for (const input of ['', 'not a url', 'javascript:alert(1)', 'file:///tmp/home.html', 'data:text/html,x', '999.999.999.999', 'https://']) assert.equal(shortcutUrl(input), null);
});

test('bookmark eligibility only includes live http and https web tabs', () => {
  assert.equal(canBookmarkUrl('https://example.com/'), true);
  assert.equal(canBookmarkUrl('http://localhost:3000/a'), true);
  for (const url of ['', 'about:blank', 'data:text/plain,hi', 'blob:https://example.com/1', 'file:///tmp/a']) {
    assert.equal(canBookmarkUrl(url), false);
  }
  const base = { kind: 'web', url: 'https://example.com/', crashed: false, error: null };
  assert.equal(canBookmarkTab(base), true);
  assert.equal(canBookmarkTab({ ...base, url: 'http://example.com/' }), true);
  assert.equal(canBookmarkTab({ ...base, url: 'about:blank' }), false);
  assert.equal(canBookmarkTab({ ...base, url: 'data:text/html,hi' }), false);
  assert.equal(canBookmarkTab({ ...base, crashed: true }), false);
  assert.equal(canBookmarkTab({ ...base, error: { kind: 'network', code: 'ERR_FAILED' } }), false);
  assert.equal(canBookmarkTab({ ...base, kind: 'settings', url: '' }), false);
  assert.equal(canBookmarkTab({ ...base, kind: 'bookmarks', url: '' }), false);
  assert.equal(canBookmarkTab({ ...base, kind: 'history', url: '' }), false);
  assert.equal(canBookmarkTab(undefined), false);
});

test('subscription URL validation and fetch gating match backend rules', () => {
  assert.equal(subscriptionUrlError(''), 'empty');
  assert.equal(subscriptionUrlError('   '), 'empty');
  assert.equal(subscriptionUrlError('example.com/sub.yaml'), 'invalidUrl');
  assert.equal(subscriptionUrlError('ftp://example.com/sub.yaml'), 'invalidUrl');
  assert.equal(subscriptionUrlError('https://'), 'invalidUrl');
  assert.equal(subscriptionUrlError('https://' + 'a'.repeat(MAX_SUBSCRIPTION_URL_LENGTH)), 'tooLong');
  assert.equal(isSubscriptionUrl('  https://example.com/sub.yaml  '), true);
  assert.equal(isSubscriptionUrl('http://127.0.0.1:8080/sub.yaml'), true);
  assert.equal(subscriptionFetchBlock('https://example.com/sub.yaml', 'direct', false), null);
  assert.equal(subscriptionFetchBlock('https://example.com/sub.yaml', 'proxy', false), 'needsOpenGate');
  assert.equal(subscriptionFetchBlock('https://example.com/sub.yaml', 'proxy', true), null);
});

