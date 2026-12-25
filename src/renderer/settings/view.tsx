import { ACCENTS, type Accent } from '../../shared/appearance.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Permission, CheckItem, MonitorUrlTestResult, PanelData, SearchEngine, SettingsSection, ShellState, StorageReport, UpdateError } from '../../shared/ipc.ts';
import { MAX_MONITOR_URLS, type Profile, type SubscriptionVia } from '../../shared/profile.ts';
import { availableMonitorPresets, DEFAULT_TRACE_URL, monitorHttpsUrl, monitorTraceSuggestion, TRACE_PATH } from '../../shared/monitor-urls.ts';
import { DEFAULT_PROFILE_ID, MAX_PROFILE_NAME_LENGTH } from '../../shared/profiles.ts';
import { formatTime, t, type LocalePreference } from '../../shared/i18n/index.ts';
import { SEARCH_PRESETS, isSearchEngine, subscriptionFetchBlock } from '../../shared/url.ts';
import { GITHUB_REPO_URL } from '../../shared/updates.ts';
import { builtinUa, uaModeLabel, UA_MODES, type UaPreference } from '../../shared/ua.ts';
import { switchText } from '../../shared/switch.ts';
import { cave } from '../bridge.ts';
import { DownloadActions, DownloadFileStatus, DownloadTime, useDownloadDateFormat } from '../download-row.tsx';
import { ConditionList, GateSummary, gateStatus } from '../gate-status.tsx';
import { Icon, Mark, useCave } from '../ui/index.tsx';
import { Actions, Empty, Notice, Page, Row } from '../ui/page.tsx';
import { ExternalCredentials, ExternalEndpoint, NodeList, ThemePicker, protocol, type ExternalDraft } from '../proxy-controls.tsx';
import { Dialog, type DialogRequest } from '../ui/dialog.tsx';
import { formatBytes } from '../ui/logic.ts';

const errorText = (err: any) => String(err.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

type Props = { active: boolean; state: ShellState; data: PanelData; act: (fn: () => Promise<unknown>, key?: string) => Promise<void>; busy: Set<string>; confirm: (title: string, body: string, ok: string, danger?: boolean) => Promise<boolean>; checks: CheckItem[]; runChecks: () => Promise<void> };
function OverviewSection({ active, state, data, act, confirm, checks, runChecks, busy }: Props) {
  // Pausing stops the core, which then reports no selection; the selected node is in the profile, as on the status card.
  const selectedNode = data.nodes.selected?.node ?? '';
  const { st, e, mismatch, rows, title, country } = gateStatus(state, { coreUp: checks.find(i => i.id === 1)?.pass, selectedNode, country: data.profile.egressCountry });
  const [copied, setCopied] = useState(false);
  // One panel under the four rows explains what failed and offers the fix; the same action is offered once.
  const failed = rows.filter(row => row.id !== 'switch' && row.condition === 'failed');
  const fixes = failed.map(row => row.id === 'core' ? { key: 'recheck', label: t('set.overview.recheck'), run: () => act(() => cave.restartAndCheck(), 'restart') }
    : row.id === 'exit' && !data.profile.egressCountry ? { key: 'env', label: t('set.env.title'), run: () => cave.openSettings('env') }
    : { key: 'nodes', label: t('set.conditions.changeNode'), run: () => cave.openSettings('nodes') }).filter((fix, i, all) => all.findIndex(f => f.key === fix.key) === i);
  const groups = [
    { name: t('set.conditions.network'), ids: [1, 2, 6, 10, 11], icon: 'network' },
    { name: t('set.conditions.leaks'), ids: [3, 7, 8, 9], icon: 'shield' },
    { name: t('set.conditions.identity'), ids: [4, 5, 12, 13], icon: 'fingerprint' },
  ];
  // The fix for a wrong exit: nodes already seen exiting in the right country, or changing the profile to the country observed.
  const exitFix = () => {
    const wanted = data.profile.egressCountry, verified = data.nodes.nodes.filter(n => !(n.name === data.nodes.selected?.node && n.source === data.nodes.selected?.source) && n.country === wanted && n.delay.status !== 'timeout');
    const switchTo = async (n: typeof verified[number]) => { const current = data.nodes.nodes.find(x => x.name === data.nodes.selected?.node && x.source === data.nodes.selected?.source); if (current && !await confirm(t('set.nodes.switchTitle'), switchText(current, n, wanted), t('set.nodes.switch'))) return; await act(() => cave.selectNode(n.source, n.name)); };
    const useObserved = async () => { if (await confirm(t('set.conditions.useTitle', { country: country(e!.country) }), t('set.conditions.useBody', { from: wanted, to: e!.country }), t('set.conditions.useOk', { code: e!.country }))) await act(() => cave.updateProfile({ egressCountry: e!.country }), 'use-country'); };
    return <div class="condition-fix exit-fix" id="condition-fix">
      <p>{t(verified.length ? 'set.conditions.verified' : 'set.conditions.noVerified', { country: country(wanted) })}</p>
      {verified.map((n, i) => <div class="candidate"><b>{n.name}</b><small>{[protocol(n.type), n.delay.status === 'measured' ? `${n.delay.ms} ms` : ''].filter(Boolean).join(' · ')}</small><button class={i === 0 ? 'btn primary' : 'btn'} onClick={() => switchTo(n)}>{t('set.nodes.switch')}</button></div>)}
      {!verified.length && <div class="candidate"><button class="btn" onClick={() => cave.openSettings('nodes')}>{t('set.conditions.changeNode')}…</button></div>}
      {/^[A-Z]{2}$/.test(e!.country) && <p class="fix-or">{t('set.conditions.orUse', { country: country(e!.country) })}<button id="use-country" class="btn link" disabled={busy.has('use-country')} onClick={useObserved}>{t('set.conditions.useLink', { code: e!.country })}</button></p>}
    </div>;
  };
  return <Page section="overview" title={t('set.overview.title')} hidden={!active}>
    <GateSummary st={st} title={title} reason={state.gate.reason} titleId="gate-title" reasonId="gate-reason" busy={busy.has('pause')} onToggle={() => act(() => st === 'paused' ? cave.resume() : cave.pause(), 'pause')} />
    <div class="group"><div class="check-heading"><h3>{t('set.conditions.title')}</h3><button id="restart" disabled={busy.has('restart') || st === 'paused'} onClick={() => act(() => cave.restartAndCheck(), 'restart')}>{t('set.overview.recheck')}</button></div>
      <ConditionList st={st} rows={rows} />
      {failed.length > 0 && (mismatch ? exitFix() : <div class="condition-fix" id="condition-fix"><p>{state.gate.reason}</p>{fixes.map((fix, i) => <button class={i === 0 ? 'btn primary' : 'btn'} disabled={fix.key === 'recheck' && busy.has('restart')} onClick={fix.run}>{fix.label}</button>)}</div>)}
    </div>
    <div class="group"><div class="check-heading"><h3>{t('set.overview.checks')} <span id="score">{t('set.overview.score', {passed: checks.filter(i => i.pass).length, total: checks.length})}</span></h3><button id="run-checks" disabled={busy.has('run-checks')} onClick={() => act(runChecks, 'run-checks')}>{t('set.overview.run')}</button><button id="copy" disabled={busy.has('copy')} onClick={() => act(async () => { await cave.copyReport(); setCopied(true); setTimeout(() => setCopied(false), 1500); }, 'copy')}>{copied ? t('set.overview.copied') : t('set.overview.copy')}</button></div>
      <div id="checks">{groups.map(group => { const items = checks.filter(i => group.ids.includes(i.id)); return <details class="check-group" open={items.some(i => !i.pass)}><summary><Icon name={group.icon} /><b>{group.name}</b><span class={items.some(i => !i.pass) ? 'failed-count' : ''}>{items.some(i => !i.pass) ? t('set.conditions.failed', {count: items.filter(i => !i.pass).length}) : t('set.conditions.passed', {count: items.filter(i => i.pass).length})}</span><Icon name="chevron-right" /></summary><ol class="checks">{items.map(i => <li><span class={`mark ${i.pass ? 'pass' : 'fail'}`}>{i.pass ? '✓' : '✗'}</span><span>{i.title}</span>{!i.pass && <span class="detail">{i.detail}</span>}</li>)}</ol></details>; })}</div>
    </div>
    <Row title={t('set.overview.setupTitle')} hint={t('set.overview.setupHint')}><button id="restart-setup" class="btn" disabled={busy.has('restart-setup') || !!data.profileError} onClick={() => act(() => cave.restartSetup(), 'restart-setup')}>{t('set.overview.setupButton')}</button></Row>
  </Page>;
}

function MonitorUrls({ savedUrls, act, busy }: { savedUrls: string[]; act: Props['act']; busy: Props['busy'] }) {
  const savedKey = JSON.stringify(savedUrls);
  const [monitors, setMonitors] = useState(() => savedUrls.length ? savedUrls : ['']);
  const [results, setResults] = useState(() => new Map<string, MonitorUrlTestResult>());
  const [presetsOpen, setPresetsOpen] = useState(false);
  useEffect(() => { setMonitors(savedUrls.length ? savedUrls : ['']); }, [savedKey]);

  const edit = (index: number, value: string) => setMonitors(prev => prev.map((url, i) => i === index ? value : url));
  const addPreset = (url: string) => setMonitors(prev => {
    const blank = prev.findIndex(value => !value.trim());
    if (blank >= 0) return prev.map((value, i) => i === blank ? url : value);
    return prev.length < MAX_MONITOR_URLS ? [...prev, url] : prev;
  });
  const save = () => act(async () => {
    const urls = [...new Set(monitors.map(url => url.trim()).filter(Boolean))];
    const updated = await cave.updateProfile({ monitorUrls: urls });
    setMonitors(updated.profile.monitorUrls.length ? updated.profile.monitorUrls : ['']);
  }, 'connection');
  const changed = JSON.stringify([...new Set(monitors.map(url => url.trim()).filter(Boolean))]) !== savedKey;
  const presets = availableMonitorPresets(monitors);
  const saving = busy.has('connection');

  return <div class="source-editor monitor-editor">
    <div class="editor-head"><div class="label conn-label"><b>{t('set.nodes.monitorUrl')}</b><small id="monitor-url-hint">{t('set.nodes.monitorUrlHint')}</small></div></div>
    {monitors.map((url, i) => {
      const value = url.trim();
      const parsed = monitorHttpsUrl(value);
      const suggestion = monitorTraceSuggestion(value);
      const result = results.get(value);
      const key = `monitor:${value}`;
      const testing = busy.has(key);
      return <div class="monitor-entry" key={i}>
        <div class="monitor-row">
          <input id={i === 0 ? 'monitor-url' : undefined} aria-label={t('set.nodes.monitorUrl')} aria-describedby="monitor-url-hint" type="url" autoComplete="off" value={url} disabled={saving} onInput={e => edit(i, e.currentTarget.value)} placeholder={DEFAULT_TRACE_URL} spellcheck={false} />
          <button class="btn" disabled={!parsed || testing || saving} onClick={() => act(async () => {
            const outcome = await cave.testMonitorUrl(value);
            setResults(prev => new Map(prev).set(value, outcome));
          }, key)}>{t(testing ? 'set.nodes.monitorTesting' : 'set.nodes.monitorTest')}</button>
          <button class="icon-btn sm" aria-label={t('set.nodes.close')} disabled={saving} onClick={() => setMonitors(prev => prev.length > 1 ? prev.filter((_, j) => j !== i) : [''])}><Icon name="x" /></button>
        </div>
        {value && (parsed?.pathname !== TRACE_PATH) && <div class="monitor-guidance">
          <small>{t(parsed || suggestion ? 'set.nodes.monitorPathWarning' : 'set.nodes.monitorInvalid')}</small>
          {suggestion && <button class="btn link" disabled={saving} onClick={() => edit(i, suggestion)}>{t('set.nodes.monitorComplete')}</button>}
        </div>}
        <div role="status" class={result?.ok ? 'monitor-success' : 'monitor-warning'}>
          {result && !testing && (result.ok ? t('set.nodes.monitorTestPassed', { ip: result.ip, country: result.country }) : result.message)}
        </div>
      </div>;
    })}
    {presets.length > 0 && <div class="monitor-presets-box">
      <button type="button" class="btn link monitor-presets-toggle" aria-expanded={presetsOpen} onClick={() => setPresetsOpen(open => !open)}>
        <span class="monitor-presets-chevron"><Icon name="chevron-right" /></span>
        {t('set.nodes.monitorPresets')} ({presets.length})
      </button>
      {presetsOpen && <div class="monitor-preset-list" role="list">
        {presets.map(({ label, host, url }) => <div class="monitor-preset-row" role="listitem" key={url}>
          <span class="monitor-preset-info"><b>{label}</b><small>{host}</small></span>
          <button type="button" class="btn" disabled={saving || monitors.filter(value => value.trim()).length >= MAX_MONITOR_URLS} onClick={() => addPreset(url)}><Icon name="plus" />{t('set.nodes.addSource')}</button>
        </div>)}
      </div>}
    </div>}
    <div class="editor-actions">
      <button class="btn" disabled={saving || monitors.length >= MAX_MONITOR_URLS} onClick={() => setMonitors(prev => [...prev, ''])}><Icon name="plus" />{t('set.nodes.monitorAdd')}</button>
      <button id="save-monitor" class="btn" disabled={saving || !changed} onClick={save}>{t('set.nodes.saveMonitor')}</button>
    </div>
  </div>;
}

// Only what the user changed is held: it survives state broadcasts, and everything else follows the saved values.
function useDraft<T extends Record<string, string>>(saved: T) {
  const [edits, setEdits] = useState<Partial<T>>({});
  const without = (from: Partial<T>, same: Partial<T>) => Object.fromEntries(Object.entries(from).filter(([key, value]) => value !== same[key])) as Partial<T>;
  const set = (key: keyof T, value: string) => setEdits(prev => without({ ...prev, [key]: value }, saved));
  const drop = (sent: T) => setEdits(prev => without(prev, sent));
  const changed = Object.entries(edits).some(([key, value]) => value !== saved[key]);
  return [{ ...saved, ...edits } as T, set, drop, changed] as const;
}

function NodesSection({ active, state, data, act, confirm, busy }: Props) {
  const [editor, setEditor] = useState(false), [subUrl, setSubUrl] = useState(''), [subVia, setSubVia] = useState<SubscriptionVia>('direct');
  const [pasteOpen, setPasteOpen] = useState(false), [pasteText, setPasteText] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null), [name, setName] = useState('');
  const [editingSource, setEditingSource] = useState<string | null>(null), [replacement, setReplacement] = useState('');
  const nodes = data.nodes.nodes, selected = data.nodes.selected;
  const mode = data.profile.connectionMode;
  const proxy = data.profile.externalProxy;
  const [ext, setExtField, dropExt, extChanged] = useDraft<ExternalDraft>({ ...proxy, port: proxy.port ? String(proxy.port) : '' });
  const [collapsedDraft, setCollapsedDraft] = useState<string[] | null>(null);
  const collapsedSources = collapsedDraft ?? data.collapsedSources;
  const toggleSource = (id: string) => {
    const next = collapsedSources.includes(id) ? collapsedSources.filter(source => source !== id) : [...collapsedSources, id];
    setCollapsedDraft(next);
    void act(() => cave.setCollapsedSources(next)).finally(() => setCollapsedDraft(current => current === next ? null : current));
  };
  const infoTip = (detail: string) => <span class="info-tip" tabIndex={0} role="note" aria-label={detail} onClick={e => { e.preventDefault(); e.stopPropagation(); }}><Icon name="info" /><span class="info-pop">{detail}</span></span>;
  const windows = cave.platform === 'win32';
  // The second needs Windows. Elsewhere it shows only when a copied environment is set to it, so that some row is marked.
  const modes = ([
    ['system', 'set.nodes.modeSystem', 'set.nodes.modeSystemHint', t('set.nodes.modeSystemDetail') + (windows ? t('set.nodes.modeSystemDetailWin') : '')],
    ['independent', 'set.nodes.modeIndependent', 'set.nodes.modeIndependentHint', t('set.nodes.modeIndependentDetail')],
    ['external', 'set.nodes.modeExternal', 'set.nodes.modeExternalHint', t('set.nodes.modeExternalDetail')],
  ] as const).filter(([value]) => value !== 'independent' || windows || mode === value);
  const saveConnection = () => {
    let stored = false;
    void act(async () => {
      await cave.updateProfile({ externalProxy: { ...ext, protocol: ext.protocol as 'socks5' | 'http', host: ext.host.trim(), port: Number(ext.port) || 0 } });
      stored = true;
    }, 'connection').then(() => { if (stored) dropExt(ext); });
  };
  const isSelected = (n: typeof nodes[number]) => n.source === selected?.source && n.name === selected?.node;
  const select = async (n: typeof nodes[number]) => {
    if (isSelected(n) && n.delay.status !== 'timeout') return;
    const current = nodes.find(isSelected);
    if (current && !isSelected(n) && mode !== 'external' && !await confirm(t('set.nodes.switchTitle'), switchText(current, n, data.profile.egressCountry), t('set.nodes.switch'))) return;
    // Picking a subscription node while on the local port means going back to a built-in node.
    if (mode === 'external') await act(async () => { await cave.updateProfile({ connectionMode: 'system' }); await cave.selectNode(n.source, n.name); });
    else await act(() => cave.selectNode(n.source, n.name));
  };
  const remove = async (id: string, sourceName: string) => {
    if (await confirm(t('set.nodes.removeTitle'), t('set.nodes.removeBody', { name: sourceName }), t('set.nodes.remove'), true)) await act(() => cave.removeSource(id));
  };
  const gateOpen = state.gate.state === 'open';
  const showHero = !editor && !nodes.some(n => n.delay.status !== 'timeout') && !state.setup.pending;
  const editorRef = useRef<HTMLDivElement>(null);
  const pasteRef = useRef<HTMLDivElement>(null);
  const openSourceEditor = () => {
    if (!gateOpen) setSubVia('direct');
    setPasteOpen(false); setEditingSource(null);
    if (editor) {
      editorRef.current?.scrollIntoView({ block: 'nearest' });
      editorRef.current?.querySelector<HTMLInputElement>('#sub-url')?.focus();
    } else setEditor(true);
  };
  // One editor at a time, so one main button at a time.
  const togglePaste = () => { setEditor(false); setEditingSource(null); setPasteOpen(!pasteOpen); };
  const importFile = () => act(() => cave.importSubscriptionFile(), 'import-file');
  const fetchSubscription = () => act(async () => { await cave.addSubscription(subUrl.trim(), showHero ? 'direct' : subVia); setSubUrl(''); setEditor(false); }, 'sub-update');
  const subBlock = subscriptionFetchBlock(subUrl, showHero ? 'direct' : subVia, gateOpen);
  const subFetching = busy.has('sub-update');
  const subDisabled = subBlock !== null || subFetching;
  const subReason = !subUrl.trim() ? null
    : subFetching ? t('set.nodes.fetching')
    : subBlock === 'tooLong' ? t('set.nodes.urlTooLong')
    : subBlock === 'invalidUrl' ? t('set.nodes.urlInvalid')
    : subBlock === 'needsOpenGate' ? t('set.nodes.proxyNeedsGate')
    : null;
  useEffect(() => { if (!gateOpen && !editor && subVia === 'proxy') setSubVia('direct'); }, [gateOpen, editor, subVia]);
  useEffect(() => { if (!active) { setEditor(false); setRenaming(null); setEditingSource(null); } }, [active]);
  useEffect(() => {
    if (!editor || showHero) return;
    editorRef.current?.scrollIntoView({ block: 'nearest' });
    editorRef.current?.querySelector<HTMLInputElement>('#sub-url')?.focus();
  }, [editor, showHero]);
  useEffect(() => {
    if (!pasteOpen) return;
    pasteRef.current?.scrollIntoView({ block: 'nearest' });
    pasteRef.current?.querySelector<HTMLTextAreaElement>('#paste-text')?.focus();
  }, [pasteOpen, showHero]);
  const pasteEditor = <div id="paste" ref={pasteRef} class="source-editor"><div class="editor-paste"><textarea id="paste-text" value={pasteText} onInput={e => setPasteText(e.currentTarget.value)} rows={6} placeholder={t('set.nodes.placeholder')} spellcheck={false}></textarea><Actions primary={<button id="paste-import" class="btn primary" disabled={!pasteText.trim() || busy.has('paste-import')} onClick={() => act(async () => { await cave.importSubscriptionText(pasteText); setPasteText(''); setPasteOpen(false); }, 'paste-import')}>{t('set.nodes.import')}</button>}><button class="btn" onClick={() => setPasteOpen(false)}>{t('cancel')}</button></Actions></div></div>;
  return <Page section="nodes" title={t('set.nodes.title')} hidden={!active}>
    {showHero && <div class="source-hero"><div class="hero-kicker">{t('set.nodes.noUsable')}</div><h3>{t('set.nodes.addOrImport')}</h3><div class="hero-url"><input aria-label={t('set.nodes.url')} value={subUrl} onInput={e => setSubUrl(e.currentTarget.value)} placeholder={t('set.nodes.urlPlaceholder')} spellcheck={false} /><button class="btn" disabled={subDisabled} onClick={fetchSubscription}>{t('set.nodes.fetchNodes')}</button></div>{subReason && <small>{subReason}</small>}<div class="hero-alternatives"><button class="btn" disabled={busy.has('import-file')} onClick={importFile}><Icon name="file-up" />{t('set.nodes.file')}</button><button class="btn" onClick={togglePaste}><Icon name="clipboard-paste" />{t('set.nodes.paste')}</button></div></div>}
    {showHero && pasteOpen && pasteEditor}
    <div class="group"><h3>{t('set.nodes.connection')}</h3>
    <div class="card">
      {modes.map(([value, title, hint, detail]) => <Row label class="conn-mode" title={t(title)} hint={<>{t(hint)} {infoTip(detail)}</>}><input type="radio" name="connection-mode" checked={mode === value} disabled={busy.has('connection') || (value === 'independent' && !windows)} onChange={() => act(() => cave.updateProfile({ connectionMode: value }), 'connection')} /></Row>)}
      {mode === 'external' && <div class="source-editor">
        <p><small>{t('set.nodes.externalActive')}</small></p>
        <ExternalEndpoint value={ext} set={setExtField} fieldClass="editor-field" />
        <ExternalCredentials value={ext} set={setExtField} fieldClass="editor-field" />
        <div class="editor-actions"><button id="save-connection" class={editor || pasteOpen || editingSource ? 'btn' : 'btn primary'} disabled={busy.has('connection') || !extChanged} onClick={saveConnection}>{t('set.nodes.saveConnection')}</button></div>
      </div>}
      <MonitorUrls savedUrls={data.profile.monitorUrls} act={act} busy={busy} />
    </div>
    </div>
    <div class="sources-group">
    <div class="nodes-toolbar">
      <h3>{t('set.nodes.nodeHeading')}</h3>
      <button class="btn" onClick={openSourceEditor}><Icon name="plus" />{t('set.nodes.addSource')}</button>
    </div>
    {data.profile.proxy.sources.map(source => {
      const rows = nodes.filter(n => n.source === source.id), origin = source.origin.kind === 'subscription' ? source.origin.url : source.origin.kind === 'file' ? source.origin.filename : t('set.nodes.pasted');
      const collapsed = collapsedSources.includes(source.id);
      const bodyId = `source-body-${source.id}`;
      const delayKey = `delays:${source.id}`;
      const detail = [
        t('set.nodes.count', { count: rows.length }),
        collapsed && selected?.source === source.id ? t('set.nodes.activeGroup') : '',
        origin,
        source.origin.kind === 'subscription' ? t(source.origin.via === 'direct' ? 'set.nodes.viaDirect' : 'set.nodes.viaProxy') : '',
      ].filter(Boolean).join(' · ');
      const sourceIcon = <span class="source-icon"><Icon name={source.origin.kind === 'subscription' ? 'rss' : 'file'} /></span>;
      return <div class="source-card" data-source={source.id} key={source.id}>
        <header>
          {renaming === source.id
            ? <>{sourceIcon}<div class="label"><input class="source-name" value={name} maxLength={256} onInput={e => setName(e.currentTarget.value)} /><small title={detail}>{detail}</small></div></>
            : <button class="source-toggle" aria-expanded={!collapsed} aria-controls={bodyId} onClick={() => toggleSource(source.id)}>
                <span class="source-chevron"><Icon name="chevron-right" /></span>{sourceIcon}
                <span class="label"><b title={source.name}>{source.name}</b><small title={detail}>{detail}</small></span>
              </button>}
          {renaming === source.id ? <><button class="btn link source-save" disabled={!name.trim() || name.trim() === source.name} onClick={() => act(async () => { await cave.renameSource(source.id, name); setRenaming(null); })}>{t('set.nodes.saveName')}</button><button class="icon-btn sm" aria-label={t('set.nodes.close')} onClick={() => setRenaming(null)}><Icon name="x" /></button></> : <>
          <button class="btn link source-delay" disabled={busy.has(delayKey) || !rows.length || mode === 'external'} onClick={() => act(() => cave.testDelays(source.id), delayKey)}><Icon name="zap" />{t('set.nodes.delays')}</button>
          <button class="btn link source-update" disabled={busy.has(source.id) || (source.origin.kind === 'subscription' && source.origin.via === 'proxy' && !gateOpen)} onClick={() => {
            if (source.origin.kind === 'subscription') void act(() => cave.updateSource(source.id), source.id);
            else if (source.origin.kind === 'file') void act(() => cave.updateSourceFile(source.id), source.id);
            else { if (collapsed) toggleSource(source.id); setReplacement(''); setEditor(false); setPasteOpen(false); setEditingSource(source.id); }
          }}>{t(source.origin.kind === 'subscription' ? 'set.nodes.update' : 'set.nodes.reimport')}</button>
          <button class="icon-btn sm source-rename" aria-label={t('set.nodes.rename')} title={t('set.nodes.rename')} onClick={() => { setName(source.name); setRenaming(source.id); }}><Icon name="pencil" /></button><button class="icon-btn sm source-remove" aria-label={t('set.nodes.remove')} title={t('set.nodes.remove')} onClick={() => void remove(source.id, source.name)}><Icon name="trash-2" /></button></>}
        </header>
        <div class="source-body" id={bodyId} hidden={collapsed}>{editingSource === source.id && <div class="editor-paste"><textarea value={replacement} onInput={e => setReplacement(e.currentTarget.value)} rows={6} placeholder={t('set.nodes.placeholder')} spellcheck={false}></textarea><Actions primary={<button class="btn primary" disabled={!replacement.trim()} onClick={() => act(async () => { await cave.updateSourceText(source.id, replacement); setEditingSource(null); }, source.id)}>{t('set.nodes.update')}</button>}><button class="btn" onClick={() => setEditingSource(null)}>{t('cancel')}</button></Actions></div>}<NodeList rows={rows} locale={state.locale} isSelected={isSelected} onSelect={n => void select(n)} /></div>
      </div>;
    })}
    <div class="new-source"><Icon name="plus" /><b>{t('set.nodes.newSource')}</b><button id="add-source" class="btn" onClick={openSourceEditor}><Icon name="link" />{t('set.nodes.url')}</button><button class="btn" disabled={busy.has('import-file')} onClick={importFile}><Icon name="file-up" />{t('set.nodes.file')}</button><button class="btn" onClick={togglePaste}><Icon name="clipboard-paste" />{t('set.nodes.paste')}</button></div>
    {editor && <div id="source-editor" ref={editorRef} class="source-editor">
      <div class="editor-head"><div class="label"><b>{t('set.nodes.addTitle')}</b></div><button class="icon-btn sm" aria-label={t('set.nodes.close')} onClick={() => setEditor(false)}><Icon name="x" /></button></div>
      <label class="editor-field"><span>{t('set.nodes.url')}</span><input id="sub-url" value={subUrl} onInput={e => setSubUrl(e.currentTarget.value)} placeholder="https://…" spellcheck={false} /></label>
      <label class="editor-field"><span>{t('set.nodes.method')}</span><select id="sub-via" value={subVia} onChange={e => setSubVia(e.currentTarget.value as SubscriptionVia)}><option value="direct">{t('set.nodes.direct')}</option><option value="proxy">{t('set.nodes.proxy')}</option></select></label>
      <div class="editor-actions"><span class="editor-fetch">{subReason && <small id="sub-fetch-reason">{subReason}</small>}<button id="sub-fetch" class="btn primary" disabled={subDisabled} onClick={fetchSubscription}>{t('set.nodes.fetchNodes')}</button></span></div>
    </div>}
    {!showHero && pasteOpen && pasteEditor}
    </div>
  </Page>;
}

function ProfilesGroup({ active, data, act, confirm, busy, creatingProfile, setCreatingProfile }: Pick<Props, 'active' | 'data' | 'act' | 'confirm' | 'busy'> & { creatingProfile: boolean; setCreatingProfile: (open: boolean) => void }) {
  const [newProfileName, setNewProfileName] = useState('');
  const [selectedAccent, setSelectedAccent] = useState<Accent | undefined>(undefined);
  const [cloneProxy, setCloneProxy] = useState(true);
  const [renamingProfile, setRenamingProfile] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');

  useEffect(() => {
    if (!active) {
      setCreatingProfile(false);
      setRenamingProfile(null);
    }
  }, [active]);

  const resetCreator = () => {
    setCreatingProfile(false);
    setNewProfileName('');
    setSelectedAccent(undefined);
    setCloneProxy(true);
  };

  const create = (andLaunch: boolean) => {
    const trimmed = newProfileName.trim();
    if (!trimmed) return;
    void act(async () => {
      const created = await cave.createProfile({ name: trimmed, accent: selectedAccent, cloneProxyFromCurrent: cloneProxy });
      resetCreator();
      if (andLaunch) await cave.launchProfile(created.id);
    }, 'create-profile');
  };

  const saveRename = (id: string) => {
    const trimmed = renameText.trim();
    if (!trimmed) return;
    void act(async () => {
      await cave.renameProfile(id, trimmed);
      setRenamingProfile(null);
    }, `rename-${id}`);
  };

  return <div class="group" id="profiles-group">
    <div class="nodes-toolbar">
      <h3>{t('set.profiles.heading')}</h3>
      <button type="button" class="btn" id="new-profile-toggle" onClick={() => setCreatingProfile(!creatingProfile)}><Icon name="plus" />{t('set.profiles.new')}</button>
      <button type="button" class="btn" id="import-profile" disabled={busy.has('import-profile')} onClick={() => act(() => cave.importProfileDirectory(), 'import-profile')}><Icon name="folder-input" />{t('set.profiles.import')}</button>
    </div>
    <p class="profiles-subhint"><small>{t('set.profiles.hint')}</small></p>
    {creatingProfile && <div class="source-editor" id="profile-creator">
      <label class="editor-field">
        <span>{t('set.profiles.new')}</span>
        <input id="new-profile-name" value={newProfileName} onInput={e => setNewProfileName(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); create(false); } if (e.key === 'Escape') resetCreator(); }} placeholder={t('set.profiles.namePlaceholder')} maxLength={MAX_PROFILE_NAME_LENGTH} spellcheck={false} />
      </label>
      <div class="editor-field">
        <span>{t('set.appearance.accent')}</span>
        <div class="accent-picker" role="radiogroup" aria-label={t('set.appearance.accent')}>
          {ACCENTS.map(accent => <label key={accent} class={`swatch ${accent}`} title={t(`set.accent.${accent}`)}>
            <input type="radio" name="new-profile-accent" value={accent} aria-label={t(`set.accent.${accent}`)} checked={selectedAccent === accent} onClick={() => { if (selectedAccent === accent) setSelectedAccent(undefined); }} onChange={() => setSelectedAccent(accent)} />
            <span />
          </label>)}
        </div>
      </div>
      <label class="profile-clone-label">
        <input type="checkbox" id="new-profile-clone" checked={cloneProxy} onChange={e => setCloneProxy(e.currentTarget.checked)} />
        <span>{t('set.profiles.cloneProxy')}</span>
      </label>
      <Actions primary={<button type="button" class="btn primary" disabled={!newProfileName.trim() || busy.has('create-profile')} onClick={() => create(true)}>{t('set.profiles.createAndLaunch')}</button>}>
        <button type="button" class="btn" onClick={resetCreator}>{t('cancel')}</button>
        <button type="button" class="btn" disabled={!newProfileName.trim() || busy.has('create-profile')} onClick={() => create(false)}>{t('set.profiles.create')}</button>
      </Actions>
    </div>}
    <div class="card" id="profiles-list">
      {data.profiles.map(p => <div key={p.id} class="row profile-row" data-profile-id={p.id}>
        <span class={`swatch-dot ${p.accent}`} />
        <div class="label">
          {renamingProfile === p.id ? <div class="profile-rename-row">
            <input value={renameText} maxLength={MAX_PROFILE_NAME_LENGTH} spellcheck={false} onInput={e => setRenameText(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); saveRename(p.id); } if (e.key === 'Escape') setRenamingProfile(null); }} />
            <button type="button" class="btn link" disabled={!renameText.trim() || renameText.trim() === p.name || busy.has(`rename-${p.id}`)} onClick={() => saveRename(p.id)}>{t('set.nodes.saveName')}</button>
            <button type="button" class="icon-btn sm" aria-label={t('set.nodes.close')} onClick={() => setRenamingProfile(null)}><Icon name="x" /></button>
          </div> : <div class="profile-title">
            <b>{p.name}</b>
            {p.current ? <span class="profile-badge current">{t('profiles_current')}</span> : p.running ? <span class="profile-badge running">{t('profiles_running')}</span> : null}
          </div>}
          <small>{t(p.egressCountry ? 'set.profiles.meta' : 'set.profiles.metaNoCountry', { country: p.egressCountry, timezone: p.timezone, nodes: p.nodeCount })}</small>
        </div>
        <div class="profile-actions">
          {!p.current && <>
            <button type="button" class="btn" disabled={busy.has(`launch-${p.id}`)} onClick={() => act(() => cave.launchProfile(p.id), `launch-${p.id}`)}>{t('set.profiles.launch')}</button>
            <button type="button" class="btn" disabled={busy.has(`switch-${p.id}`)} onClick={() => act(() => cave.switchProfile(p.id), `switch-${p.id}`)}>{t('set.profiles.switch')}</button>
          </>}
          <button type="button" class="icon-btn sm" title={t('set.profiles.rename')} aria-label={t('set.profiles.rename')} onClick={() => { setRenameText(p.name); setRenamingProfile(p.id); }}><Icon name="pencil" /></button>
          <button type="button" class="icon-btn sm" title={t('set.profiles.reveal')} aria-label={t('set.profiles.reveal')} onClick={() => void cave.revealProfileDir(p.id)}><Icon name="folder-open" /></button>
          {p.id !== DEFAULT_PROFILE_ID && <button type="button" class="icon-btn sm profile-delete" disabled={p.current || p.running || busy.has(`delete-${p.id}`)} title={p.current ? t('set.profiles.cannotDeleteCurrent') : p.running ? t('set.profiles.cannotDeleteRunning') : t('set.profiles.delete')} aria-label={t('set.profiles.delete')} onClick={async () => {
            if (await confirm(t('set.profiles.deleteTitle', { name: p.name }), t('set.profiles.deleteBody', { name: p.name }), t('set.profiles.deleteOk'), true)) await act(() => cave.deleteProfile(p.id), `delete-${p.id}`);
          }}><Icon name="trash-2" /></button>}
        </div>
      </div>)}
    </div>
  </div>;
}

function EnvSection({ active, data, act, confirm, busy }: Props) {
  const values = (p: Profile) => ({ egressCountry:p.egressCountry, timezone:p.timezone, locale:p.locale, acceptLanguages:p.acceptLanguages.join(', '), platform:p.platform as string, latitude:p.geolocation ? String(p.geolocation.latitude) : '', longitude:p.geolocation ? String(p.geolocation.longitude) : '', accuracy:p.geolocation ? String(p.geolocation.accuracy) : '' });
  const [creating, setCreating] = useState(false);
  const [fields, setField, dropFields, changed] = useDraft(values(data.profile));
  const [saved, setSaved] = useState(false), [refused, setRefused] = useState('');
  const saveProfile = (e: Event) => { e.preventDefault(); const sent = fields; let stored = false; setRefused(''); const num = (s: string) => s.trim() === '' ? NaN : Number(s); const lat = num(fields.latitude), lon = num(fields.longitude), acc = num(fields.accuracy); const location = [sent.latitude, sent.longitude, sent.accuracy].every(s => !s.trim()) ? null : {latitude:lat,longitude:lon,accuracy:acc}; void act(async () => { try { await cave.updateProfile({egressCountry:fields.egressCountry.trim(), timezone:fields.timezone.trim(), locale:fields.locale.trim(), acceptLanguages:fields.acceptLanguages.split(',').map(s => s.trim()).filter(Boolean), platform: fields.platform as Profile['platform'], geolocation: location}); stored = true; } catch (err) { setRefused(errorText(err)); } }, 'save').then(() => { if (!stored) return; dropFields(sent); setSaved(true); setTimeout(() => setSaved(false), 1500); }); };
  return <Page section="env" title={t('set.env.title')} hidden={!active}>
    <p class="intro">{t('set.env.intro')}</p>
    <ProfilesGroup active={active} data={data} act={act} confirm={confirm} busy={busy} creatingProfile={creating} setCreatingProfile={setCreating} />
    <form id="profile" onSubmit={saveProfile}>
      <h2 class="subheading">{t('set.env.current')}</h2>
      <div class="group">
        <h3>{t('set.env.region')}</h3>
        <div class="card">
          <Row label title={t('set.overview.country')} hint={t('set.env.countryHint')}><input name="egressCountry" value={fields.egressCountry} onInput={e => setField('egressCountry', e.currentTarget.value)} maxLength={2} placeholder={t('set.env.countryPlaceholder')} spellcheck={false} class="short" /></Row>
          <Row label title={t('set.env.timezone')} hint={t('set.env.timezoneHint')}><input name="timezone" value={fields.timezone} onInput={e => setField('timezone', e.currentTarget.value)} list="zones" spellcheck={false} /></Row>
          <Row title={t('set.env.location')} hint={t('set.env.locationHint')}>
            <div class="inline"><input name="latitude" value={fields.latitude} onInput={e => setField('latitude', e.currentTarget.value)} placeholder={t('set.env.latitude')} aria-label={t('set.env.latitude')} inputMode="decimal" class="num" /><input name="longitude" value={fields.longitude} onInput={e => setField('longitude', e.currentTarget.value)} placeholder={t('set.env.longitude')} aria-label={t('set.env.longitude')} inputMode="decimal" class="num" /><input name="accuracy" value={fields.accuracy} onInput={e => setField('accuracy', e.currentTarget.value)} placeholder={t('set.env.accuracy')} aria-label={t('set.env.accuracy')} inputMode="decimal" class="num" /></div></Row>
        </div>
      </div>
      <div class="group">
        <h3>{t('set.env.languagePlatform')}</h3>
        <div class="card">
          <Row label title={t('set.env.language')} hint={t('set.env.languageHint')}><input name="locale" value={fields.locale} onInput={e => setField('locale', e.currentTarget.value)} spellcheck={false} /></Row>
          <Row label title={t('set.env.acceptLabel')} hint={t('set.env.acceptHint')}><input name="acceptLanguages" value={fields.acceptLanguages} onInput={e => setField('acceptLanguages', e.currentTarget.value)} spellcheck={false} /></Row>
          <Row label title={t('set.env.platform')} hint={<span id="platform-hint">{t('set.env.platformHint', {platform: data.hostPlatform})}</span>}>
            <select name="platform" value={fields.platform} onInput={e => setField('platform', e.currentTarget.value)}><option value="host">{t('set.env.host')}</option><option value="macos">macOS</option><option value="windows">Windows</option></select></Row>
        </div>
      </div>
      <div class="savebar"><span id="profile-msg" role="status" class={refused ? 'refused' : undefined}>{refused || (saved ? t('set.env.saved') : '')}</span><button class={creating ? 'btn' : 'btn primary'} type="submit" disabled={busy.has('save') || !changed}>{t('set.env.save')}</button></div>
    </form>
    <datalist id="zones">{Intl.supportedValuesOf('timeZone').map(z => <option value={z} />)}</datalist>
  </Page>;
}

const permissionLabels: Record<Permission, Parameters<typeof t>[0]> = { 'media-camera': 'set.permissions.camera', 'media-microphone': 'set.permissions.microphone', geolocation: 'set.permissions.location', notifications: 'set.permissions.notifications', 'clipboard-read': 'set.permissions.clipboard' };

const SITE_PREVIEW = 8;

// Disk use is scanned only while this section is open: on opening it, after a clear (`cleared`) and on request.
function StorageGroup({ active, state, data, act, confirm, busy, cleared, onCleared }: Pick<Props, 'active' | 'state' | 'data' | 'act' | 'confirm' | 'busy'> & { cleared: number; onCleared: () => void }) {
  const [report, setReport] = useState<StorageReport | null>(null);
  const [loading, setLoading] = useState(false), [failed, setFailed] = useState(false), [allSites, setAllSites] = useState(false);
  const latest = useRef(0);
  const load = async () => {
    const request = ++latest.current;
    setLoading(true); setFailed(false);
    try {
      const next = await cave.storageReport();
      if (request === latest.current) setReport(next);
    } catch {
      if (request === latest.current) setFailed(true);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  };
  useEffect(() => { if (active) void load(); }, [active, cleared]);

  const current = data.profiles.find(p => p.current);
  const own = report?.profiles.find(p => p.id === current?.id);
  const others = data.profiles.filter(p => !p.current).flatMap(p => { const usage = report?.profiles.find(u => u.id === p.id); return usage ? [{ ...p, usage }] : []; });
  const sites = report?.sites ?? [];
  const defaultDownloads = state.downloadsDir === state.defaultDownloadsDir;
  const clearCache = async (id: string) => { await act(() => cave.clearProfileCache(id), `clear-cache:${id}`); onCleared(); };
  const clearSite = async (origin: string) => {
    const site = (() => { try { return new URL(origin).host; } catch { return origin; } })();
    if (!await confirm(t('set.privacy.clearTitle', { host: site }), t('set.privacy.clearBody', { host: site }), t('set.privacy.clear'))) return;
    await act(() => cave.clearSite(origin), `clear-site:${origin}`);
    onCleared();
  };
  const cacheButton = (id: string, running = false) => <button type="button" class="btn storage-clear-cache" disabled={running || busy.has(`clear-cache:${id}`)} title={running ? t('set.storage.running') : undefined} onClick={() => clearCache(id)}>{t(busy.has(`clear-cache:${id}`) ? 'set.storage.clearing' : 'set.storage.clearCache')}</button>;
  const size = (bytes: number) => <span class="storage-size">{formatBytes(bytes)}</span>;

  return <div class="group" id="storage-group">
    <div class="check-heading">
      <h3>{t('set.storage.title')} <span class="hint" role="status">{loading ? t('set.storage.calculating') : ''}</span></h3>
      <button type="button" id="storage-refresh" disabled={loading} onClick={() => void load()}>{t('set.storage.refresh')}</button>
    </div>
    {failed && <p class="storage-error" role="alert">{t('set.storage.failed')}</p>}
    {own && <div class="card storage-card" id="storage-current">
      <div class="row storage-total"><div class="label"><b>{t('set.storage.current')}</b><small>{current!.name}</small></div>{size(own.total)}</div>
      <Row title={t('set.storage.cache')} hint={t('set.storage.cacheHint')}>{cacheButton(own.id)}{size(own.cache)}</Row>
      <Row title={t('set.storage.siteData')} hint={t('set.storage.siteDataHint')}>{size(own.siteData)}</Row>
      <Row title={t('set.storage.downloads')} hint={t('set.storage.downloadsHint')}>
        <button type="button" class="btn" onClick={() => void (defaultDownloads ? cave.revealDownloadsDir() : cave.revealProfileDir(own.id))}><Icon name="folder-open" />{t(defaultDownloads ? 'set.storage.openDownloads' : 'set.storage.openFolder')}</button>{size(own.downloads)}</Row>
      <Row title={t('set.storage.other')} hint={t('set.storage.otherHint')}>{size(own.other)}</Row>
    </div>}
    {report && <div class="card storage-card" id="storage-sites">
      <div class="row storage-head"><div class="label"><b>{t('set.storage.sites')}</b><small>{t('set.storage.sitesHint')}</small></div></div>
      {!sites.length && <p class="none">{t('set.storage.noSites')}</p>}
      {(allSites ? sites : sites.slice(0, SITE_PREVIEW)).map(site => <div class="row storage-site" key={site.origin}>
        <Icon name="globe" /><div class="label"><b title={site.origin}>{site.origin}</b></div>{size(site.bytes)}
        <button type="button" class="icon-btn sm storage-delete" title={t('set.privacy.clearSite')} aria-label={`${t('set.privacy.clearSite')} ${site.origin}`} disabled={busy.has(`clear-site:${site.origin}`)} onClick={() => clearSite(site.origin)}><Icon name="trash-2" /></button>
      </div>)}
      {sites.length > SITE_PREVIEW && <div class="row storage-more"><button type="button" class="btn link" aria-expanded={allSites} onClick={() => setAllSites(v => !v)}>{allSites ? t('set.storage.showLess') : t('set.storage.showAll', { count: sites.length })}</button></div>}
    </div>}
    {others.length > 0 && <div class="card storage-card" id="storage-others">
      <div class="row storage-head"><b>{t('set.storage.others')}</b></div>
      {others.map(p => <div class="row" key={p.id}>
        <span class={`swatch-dot ${p.accent}`} />
        <div class="label"><b>{p.name}</b><small>{t('set.storage.cacheSize', { size: formatBytes(p.usage.cache) })}{p.running ? ` · ${t('profiles_running')}` : ''}</small></div>
        {cacheButton(p.id, p.running)}{size(p.usage.total)}
      </div>)}
    </div>}
  </div>;
}

function PrivacySection({ active, state, data, act, confirm, busy }: Props) {
  const host = (() => { try { return new URL(state.site).host; } catch { return ''; } })();
  const [range, setRange] = useState('all');
  const [history, setHistory] = useState(true);
  const [siteData, setSiteData] = useState(false);
  const [cache, setCache] = useState(false);
  const [downloads, setDownloads] = useState(false);
  const [cleared, setCleared] = useState(0);
  const onCleared = () => setCleared(n => n + 1);
  const clearData = async () => {
    if (siteData && !await confirm(t('set.privacy.clearDataTitle'), t('set.privacy.clearDataBody'), t('set.privacy.clear'), true)) return;
    const now = Date.now(); const to = range === 'all' ? Number.MAX_SAFE_INTEGER : now; const from = range === 'all' ? 0 : now - (range === 'hour' ? 3600000 : 86400000);
    await act(() => cave.clearData({ from, to, history, siteData, cache, downloads }), 'clear-data');
    onCleared();
  };
  const clearSite = async () => { const target = state.site; if (!host) return; if (await confirm(t('set.privacy.clearTitle', {host}), t('set.privacy.clearBody', {host}), t('set.privacy.clear'))) { await act(() => cave.clearSite(target), 'clear-site'); onCleared(); } };
  const resetEnv = async () => { if (await confirm(t('set.privacy.resetTitle'), t('set.privacy.resetBody'), t('set.privacy.clearAll'), true)) { await act(() => cave.resetEnvironment(), 'reset-env'); onCleared(); } };
  return <Page section="privacy" title={t('set.privacy.title')} hidden={!active}>
    <div class="group">
      <h3>{t('set.privacy.permissions')}</h3>
      <div class="card">
        <Row label title={t('set.privacy.local')} hint={t('set.privacy.localHint')}><input type="checkbox" class="switch" id="allowPrivateNetwork" checked={data.profile.allowPrivateNetwork} onChange={e => act(() => cave.updateProfile({allowPrivateNetwork: e.currentTarget.checked}))} /></Row>
      </div>
    </div>
    <div class="group">
      <h3>{t('set.privacy.notificationTitle')}</h3>
      <div class="card">
        {(['notifications', 'notificationBackground', 'notificationDesktop', 'notificationPreview', 'notificationBadge'] as const).map(key => {
          const hint = key === 'notifications' ? 'notificationHint' : key === 'notificationPreview' ? 'notificationPreviewHint' : key === 'notificationBadge' ? 'notificationBadgeHint' : null;
          const disabled = (key !== 'notifications' && !data.profile.notifications) || (key === 'notificationPreview' && !data.profile.notificationDesktop);
          return <Row label key={key} title={t(`set.privacy.${key}`)} hint={hint && t(`set.privacy.${hint}`)}>
            <input type="checkbox" class="switch" id={key} disabled={disabled} checked={data.profile[key]} onChange={e => act(() => cave.updateProfile({ [key]: e.currentTarget.checked }))} />
          </Row>;
        })}
      </div>
    </div>
    <div class="group">
      <h3>{t('set.permissions.title')}</h3>
      <div class="card" id="site-permissions">
        {!data.permissions.length && <p class="none">{t('set.permissions.empty')}</p>}
        {data.permissions.map(p => <Row lead={<Icon name="shield-check" />} title={p.origin} hint={<>{t(permissionLabels[p.permission])} · {t(p.decision === 'allow' ? 'set.permissions.allow' : 'set.permissions.deny')}</>}><button class="icon-btn" title={t('set.permissions.remove')} aria-label={t('set.permissions.remove')} onClick={() => act(() => cave.removePermission(p.origin, p.permission))}><Icon name="trash-2" /></button></Row>)}
      </div>
    </div>
    <div class="group">
      <h3>{t('set.ua.title')} <span class="hint">{t('set.ua.hint')}</span></h3>
      <div class="card" id="site-ua-list">
        {!data.uaOverrides.length && <p class="none">{t('set.ua.empty')}</p>}
        {data.uaOverrides.map(entry => <Row lead={<Icon name="globe" />} title={entry.origin} hint={builtinUa(entry.origin) ? t('set.ua.builtin', { mode: uaModeLabel(builtinUa(entry.origin)!) }) : t('set.ua.defaultChromium')}>
          <select aria-label={`${t('set.ua.title')} ${entry.origin}`} value={entry.mode} onChange={e => act(() => cave.setSiteUa(entry.origin, e.currentTarget.value as UaPreference))}>
            {UA_MODES.map(mode => <option value={mode}>{uaModeLabel(mode)}</option>)}
          </select>
          <button class="icon-btn" title={t('set.ua.reset')} aria-label={t('set.ua.reset')} onClick={() => act(() => cave.setSiteUa(entry.origin, 'default'))}><Icon name="trash-2" /></button>
        </Row>)}
      </div>
    </div>
    <StorageGroup active={active} state={state} data={data} act={act} confirm={confirm} busy={busy} cleared={cleared} onCleared={onCleared} />
    <div class="group">
      <h3>{t('set.privacy.data')} <span class="hint">{t('set.privacy.dataHint')}</span></h3>
      <div class="card" id="clear-data">
        <Row label title={t('clear_range')}><select value={range} onChange={e => setRange(e.currentTarget.value)}><option value="hour">{t('clear_hour')}</option><option value="day">{t('clear_day')}</option><option value="all">{t('clear_all')}</option></select></Row>
        <Row label title={t('clear_history')}><input type="checkbox" checked={history} onChange={e => setHistory(e.currentTarget.checked)} /></Row>
        <Row label title={t('clear_site_data')}><input type="checkbox" checked={siteData} onChange={e => setSiteData(e.currentTarget.checked)} /></Row>
        <Row label title={t('clear_cache')}><input type="checkbox" checked={cache} onChange={e => setCache(e.currentTarget.checked)} /></Row>
        <Row label title={t('clear_downloads')}><input type="checkbox" checked={downloads} onChange={e => setDownloads(e.currentTarget.checked)} /></Row>
        <div class="row"><small class="label">{t('clear_note')}</small><button class="btn" disabled={busy.has('clear-data') || !(history || siteData || cache || downloads)} onClick={clearData}>{t('clear_title')}</button></div>
      </div>
      <div class="card">
        <Row title={<>{t('set.privacy.current')}<span id="site-name">{host || '—'}</span></>} hint={t('set.privacy.currentHint')}><button id="clear-site" class="btn" disabled={!host || busy.has('clear-site')} onClick={clearSite}><Icon name="trash-2" />{t('set.privacy.clearSite')}</button></Row>
        <Row title={t('set.privacy.reset')} hint={t('set.privacy.resetHint')}><button id="reset-env" disabled={busy.has('reset-env')} onClick={resetEnv} class="btn danger">{t('set.privacy.resetButton')}</button></Row>
      </div>
    </div>
  </Page>;
}

function DownloadsSection({ active, state, act, busy }: Props) {
  const dateFormat = useDownloadDateFormat(state);
  const isDefault = state.downloadsDir === state.defaultDownloadsDir;
  return <Page section="downloads" title={t('set.downloads.title')} hidden={!active}>
    <div class="group">
      <h3>{t('set.downloads.location')}</h3>
      <div class="card">
        <div class="row">
          <div class="label">
            <b id="downloads-dir">{state.downloadsDir}</b>
            {isDefault && <small>{t('set.downloads.defaultHint')}</small>}
          </div>
          <div class="downloads-dir-actions">
            <button type="button" id="downloads-open" class="btn" onClick={() => void cave.revealDownloadsDir()}><Icon name="folder-open" />{t('set.downloads.open')}</button>
            <button type="button" id="downloads-choose" class="btn" disabled={busy.has('downloads-dir')} onClick={() => act(() => cave.chooseDownloadsDir(), 'downloads-dir')}>{t('set.downloads.choose')}</button>
            <button type="button" id="downloads-reset" class="btn" disabled={isDefault || busy.has('downloads-dir')} onClick={() => act(() => cave.resetDownloadsDir(), 'downloads-dir')}>{t('set.downloads.reset')}</button>
          </div>
        </div>
      </div>
    </div>
    <div class="group">
      <div class="check-heading"><h3>{t('set.downloads.list')}</h3>{state.downloads.some(d => d.state !== 'progressing') && <button onClick={() => state.downloads.filter(d => d.state !== 'progressing').forEach(d => void cave.downloadAction(d.id, 'remove'))}>{t('downloads_clear')}</button>}</div>
      <div class="card">
        {!state.downloads.length && <Empty icon="download" title={t('downloads_empty')} />}
        <ul id="downloads" class="downloads">
          {state.downloads.map(d => {
            const status = d.state === 'progressing'
              ? `${d.paused ? t('download_paused') + ' · ' : ''}${d.total ? Math.round(d.received / d.total * 100) : 0}%`
              : { completed: t('set.downloads.completed'), cancelled: t('set.downloads.cancelled'), interrupted: t('set.downloads.interrupted') }[d.state];
            return <li class="row" key={d.id}><Icon name="file" />
              <span class="download-copy">
                <span class="name" title={d.name}>{d.name}</span>
                <span class="state">{status}</span>
                <span class="state"><DownloadTime started={d.started} format={dateFormat} /></span>
                <DownloadFileStatus download={d} />
              </span>
              <DownloadActions download={d} />
            </li>;
          })}
        </ul>
      </div>
    </div>
  </Page>;
}

function AppearanceSection({ active, state }: Props) {
  const [dark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => { const media = matchMedia('(prefers-color-scheme: dark)'); const change = () => setDark(media.matches); media.addEventListener('change', change); return () => media.removeEventListener('change', change); }, []);
  const [kind, setKind] = useState<SearchEngine['kind']>(state.searchEngine.kind);
  const [template, setTemplate] = useState(state.searchEngine.kind === 'custom' ? state.searchEngine.template : '');
  const [error, setError] = useState<'invalid' | 'failed' | null>(null);
  const form = useRef<HTMLDivElement>(null);
  const dirty = useRef(false);
  const latest = useRef(state.searchEngine);
  latest.current = state.searchEngine;
  const sync = (engine: SearchEngine) => {
    setKind(engine.kind);
    setTemplate(engine.kind === 'custom' ? engine.template : '');
  };
  useEffect(() => {
    if (!dirty.current && !form.current?.contains(document.activeElement)) sync(state.searchEngine);
  }, [state.searchEngine]);
  const save = async (engine: SearchEngine) => {
    if (!isSearchEngine(engine)) { setError('invalid'); dirty.current = true; return; }
    try {
      if (!await cave.setSearchEngine(engine)) throw new Error();
      dirty.current = false; setError(null);
    } catch { dirty.current = true; setError('failed'); }
  };
  return <Page section="appearance" title={t('set.appearance.title')} hidden={!active}>
    <div class="group">
      <h3>{t('set.appearance.colors')}</h3>
      <div class="card">
        <Row title={t('set.appearance.mode')} hint={state.theme === 'system' ? t('set.appearance.following', { mode: t(dark ? 'set.appearance.dark' : 'set.appearance.light') }) : t(state.theme === 'dark' ? 'set.appearance.alwaysDark' : 'set.appearance.alwaysLight')}><ThemePicker value={state.theme} onChange={mode => cave.setTheme(mode)} label={t('set.appearance.mode')} /></Row>
        <Row title={t('set.appearance.accent')} hint={<>{t('set.appearance.currentAccent', { name: t(`set.accent.${state.accent}`) })}{state.accent === 'teal' ? t('set.appearance.defaultAccent') : ''}</>}><div class="accent-picker" role="radiogroup" aria-label={t('set.appearance.accent')}>{ACCENTS.map(accent => <label class={`swatch ${accent}`} title={t(`set.accent.${accent}`)}><input type="radio" name="accent" value={accent} aria-label={t(`set.accent.${accent}`)} checked={state.accent === accent} onChange={() => cave.setAccent(accent)} /><span /></label>)}</div></Row>
      </div>
    </div>
    <div class="group">
      <h3>{t('set.appearance.tabs')}</h3>
      <div class="card" id="tab-layout">
        <Row label lead={<Icon name="panel-top" />} title={t('set.appearance.top')} hint={t('set.appearance.topHint')}><input type="radio" name="tabLayout" value="top" checked={state.tabLayout === 'top'} onChange={() => cave.setTabLayout('top')} /></Row>
        <Row label lead={<Icon name="panel-left" />} title={t('set.appearance.side')} hint={t('set.appearance.sideHint')}><input type="radio" name="tabLayout" value="side" checked={state.tabLayout === 'side'} onChange={() => cave.setTabLayout('side')} /></Row>
      </div>
      <div class="card"><Row label title={t('set.restoreSession')}><input id="restore-session" type="checkbox" class="switch" checked={state.restoreSession} onChange={e => cave.setRestoreSession(e.currentTarget.checked)} /></Row></div>
    </div>
    <div class="group"><div class="card">
      <Row label title={t('set.appearance.showTime')}><input type="checkbox" class="switch" checked={state.showTime} onChange={e => cave.setShowTime(e.currentTarget.checked)} /></Row>
      <Row label title={t('set.appearance.clock24Hour')}><input type="checkbox" class="switch" checked={state.clock24Hour} onChange={e => cave.setClock24Hour(e.currentTarget.checked)} /></Row>
    </div></div>
    <div class="group"><h3>{t('set.appearance.language')}</h3><div class="card"><Row label title={t('set.appearance.language')}><select id="ui-locale" value={state.localePreference} onChange={e => cave.setLocale(e.currentTarget.value as LocalePreference)}><option value="system">{t('set.appearance.system')}</option><option value="zh">{t('set.appearance.chinese')}</option><option value="en">English</option></select></Row></div></div>
    <div class="group" ref={form} onFocusOut={() => {
      setTimeout(() => { if (!form.current?.contains(document.activeElement) && !dirty.current) sync(latest.current); }, 0);
    }}>
      <h3>{t('set.search.title')}</h3><div class="card">
        <Row label title={t('set.search.title')}><select value={kind} onChange={e => {
          const next = e.currentTarget.value as SearchEngine['kind']; setKind(next); setError(null);
          if (next === 'custom') dirty.current = true;
          else void save({ kind: next });
        }}>{SEARCH_PRESETS.map(p => <option value={p.id}>{p.label}</option>)}<option value="custom">{t('set.search.custom')}</option></select></Row>
        {kind === 'custom' && <form onSubmit={e => { e.preventDefault(); void save({ kind: 'custom', template }); }}>
          <Row label title={t('set.search.template')}><input value={template} onInput={e => { dirty.current = true; setTemplate(e.currentTarget.value); setError(null); }} /></Row>
          <div class="row end"><button class="btn primary" type="submit" disabled={!template.trim() || (state.searchEngine.kind === 'custom' && state.searchEngine.template === template)}>{t('set.env.save')}</button></div>
        </form>}
        {error && <p class="search-error" role="alert">{error === 'invalid' ? t('set.search.invalid', { query: '{query}' }) : t('set.search.failed')}</p>}
      </div>
    </div>
  </Page>;
}

function AdvancedSection({ active, data, act, busy }: Props) {
  return <Page section="advanced" title={t('set.advanced.title')} hidden={!active}>
    <div class="card">
      <Row title={t('set.advanced.folder')} hint={<span id="profile-dir">{data.profileDir}</span>}><button id="reveal" onClick={() => cave.revealProfileDir()} class="btn"><Icon name="folder-open" />{t('set.advanced.open')}</button></Row>
      <Row label title={t('set.advanced.saveLog')}><input id="save-diagnostic-log" type="checkbox" class="switch" checked={data.saveDiagnosticLog} disabled={busy.has('save-diagnostic-log')} onChange={e => { const enabled = e.currentTarget.checked; void act(() => cave.setSaveDiagnosticLog(enabled), 'save-diagnostic-log'); }} /></Row>
      <div class="row end"><button id="export-diagnostic-log" type="button" class="btn" disabled={busy.has('export-diagnostic-log')} onClick={() => act(() => cave.exportDiagnosticLog(), 'export-diagnostic-log')}>{t('set.advanced.exportLog')}</button></div>
    </div>
  </Page>;
}

function formatUpdateError(err: UpdateError, hasRelease: boolean): string {
  const prefix = hasRelease ? 'set.about.updateErrorPrefix' : 'set.about.errorPrefix';
  switch (err.kind) {
    case 'rateLimit': return t(prefix, { reason: t('set.about.errRateLimit', { status: err.status }) });
    case 'http': return t(prefix, { reason: t('set.about.errHttp', { status: err.status }) });
    case 'timeout': return t(prefix, { reason: t('set.about.errTimeout') });
    case 'network': return t(prefix, { reason: t('set.about.errNetwork') });
    case 'invalid': return t(prefix, { reason: t('set.about.errInvalid') });
    case 'gateClosed': return t('set.about.errGateClosed');
    case 'noAsset': return t('set.about.errNoAsset');
    case 'checksum': return t('set.about.errChecksum');
    case 'signature': return t('set.about.errSignature');
    case 'extract': return t('set.about.errExtract');
    case 'install': return t('set.about.errInstall');
    case 'otherProfilesRunning': return t('set.about.errOtherProfilesRunning', { count: err.count });
  }
  return err satisfies never;
}

function AboutProgress({ progress }: { progress: ShellState['update']['progress'] }) {
  const received = progress?.received ?? 0;
  const total = progress?.total ?? 0;
  const percent = total > 0 ? Math.min(100, received / total * 100) : null;
  const meta = percent === null
    ? t('set.about.progressUnknown', { received: formatBytes(received) })
    : t('set.about.progressKnown', { received: formatBytes(received), total: formatBytes(total), percent: Math.floor(percent) });

  return <div class="about-progress-row">
    <div class="about-progress" role="progressbar" aria-labelledby="update-status" aria-valuenow={percent ?? undefined} aria-valuetext={meta}>
      <div class="about-progress-fill" style={percent === null ? undefined : { transform: `scaleX(${percent / 100})` }} />
    </div>
    <small class="about-progress-meta" aria-hidden="true">{meta}</small>
  </div>;
}

const restartUpdate = { status: 'set.about.statusReadyRestart', label: 'set.about.restartInstall', icon: 'rotate-cw' } as const;
const revealUpdate = { status: 'set.about.statusReadyPackage', label: 'set.about.revealPackage', icon: 'folder-open' } as const;
const updateInstallActions = {
  'mac-app': restartUpdate,
  'mac-dmg': { status: 'set.about.statusReadyInstaller', label: 'set.about.openInstaller', icon: 'external-link' },
  'win-nsis': restartUpdate,
  'win-portable': revealUpdate,
  manual: revealUpdate,
} as const;

function AboutSection({ active, state, data, act, busy }: Props) {
  const u = state.update;
  const { available, selectedAsset, ready, downloadRoute } = u;
  const checking = u.status === 'checking' || busy.has('check-updates');
  const downloading = u.status === 'downloading';
  const verifying = u.status === 'verifying';
  const installing = u.status === 'installing';
  const failed = u.status === 'error';
  const installAction = ready ? updateInstallActions[ready.installMode] : null;
  const installBusy = busy.has('install-update');
  const downloadBusy = busy.has('download-update') || busy.has('cancel-update');
  const actionsBusy = checking || downloadBusy || installBusy;
  const offerRelease = available && (u.status === 'available' || failed);
  const showInstall = installAction && (u.status === 'ready' || installing || failed);
  const showDownload = offerRelease && selectedAsset && downloadRoute && !showInstall;
  const showRelease = offerRelease || (u.status === 'ready' && available) || (failed && showInstall);
  const showCheck = !downloading && !verifying && !installing && (failed || !showInstall || !showRelease);
  const size = selectedAsset?.asset.size ?? 0;
  const sizeHint = u.status === 'available' && downloadRoute && size > 0 && t('set.about.downloadSize', { size: formatBytes(size) });
  const routeHint = selectedAsset && !ready && (u.status === 'available' || failed)
    && (!downloadRoute ? t('set.about.downloadGateHint') : downloadRoute === 'direct' && t('set.about.downloadDirectHint'));
  const availableHint = [sizeHint, routeHint].filter(Boolean).join(' · ');
  const viaText = u.via === 'proxy' ? t('set.about.checkedViaProxy') : u.via === 'direct' ? t('set.about.checkedDirect') : '';
  const timeText = u.checkedAt ? formatTime(new Date(u.checkedAt), state.systemTimezone, state.clock24Hour) : '';
  const metaSuffix = [viaText, timeText].filter(Boolean).join(' · ');

  let statusText = t('set.about.statusIdle');
  if (checking) statusText = t('set.about.statusChecking');
  else if (u.status === 'available' && available) statusText = [t(available.prerelease ? 'set.about.statusAvailablePre' : 'set.about.statusAvailable', { tag: available.tag }), viaText].filter(Boolean).join(' · ');
  else if (u.status === 'latest') statusText = [t('set.about.statusLatest'), metaSuffix].filter(Boolean).join(' · ');
  else if (downloading) statusText = t('set.about.statusDownloading');
  else if (verifying) statusText = t('set.about.statusVerifying');
  else if (u.status === 'ready' && ready && installAction) statusText = t(installAction.status, { tag: ready.tag });
  else if (installing) statusText = t('set.about.statusInstalling');
  else if (failed && u.error) statusText = formatUpdateError(u.error, !!available);

  const statusClass = checking ? undefined : failed ? 'about-error' : u.status === 'ready' ? 'about-ready' : u.status === 'available' ? 'about-available' : undefined;

  return <Page section="about" title={t('set.about.title')} hidden={!active}>
    <div class="about-head">
      <div class="about-mark"><Mark size={28} /></div>
      <div class="about-identity">
        <div class="about-name-row"><strong>Anyu</strong><span class="about-version">v{u.currentVersion}</span></div>
        <p>{t('set.about.tagline')}</p>
      </div>
    </div>
    <div class="group">
      <h3>{t('set.about.updatesHeading')}</h3>
      <div class="card">
        <div class="row about-update-row">
          <div class="label">
            <b>{t('set.about.currentVersion', { version: `v${u.currentVersion}` })}</b>
            <small id="update-status" class={statusClass} role="status">{statusText}</small>
            {availableHint && <small class="about-hint">{availableHint}</small>}
          </div>
          <div class="about-actions">
            {showDownload && <button type="button" id="download-update" class="btn primary" disabled={actionsBusy} onClick={() => act(() => cave.downloadUpdate(), 'download-update')}><Icon name="download" />{t(failed ? 'set.about.retryDownload' : 'set.about.downloadNow')}</button>}
            {(downloading || verifying) && <button type="button" id="cancel-update" class="btn" disabled={verifying || busy.has('cancel-update')} onClick={() => act(() => cave.cancelUpdateDownload(), 'cancel-update')}>{t('cancel')}</button>}
            {showInstall && <button type="button" id="install-update" class="btn primary" disabled={installing || actionsBusy} onClick={() => act(() => cave.installUpdate(), 'install-update')}><Icon name={installAction.icon} />{t(failed ? 'set.about.retryInstall' : installAction.label)}</button>}
            {showRelease && <button type="button" id="open-update-release" class={showDownload || showInstall ? 'btn' : 'btn primary'} disabled={actionsBusy} onClick={() => void cave.openUpdateUrl(available?.url)}><Icon name="external-link" />{t('set.about.openRelease')}</button>}
            {showCheck && <button type="button" id="check-updates" class="btn" disabled={actionsBusy} onClick={() => act(() => cave.checkForUpdates(), 'check-updates')}>{t(available || failed || ready ? 'set.about.recheck' : 'set.about.checkNow')}</button>}
          </div>
        </div>
        {downloading && <AboutProgress progress={u.progress} />}
        <Row label title={t('set.about.autoCheck')} hint={t('set.about.autoCheckHint')}>
          <input id="auto-check-updates" type="checkbox" class="switch" checked={u.autoCheck} disabled={verifying || installing || installBusy} onChange={e => void cave.setAutoCheckUpdates(e.currentTarget.checked)} />
        </Row>
      </div>
    </div>
    <div class="group">
      <h3>{t('set.about.infoHeading')}</h3>
      <div class="card">
        <Row title={t('set.about.repo')} hint="github.com/5nix/anyu-browser">
          <button type="button" class="btn" onClick={() => void cave.openUpdateUrl(GITHUB_REPO_URL)}><Icon name="external-link" />{t('set.about.openRepo')}</button>
        </Row>
        <Row title={t('set.about.runtime')} hint={`Electron ${data.runtime.electron} · Chromium ${data.runtime.chrome} · mihomo ${data.runtime.mihomo}`} />
        <Row title={t('set.about.license')} hint={t('set.about.licenseDetail')} />
      </div>
    </div>
  </Page>;
}

const sections: Record<SettingsSection, typeof OverviewSection> = {overview: OverviewSection, nodes: NodesSection, env: EnvSection, privacy: PrivacySection, downloads: DownloadsSection, appearance: AppearanceSection, advanced: AdvancedSection, about: AboutSection};

export function SettingsView() {
  const state = useCave();
  const [data, setData] = useState<PanelData | null>(null), [checks, setChecks] = useState<CheckItem[]>([]);
  const [selectedSection, setSection] = useState<SettingsSection | null>(null), [notice, setNotice] = useState<{ text: string; failed: boolean } | null>(null);
  const section = selectedSection ?? state?.settingsSection ?? 'overview';
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const [updateDismissedTag, setUpdateDismissedTag] = useState<string | null>(null);
  const contentRef = useRef<HTMLElement>(null);
  const refresh = async () => { const next = await cave.panelData(); if (next) setData(next); };
  const runChecks = async () => { const next = await cave.runChecks(); if (Array.isArray(next)) setChecks(next); };
  const act = async (fn: () => Promise<unknown>, key?: string) => { if (key) setBusy(prev => new Set(prev).add(key)); try { await fn(); setNotice(null); } catch (err: any) { setNotice({ text: errorText(err), failed: true }); } finally { if (key) setBusy(prev => { const next = new Set(prev); next.delete(key); return next; }); await refresh(); } };
  const confirm = (title: string, body: string, ok: string, danger = false) => new Promise<boolean>(resolve => setDialog({title, body, ok, danger, resolve}));
  useEffect(() => { cave.on('section', setSection); void refresh(); void runChecks(); }, []);
  useEffect(() => { if (state) void refresh(); }, [state]);
  useEffect(() => { if (state) void runChecks(); }, [state?.gate.state, state?.locale]);
  useEffect(() => { setNotice(state?.notice ? { text: state.notice, failed: false } : null); }, [state?.notice]);
  useEffect(() => { contentRef.current?.scrollTo(0, 0); void refresh(); }, [section]);
  if (!state || !data) return null;
  const u = state.update;
  const hasUpdate = !!u.ready || (!!u.available && ['available', 'downloading', 'verifying', 'ready'].includes(u.status));
  const updateTag = u.ready?.tag ?? u.available?.tag;
  const showUpdateBanner = hasUpdate && !!updateTag && section !== 'about' && updateDismissedTag !== updateTag;
  const updateBanner = u.status === 'ready' && u.ready
    ? t('set.about.bannerReady', { tag: u.ready.tag })
    : updateTag && t(u.available?.prerelease ? 'set.about.bannerPre' : 'set.about.banner', { tag: updateTag });
  const nav: [SettingsSection, string, string][] = [['overview','shield-check',t('set.overview.title')], ['nodes','network',t('set.nodes.title')], ['env','fingerprint',t('set.env.title')], ['privacy','database',t('set.privacy.title')], ['downloads','download',t('set.downloads.title')], ['appearance','palette',t('set.appearance.title')], ['advanced','wrench',t('set.advanced.title')], ['about','info',t('set.about.title')]];
  return <><nav id="nav" aria-label={t('set.nav.label')}><h1>{t('set.nav.settings')}</h1>{nav.map(([id, icon, label]) => <a data-section={id} tabIndex={0} role="button" aria-current={section === id ? 'page' : undefined} class={section === id ? 'current' : ''} onClick={() => setSection(id)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSection(id); } }}><Icon name={icon} /><span>{label}</span>{id === 'about' && hasUpdate && <span class="nav-dot" aria-hidden="true" />}</a>)}</nav><main ref={contentRef} id="content">
    {notice && <Notice id="notice" tone={notice.failed ? 'danger' : 'warn'} sticky onClose={() => setNotice(null)}>{notice.text}</Notice>}
    {data.restartNeeded && <Notice id="restart-banner" icon="rotate-cw" actions={<button id="restart-app" class="btn" onClick={() => cave.restart()}>{t('set.restart.now')}</button>}>{t('set.restart.banner')}</Notice>}
    {showUpdateBanner && <Notice id="update-banner" tone="info" onClose={() => setUpdateDismissedTag(updateTag ?? null)} actions={<button type="button" class="btn" onClick={() => setSection('about')}>{t('set.about.bannerView')}</button>}>{updateBanner}</Notice>}
    {Object.entries(sections).map(([id, Component]) => <Component active={section === id} state={state} data={data} act={act} confirm={confirm} checks={checks} runChecks={runChecks} busy={busy} />)}</main><Dialog request={dialog} onClose={() => setDialog(null)} /></>;
}
