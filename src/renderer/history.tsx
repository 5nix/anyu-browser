import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { HistoryRow } from '../shared/ipc.ts';
import { formatTime, historyDay, t } from '../shared/i18n/index.ts';
import { cave } from './bridge.ts';
import { Icon, useCave } from './ui/index.tsx';
import { Empty, Notice, Page, Row } from './ui/page.tsx';

const PAGE = 50;

function History() {
  const state = useCave();
  /** null until the first answer: nothing is claimed about a list that has not been read. */
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [query, setQuery] = useState('');
  /** The query the rows answer, which can be behind the one being typed. */
  const [answered, setAnswered] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const [failed, setFailed] = useState<'load' | 'delete' | null>(null);
  const sequence = useRef(0);
  const search = useRef<HTMLInputElement>(null);
  const load = async (text: string, before: number | null = null) => {
    const id = ++sequence.current;
    try {
      const next = await cave.historyList(text, before, PAGE);
      if (id !== sequence.current) return;
      setRows(old => before === null ? next : [...old ?? [], ...next]);
      setAnswered(text); setMore(next.length === PAGE); setFailed(null);
    } catch { if (id === sequence.current) setFailed('load'); }
  };
  useEffect(() => { if (state?.tabs.find(tab => tab.id === state.active)?.kind === 'history') { setSelected([]); void load(query); } return () => { sequence.current++; }; }, [state?.active, query]);
  const remove = async (urls: string[]) => {
    try { for (let i = 0; i < urls.length; i += 100) await cave.historyDelete(urls.slice(i, i + 100)); } catch { setFailed('delete'); return; }
    setSelected([]); await load(query);
  };
  const deselect = () => { setSelected([]); requestAnimationFrame(() => search.current?.focus()); };
  useEffect(() => {
    if (!selected.length) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') deselect(); };
    addEventListener('keydown', key); return () => removeEventListener('keydown', key);
  }, [selected.length > 0]);
  if (!state) return null;
  const now = new Date(), days: { label: string; rows: HistoryRow[] }[] = [];
  for (const row of rows ?? []) {
    const label = historyDay(new Date(row.lastVisit), now, state.systemTimezone);
    if (days.at(-1)?.label === label) days.at(-1)!.rows.push(row); else days.push({ label, rows: [row] });
  }
  const retry = <button class="btn" onClick={() => void load(query)}>{t('error_retry')}</button>;
  return <Page title={t('command_history_open')} class={state.clock24Hour ? '' : 'clock12'}>
    {(!!rows?.length || !!query || !!answered) && <div class="toolbar">{selected.length
      ? <><span role="status">{t('history_selected', { count: selected.length })}</span><button class="btn" onClick={deselect}>{t('cancel')}</button><button class="btn danger" onClick={() => void remove(selected)}>{t('history_delete')}</button></>
      : <input ref={search} type="search" value={query} maxLength={256} placeholder={t('history_search')} aria-label={t('history_search')} onInput={e => setQuery(e.currentTarget.value)} />}</div>}
    {failed && rows && <Notice tone="danger" sticky onClose={() => setFailed(null)} actions={failed === 'load' && retry}>{t(failed === 'load' ? 'history_failed' : 'bookmarks_error')}</Notice>}
    {!rows && failed && <Empty icon="triangle-alert" title={t('history_failed')}>{retry}</Empty>}
    {rows && !rows.length && (answered ? <Empty icon="search" title={t('history_noMatch', { query: answered })} /> : <Empty icon="history" title={t('history_empty')} hint={t('history_emptyHint')} />)}
    {days.map(day => <section key={day.label}><h2 class="day">{day.label}</h2>{day.rows.map(row => {
      const name = row.title || row.url, date = new Date(row.lastVisit), picked = selected.includes(row.url);
      return <Row key={`${row.url}:${row.lastVisit}`} class={picked ? 'picked' : ''} title={name} hint={row.url} onOpen={() => void cave.newTab(row.url)}
        before={<input type="checkbox" aria-label={`${t('history_select')}: ${name}`} checked={picked} onChange={e => setSelected(old => e.currentTarget.checked ? [...old, row.url] : old.filter(url => url !== row.url))} />}
        lead={<><time>{formatTime(date, state.systemTimezone, state.clock24Hour)}</time>{row.favicon ? <img class="row-favicon" src={row.favicon} alt="" /> : <Icon name="globe" />}</>}>
        <span class="row-actions"><button class="icon-btn sm" title={t('history_delete')} aria-label={`${t('history_delete')}: ${name}`} onClick={() => void remove([row.url])}><Icon name="x" /></button></span>
      </Row>;
    })}</section>)}
    {more && <button class="btn more" onClick={() => void load(query, rows![rows!.length - 1].lastVisit)}>{t('history_more')}</button>}
  </Page>;
}
render(<History />, document.body);
