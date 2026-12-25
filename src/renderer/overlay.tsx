import type * as preact from 'preact';
import { t } from '../shared/i18n/index.ts';
import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AddressQueryResult, ShellState, SurfaceName } from '../shared/ipc.ts';
import { cave, platformClass } from './bridge.ts';
import { status } from './gate.ts';
import { gateReason } from '../shared/gate-conditions.ts';
import { clockTime, sameClock, useMinute } from './clock.ts';
import { ConditionList, gateStatus } from './gate-status.tsx';
import { SiteInfo } from './surfaces/site-info.tsx';
import { BookmarkEdit } from './surfaces/bookmark-edit.tsx';
import { Downloads } from './surfaces/downloads.tsx';
import { Suggestions } from './surfaces/suggestions.tsx';
import { HttpAuthPrompt } from './surfaces/http-auth.tsx';
import { PermissionPrompt } from './surfaces/permission.tsx';
import { ContextMenu } from './surfaces/context-menu.tsx';
import { Icon, Surface, useCave, setSurfaceViewport } from './ui/index.tsx';
import { Actions } from './ui/page.tsx';
import { Avatar } from './avatar.tsx';

function Status({ state, open }: { state: ShellState; open: boolean }) {
  // Pausing stops the core on purpose, and the gate view keeps no node; the selected node is in the profile.
  const [facts, setFacts] = useState<{ selectedNode?: string; country?: string }>({});
  const [busy, setBusy] = useState(false);
  const now = useMinute();
  useEffect(() => { let live = true; cave.panelData().then(d => { if (live) setFacts({ selectedNode: d.profile.proxy.selected?.node || undefined, country: d.profile.egressCountry }); }, () => {}); return () => { live = false; }; }, [state.gate.state, state.gate.paused, state.gate.egress?.node]);
  const { st, rows, title } = gateStatus(state, facts);
  const reason = gateReason(state.gate);
  const failed = reason === 'checkFailed' || reason === 'mismatch';
  const phase = st === 'checking' ? 'checking' : st === 'open' ? 'open' : failed ? 'failed' : 'unchecked';
  const cardRows = rows.map(row => row.id === 'node' && st !== 'open' ? { ...row, condition: 'unknown' as const } : row.id === 'exit' && st === 'checking' ? { ...row, condition: 'running' as const } : row.id === 'exit' && failed && !state.gate.egress ? { ...row, value: t('statusCard.failed'), condition: 'failed' as const } : row);
  const toggle = () => { setBusy(true); void (st === 'paused' ? cave.resume() : cave.pause()).finally(() => setBusy(false)); };
  const others = state.profiles.filter(p => !p.current);
  const clock = (label: string, zone: string) => <><dt><span>{label}</span><small title={zone}>{zone}</small></dt><dd>{clockTime(now, state.locale, zone, state.clock24Hour)}</dd></>;
  const zone = state.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  return <Surface name="status" anchor={state.surface!.anchor} open={open} label={state.currentProfile.name}>
    <div class={`status-heading ${phase}`}>
      <Avatar name={state.currentProfile.name} accent={state.currentProfile.accent} big />
      <div class="label"><b class="card-title" title={state.currentProfile.name}>{state.currentProfile.name}</b>
        <span class="status-line"><span class="dot" />{st === 'closed' ? t('statusCard.blocked') : title}</span>
        {st !== 'open' && st !== 'paused' && <div class="status-reason" id="detail"><span>{state.gate.reason}</span><button id="restart" class="btn primary" disabled={st === 'checking'} onClick={() => cave.restartAndCheck()}><Icon name={st === 'checking' ? 'loader-circle' : 'refresh-cw'} className={st === 'checking' ? 'spin' : undefined} />{t(st === 'checking' ? 'statusCard.checking' : failed ? 'statusCard.recheck' : 'welcome.checkExit')}</button></div>}</div>
    </div>
    <ConditionList st={st} rows={cardRows} switchControl={{ busy, toggle }} />
    <dl class="status-clock">{clock(t('statusCard.environmentTime'), zone)}{!sameClock(now, zone, state.systemTimezone) && clock(t('statusCard.localTime'), state.systemTimezone)}</dl>
    {others.length > 0 && <ul class="profiles-list">{others.map(p => <li key={p.id} class="profile-item">
      <Avatar name={p.name} accent={p.accent} />
      <div class="profile-meta">
        <div class="profile-name-row"><b title={p.name}>{p.name}</b>{p.running && <span class="profile-badge running">{t('profiles_running')}</span>}</div>
        <small>{p.egressCountry ? `${t('egress', { country: p.egressCountry })} · ${p.timezone}` : `${t('profiles_unconfigured')} · ${p.timezone}`}</small>
      </div>
      <div class="profile-item-actions">
        <button class="icon-btn" title={t('profiles_openSideBySide')} aria-label={t('profiles_openSideBySide')} onClick={() => { void cave.launchProfile(p.id); void cave.closeSurface(); }}><Icon name="app-window" /></button>
        <button class="btn" onClick={() => void cave.switchProfile(p.id)}>{t('profiles_switch')}</button>
      </div>
    </li>)}</ul>}
    <p id="notice" hidden={!state.notice} title={state.notice ?? ''}>{state.notice ?? ''}</p>
    <div class="status-actions"><button class="btn" onClick={() => cave.openSettings('nodes')}><Icon name="swap" />{t('set.conditions.changeNode')}</button><button id="open-settings" class="btn" onClick={() => cave.openSettings('env')}><Icon name="layers" />{t('profiles_manage')}</button></div>
  </Surface>;
}

function RestoreSession({ state, open }: { state: ShellState; open: boolean }) {
  return <Surface name="restoreSession" anchor={state.surface!.anchor} placement="center" open={open} label={t('session_offer')}>
    <h2 class="card-title">{t('session_offer')}</h2>
    <Actions primary={<button class="btn primary" onClick={() => cave.restoreSession()}>{t('session_restore')}</button>}><button class="btn" onClick={() => cave.discardSession()}>{t('session_discard')}</button></Actions>
  </Surface>;
}

const surfaces: Record<SurfaceName, (props: { state: ShellState; open: boolean }) => preact.ComponentChildren> = { siteInfo: SiteInfo, bookmarkEdit: BookmarkEdit, downloads: Downloads, status: Status, menu: ContextMenu, contextMenu: ContextMenu, suggestions: Suggestions, permission: PermissionPrompt, httpAuth: HttpAuthPrompt, restoreSession: RestoreSession };
function App() {
  const state = useCave();
  const [results, setResults] = useState<(AddressQueryResult & { active: number }) | null>(null);
  useLayoutEffect(() => { cave.on('addressResults', r => setResults(previous => previous?.session === r.session && previous.sequence > r.sequence ? previous : r)); }, []);
  const last = useRef<ShellState | null>(null);
  const current = useRef(state);
  current.current = state;
  if (state?.surface) last.current = state;
  useEffect(() => {
    const pointer = (e: MouseEvent) => { if (['permission', 'httpAuth', 'restoreSession'].includes(current.current?.surface?.name ?? '') && !(e.target as Element).closest('[data-surface]')) void cave.closeSurface(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && current.current?.surface?.name !== 'suggestions') void cave.closeSurface(); };
    document.addEventListener('click', pointer); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('click', pointer); document.removeEventListener('keydown', key); };
  }, []);
  if (!state) return null;
  document.body.className = `${platformClass} ${status(state.gate)} ${state.tabLayout}`;
  const viewport = (state.surface ?? last.current?.surface)?.viewport;
  setSurfaceViewport(viewport, (state.surface ?? last.current?.surface)?.generation);
  if (viewport) { document.documentElement.style.setProperty('--window-width', `${viewport.width}px`); document.documentElement.style.setProperty('--window-height', `${viewport.height}px`); }
  const displayed = state.surface ? state : last.current;
  const Component = displayed?.surface && surfaces[displayed.surface.name];
  return Component && displayed ? displayed.surface?.name === 'suggestions' ? <Suggestions key={`${displayed.surface?.generation}:${displayed.address?.session}`} state={displayed} open={!!state.surface} result={results} /> : <Component key={displayed.surface?.generation} state={displayed} open={!!state.surface} /> : null;
}
render(<App />, document.getElementById('app')!);
