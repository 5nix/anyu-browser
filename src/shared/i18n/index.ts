import { zh } from './zh.ts';
import { en } from './en.ts';

export type Locale = 'zh' | 'en';
export type LocalePreference = Locale | 'system';
export type TranslationKey = keyof typeof zh;
let locale: Locale = 'zh';

export function setLocale(value: Locale): void { locale = value; }
export function systemLocale(tag: string): Locale { return /^zh/i.test(tag) ? 'zh' : 'en'; }
export function t(key: TranslationKey, params: Record<string, string | number> = {}): string {
  return (locale === 'zh' ? zh : en)[key].replace(/\{([^{}]+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match);
}

function calendarDay(date: Date, timeZone?: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const part = (type: string) => Number(parts.find(p => p.type === type)?.value ?? 0);
  return Date.UTC(part('year'), part('month') - 1, part('day'));
}

export function historyDay(date: Date, now = new Date(), timeZone?: string): string {
  const difference = (calendarDay(now, timeZone) - calendarDay(date, timeZone)) / 86400000;
  if (difference === 0) return t('history_today');
  if (difference === 1) return t('history_yesterday');
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', { timeZone, year: 'numeric', month: 'long', day: 'numeric' }).format(date);
}

export function formatDate(date: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', { timeZone, year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

export function formatTime(date: Date, timeZone?: string, clock24Hour = true): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: clock24Hour ? 'h23' : 'h12' }).format(date);
}
