import { cave } from '../bridge.ts';
import type { ShellState } from '../../shared/ipc.ts';
import { t } from '../../shared/i18n/index.ts';
import { Icon, Surface } from '../ui/index.tsx';
import { DownloadActions, DownloadFileStatus, DownloadTime, useDownloadDateFormat } from '../download-row.tsx';
import { formatBytes } from '../ui/logic.ts';

const middle = (name: string) => { const i = name.lastIndexOf('.'); return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, '']; };

export function Downloads({ state, open }: { state: ShellState; open: boolean }) {
  const dateFormat = useDownloadDateFormat(state);
  return <Surface name="downloads" anchor={state.surface!.anchor} open={open} label={t('downloads')}>
    <div class="downloads-heading"><h2 class="card-title">{t('downloads')}</h2>{state.downloads.some(d => d.state !== 'progressing') && <button class="text-btn" onClick={() => state.downloads.filter(d => d.state !== 'progressing').forEach(d => void cave.downloadAction(d.id, 'remove'))}>{t('downloads_clear')}</button>}</div>
    {!state.downloads.length ? <div class="downloads-empty"><Icon name="download" /><span>{t('downloads_empty')}</span></div> :
      <ul class="download-list">{state.downloads.map(d => {
        const [base, ext] = middle(d.name);
        const fraction = d.total ? Math.min(1, d.received / d.total) : 0;
        const status = d.state === 'progressing'
          ? d.paused ? t('download_paused') : d.total ? `${Math.round(fraction * 100)}%` : ''
          : { completed: t('set.downloads.completed'), cancelled: t('set.downloads.cancelled'), interrupted: t('set.downloads.interrupted') }[d.state];
        return <li class="download-item" key={d.id}><Icon name="file" />
          <div class="download-detail">
            <div class="download-name" title={d.name}><span>{base}</span><span>{ext}</span></div>
            <div><small>{[formatBytes(d.received), status].filter(Boolean).join(' · ')}</small></div>
            <div><small><DownloadTime started={d.started} format={dateFormat} /></small></div>
            <DownloadFileStatus download={d} />
            {d.state === 'progressing' && <div class="download-progress" role="progressbar" aria-label={d.name} aria-valuenow={d.total ? Math.round(fraction * 100) : undefined}><div style={{ transform: `scaleX(${fraction})` }} /></div>}
          </div>
          <div class="download-actions"><DownloadActions download={d} /></div>
        </li>;
      })}</ul>}
  </Surface>;
}
