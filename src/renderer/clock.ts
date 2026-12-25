import { useEffect, useState } from 'preact/hooks';
import type { Locale } from '../shared/i18n/index.ts';

export function useMinute(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const time = Date.now();
      setNow(new Date(time));
      timer = setTimeout(tick, 60000 - time % 60000);
    };
    tick();
    return () => clearTimeout(timer);
  }, []);
  return now;
}

/** Whether two time zones read the same on the clock right now; an empty name is this process's own zone. */
export function sameClock(now: Date, a: string, b: string): boolean {
  const offset = (timeZone: string) => new Intl.DateTimeFormat('en-US', { timeZone: timeZone || undefined, timeZoneName: 'longOffset' }).formatToParts(now).find(p => p.type === 'timeZoneName')?.value;
  return offset(a) === offset(b);
}

export function clockTime(now: Date, locale: Locale, timezone: string, clock24Hour: boolean): string {
  const options: Intl.DateTimeFormatOptions = { timeZone: timezone || undefined, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: clock24Hour ? 'h23' : 'h12' };
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', options).format(now);
}
