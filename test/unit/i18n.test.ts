import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zh } from '../../src/shared/i18n/zh.ts';
import { en } from '../../src/shared/i18n/en.ts';
import { coreZh } from '../../src/shared/i18n/core.zh.ts';
import { coreEn } from '../../src/shared/i18n/core.en.ts';
import { formatDate, formatTime, historyDay, setLocale, systemLocale, t } from '../../src/shared/i18n/index.ts';

test('translation dictionaries have matching keys and placeholders', () => {
  const params = (s: string) => [...s.matchAll(/\{([^{}]+)\}/g)].map(m => m[1]).sort();
  for (const [a, b] of [[en, zh], [coreEn, coreZh]] as const) {
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
    for (const key of Object.keys(b)) assert.deepEqual(params(a[key as keyof typeof a]), params(b[key as keyof typeof b]), key);
  }
});
test('locale selection and interpolation', () => {
  assert.equal(systemLocale('zh-Hant-TW'), 'zh');
  assert.equal(systemLocale('en-US'), 'en');
  setLocale('zh'); assert.equal(t('clearSiteTitle', { host: 'example.com' }), '清除 example.com 的网站数据？');
  setLocale('en'); assert.equal(t('clearSiteTitle', { host: 'example.com' }), 'Clear site data for example.com?');
  assert.equal(t('clearSiteTitle'), 'Clear site data for {host}?');
  setLocale('zh');
});

test('gate view follows locale changes without changing its facts', async () => {
  const { initialGate, viewGate } = await import('../../src/main/gate.ts');
  const facts = { ...initialGate('QM'), core: 'up' as const, hasNode: true, check: { status: 'done' as const, result: { ok: true as const, egress: { node: 'n', ip: '1.2.3.4', country: 'QM' } } } };
  try {
    setLocale('zh'); assert.equal(viewGate(facts).reason, '出口 QM 与配置一致');
    setLocale('en'); assert.equal(viewGate(facts).reason, 'Exit country QM matches the configuration');
    setLocale('zh'); assert.equal(viewGate(facts).reason, '出口 QM 与配置一致');
  } finally { setLocale('zh'); }
});

test('date and time formatters respect explicit system timezone across midnight', () => {
  // 2026-12-03T01:30:00Z is Dec 3 09:30 in Asia/Shanghai, but Dec 2 20:30 in America/New_York.
  const visit = new Date('2026-12-03T01:30:00Z');
  const now = new Date('2026-12-03T06:00:00Z'); // Dec 3 14:00 in Shanghai, Dec 3 01:00 in New York.
  try {
    setLocale('en');
    assert.equal(historyDay(visit, now, 'Asia/Shanghai'), 'Today');
    assert.equal(historyDay(visit, now, 'America/New_York'), 'Yesterday');
    assert.equal(formatTime(visit, 'Asia/Shanghai', true), '09:30');
    assert.equal(formatTime(visit, 'America/New_York', true), '20:30');
    assert.equal(formatDate(visit, 'Asia/Shanghai'), 'Dec 3, 2026');
    assert.equal(formatDate(visit, 'America/New_York'), 'Dec 2, 2026');
  } finally { setLocale('zh'); }
});
