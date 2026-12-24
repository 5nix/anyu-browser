import { ACCENTS, type Accent } from '../../shared/appearance.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Permission, CheckItem, MonitorUrlTestResult, PanelData, SearchEngine, SettingsSection, ShellState, StorageReport, UpdateError } from '../../shared/ipc.ts';
import { MAX_MONITOR_URLS, type Profile, type SubscriptionVia } from '../../shared/profile.ts';
import { availableMonitorPresets, DEFAULT_TRACE_URL, monitorHttpsUrl, monitorTraceSuggestion, TRACE_PATH } from '../../shared/monitor-urls.ts';
import { DEFAULT_PROFILE_ID, MAX_PROFILE_NAME_LENGTH } from '../../shared/profiles.ts';
import { formatTime, t, setLocale, type LocalePreference } from '../../shared/i18n/index.ts';
import { SEARCH_PRESETS, isSearchEngine, subscriptionFetchBlock } from '../../shared/url.ts';
import { GITHUB_REPO_URL } from '../../shared/updates.ts';
import { builtinUa, uaModeLabel, type UaPreference } from '../../shared/ua.ts';
import { switchText } from '../../shared/switch.ts';
import { cave } from '../bridge.ts';
import { DownloadActions, DownloadFileStatus, DownloadTime, useDownloadDateFormat } from '../download-row.tsx';
import { ConditionList, GateSummary, gateStatus, regionName } from '../gate-status.tsx';
import { Icon, useCave } from '../ui/index.tsx';
import { ExternalCredentials, ExternalEndpoint, NodeList, ThemePicker, protocol, type ExternalDraft } from '../proxy-controls.tsx';
import type { DialogRequest } from '../ui/dialog.tsx';


function SettingsDialog({ request, onClose }: { request: DialogRequest | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (request && ref.current && !ref.current.open) { ref.current.returnValue = ''; ref.current.showModal(); } }, [request]);
  return <dialog id="confirm" ref={ref} onClose={() => { request?.resolve(ref.current?.returnValue === 'ok'); onClose(); }}>
    <form method="dialog"><h2 id="confirm-title">{request?.title}</h2><p id="confirm-body">{request?.body}</p>
      <div class="actions"><button value="cancel" class="btn" autoFocus>{t('set.dialog.cancel')}</button><button id="confirm-ok" value="ok" class={request?.danger ? 'btn primary danger' : 'btn primary'}>{request?.ok}</button></div>
    </form>
  </dialog>;
}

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
  // Option B's fix for a wrong exit: nodes already seen exiting in the right country, or changing the profile to the country observed.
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
  return <section data-section="overview" class="entering" hidden={!active}>
    <h2>{t('set.overview.title')}</h2>
    <GateSummary st={st} title={title} reason={state.gate.reason} titleId="gate-title" reasonId="gate-reason" busy={busy.has('pause')} onToggle={() => act(() => st === 'paused' ? cave.resume() : cave.pause(), 'pause')} />
    <div class="setup-row">
      <Icon name="list-checks" />
      <div class="label"><b>{t('set.overview.setupTitle')}</b><small>{t('set.overview.setupHint')}</small></div>
      <button id="restart-setup" class="btn primary" disabled={busy.has('restart-setup') || !!data.profileError} onClick={() => act(() => cave.restartSetup(), 'restart-setup')}>{t('set.overview.setupButton')}</button>
    </div>
    <div class="group"><div class="check-heading"><h3>{t('set.conditions.title')}</h3><button id="restart" disabled={busy.has('restart') || st === 'paused'} onClick={() => act(() => cave.restartAndCheck(), 'restart')}>{t('set.overview.recheck')}</button></div>
      <ConditionList st={st} rows={rows} />
      {failed.length > 0 && (mismatch ? exitFix() : <div class="condition-fix" id="condition-fix"><p>{state.gate.reason}</p>{fixes.map((fix, i) => <button class={i === 0 ? 'btn primary' : 'btn'} disabled={fix.key === 'recheck' && busy.has('restart')} onClick={fix.run}>{fix.label}</button>)}</div>)}
    </div>
    <div class="group"><div class="check-heading"><h3>{t('set.overview.checks')} <span id="score">{t('set.overview.score', {passed: checks.filter(i => i.pass).length, total: checks.length})}</span></h3><button id="run-checks" disabled={busy.has('run-checks')} onClick={() => act(runChecks, 'run-checks')}>{t('set.overview.run')}</button><button id="copy" disabled={busy.has('copy')} onClick={() => act(async () => { await cave.copyReport(); setCopied(true); setTimeout(() => setCopied(false), 1500); }, 'copy')}>{copied ? t('set.overview.copied') : t('set.overview.copy')}</button></div>
      <div id="checks">{groups.map(group => { const items = checks.filter(i => group.ids.includes(i.id)); return <details class="check-group" open={items.some(i => !i.pass)}><summary><Icon name={group.icon} /><b>{group.name}</b><span class={items.some(i => !i.pass) ? 'failed-count' : ''}>{items.some(i => !i.pass) ? t('set.conditions.failed', {count: items.filter(i => !i.pass).length}) : t('set.conditions.passed', {count: items.filter(i => i.pass).length})}</span><Icon name="chevron-right" /></summary><ol class="checks">{items.map(i => <li><span class={`mark ${i.pass ? 'pass' : 'fail'}`}>{i.pass ? '✓' : '✗'}</span><span>{i.title}</span>{!i.pass && <span class="detail">{i.detail}</span>}</li>)}</ol></details>; })}</div>
    </div>
  </section>;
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
      <button id="save-monitor" class="btn primary" disabled={saving} onClick={save}>{t('set.nodes.saveMonitor')}</button>
    </div>
  </div>;
}

// Source cards and rows are derived from the same state sent by the main process.
function NodesSection({ active, state, data, act, confirm, busy }: Props) {
  const [editor, setEditor] = useState(false), [subUrl, setSubUrl] = useState(''), [subVia, setSubVia] = useState<SubscriptionVia>('direct');
  const [pasteOpen, setPasteOpen] = useState(false), [pasteText, setPasteText] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null), [name, setName] = useState('');
  const [editingSource, setEditingSource] = useState<string | null>(null), [replacement, setReplacement] = useState('');
  const nodes = data.nodes.nodes, selected = data.nodes.selected;
  const mode = data.profile.connectionMode;
  const [ext, setExt] = useState<ExternalDraft>(() => ({ ...data.profile.externalProxy, port: data.profile.externalProxy.port ? String(data.profile.externalProxy.port) : '' }));
  const setExtField = (key: keyof ExternalDraft, value: string) => setExt(prev => ({ ...prev, [key]: value }));
  const [collapsedDraft, setCollapsedDraft] = useState<string[] | null>(null);
  const collapsedSources = collapsedDraft ?? data.collapsedSources;
  const toggleSource = (id: string) => {
    const next = collapsedSources.includes(id) ? collapsedSources.filter(source => source !== id) : [...collapsedSources, id];
    setCollapsedDraft(next);
    void act(() => cave.setCollapsedSources(next)).finally(() => setCollapsedDraft(current => current === next ? null : current));
  };
  const infoTip = (detail: string) => <span class="info-tip" tabIndex={0} aria-label={t('set.nodes.details')} onClick={e => { e.preventDefault(); e.stopPropagation(); }}><Icon name="info" /><span class="info-pop">{detail}</span></span>;
  const connRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (connRef.current?.contains(document.activeElement)) return;
    const p = data.profile.externalProxy;
    setExt({ ...p, port: p.port ? String(p.port) : '' });
  }, [data.profile]);
  const saveConnection = () => act(() => cave.updateProfile({
    externalProxy: { ...ext, protocol: ext.protocol as 'socks5' | 'http', host: ext.host.trim(), port: Number(ext.port) || 0 },
  }), 'connection');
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
    setPasteOpen(false);
    if (editor) {
      editorRef.current?.scrollIntoView({ block: 'nearest' });
      editorRef.current?.querySelector<HTMLInputElement>('#sub-url')?.focus();
    } else setEditor(true);
  };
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
  const pasteEditor = <div id="paste" ref={pasteRef} class="source-editor"><div class="editor-paste"><textarea id="paste-text" value={pasteText} onInput={e => setPasteText(e.currentTarget.value)} rows={6} placeholder={t('set.nodes.placeholder')} spellcheck={false}></textarea><div class="end"><button class="btn" onClick={() => setPasteOpen(false)}>{t('set.dialog.cancel')}</button><button id="paste-import" class="btn primary" disabled={!pasteText.trim() || busy.has('paste-import')} onClick={() => act(async () => { await cave.importSubscriptionText(pasteText); setPasteText(''); setPasteOpen(false); }, 'paste-import')}>{t('set.nodes.import')}</button></div></div></div>;
  return <section data-section="nodes" class="entering" hidden={!active}>
    {showHero && <div class="source-hero"><div class="hero-kicker">{t('set.nodes.noUsable')}</div><h3>{t('set.nodes.addOrImport')}</h3><div class="hero-url"><input aria-label={t('set.nodes.url')} value={subUrl} onInput={e => setSubUrl(e.currentTarget.value)} placeholder={t('set.nodes.urlPlaceholder')} spellcheck={false} /><button class="btn" disabled={subDisabled} onClick={fetchSubscription}>{t('set.nodes.fetchNodes')}</button></div>{subReason && <small>{subReason}</small>}<div class="hero-alternatives"><button class="btn" disabled={busy.has('import-file')} onClick={importFile}><Icon name="file-up" />{t('set.nodes.file')}</button><button class="btn" onClick={() => { setEditor(false); setPasteOpen(!pasteOpen); }}><Icon name="clipboard-paste" />{t('set.nodes.paste')}</button></div></div>}
    {showHero && pasteOpen && pasteEditor}
    <h2>{t('set.nodes.title')}</h2>
    <div class="group"><h3>{t('set.nodes.connection')}</h3>
    <div class="card" ref={connRef}>
      <label class="row"><div class="label conn-label"><b>{t('set.nodes.modeSystem')}</b><small>{t('set.nodes.modeSystemHint')} {infoTip(t('set.nodes.modeSystemDetail'))}</small></div><input type="radio" name="connection-mode" checked={mode === 'system'} disabled={busy.has('connection')} onChange={() => act(() => cave.updateProfile({ connectionMode: 'system' }), 'connection')} /></label>
      <label class="row"><div class="label conn-label"><b>{t('set.nodes.modeIndependent')}</b><small>{t('set.nodes.modeIndependentHint')} {infoTip(t('set.nodes.modeIndependentDetail'))}</small></div><input type="radio" name="connection-mode" checked={mode === 'independent'} disabled={busy.has('connection') || cave.platform !== 'win32'} onChange={() => act(() => cave.updateProfile({ connectionMode: 'independent' }), 'connection')} /></label>
      <label class="row"><div class="label conn-label"><b>{t('set.nodes.modeExternal')}</b><small>{t('set.nodes.modeExternalHint')} {infoTip(t('set.nodes.modeExternalDetail'))}</small></div><input type="radio" name="connection-mode" checked={mode === 'external'} disabled={busy.has('connection')} onChange={() => act(() => cave.updateProfile({ connectionMode: 'external' }), 'connection')} /></label>
      {mode === 'external' && <div class="source-editor">
        <p><small>{t('set.nodes.externalActive')}</small></p>
        <ExternalEndpoint value={ext} set={setExtField} fieldClass="editor-field" />
        <ExternalCredentials value={ext} set={setExtField} fieldClass="editor-field" />
        <div class="editor-actions"><button id="save-connection" class="btn primary" disabled={busy.has('connection')} onClick={saveConnection}>{t('set.nodes.saveConnection')}</button></div>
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
          {renaming === source.id ? <><button class="btn link source-save" disabled={!name.trim()} onClick={() => act(async () => { await cave.renameSource(source.id, name); setRenaming(null); })}>{t('set.nodes.saveName')}</button><button class="icon-btn sm" aria-label={t('set.nodes.close')} onClick={() => setRenaming(null)}><Icon name="x" /></button></> : <>
          <button class="btn link source-delay" disabled={busy.has(delayKey) || !rows.length || mode === 'external'} onClick={() => act(() => cave.testDelays(source.id), delayKey)}><Icon name="zap" />{t('set.nodes.delays')}</button>
          <button class="btn link source-update" disabled={busy.has(source.id) || (source.origin.kind === 'subscription' && source.origin.via === 'proxy' && !gateOpen)} onClick={() => {
            if (source.origin.kind === 'subscription') void act(() => cave.updateSource(source.id), source.id);
            else if (source.origin.kind === 'file') void act(() => cave.updateSourceFile(source.id), source.id);
            else { if (collapsed) toggleSource(source.id); setReplacement(''); setEditingSource(source.id); }
          }}>{t(source.origin.kind === 'subscription' ? 'set.nodes.update' : 'set.nodes.reimport')}</button>
          <button class="icon-btn sm source-rename" aria-label={t('set.nodes.rename')} title={t('set.nodes.rename')} onClick={() => { setName(source.name); setRenaming(source.id); }}><Icon name="pencil" /></button><button class="icon-btn sm source-remove" aria-label={t('set.nodes.remove')} title={t('set.nodes.remove')} onClick={() => void remove(source.id, source.name)}><Icon name="trash-2" /></button></>}
        </header>
        <div class="source-body" id={bodyId} hidden={collapsed}>{editingSource === source.id && <div class="editor-paste"><textarea value={replacement} onInput={e => setReplacement(e.currentTarget.value)} rows={6} placeholder={t('set.nodes.placeholder')} spellcheck={false}></textarea><div class="end"><button class="btn" onClick={() => setEditingSource(null)}>{t('set.dialog.cancel')}</button><button class="btn primary" disabled={!replacement.trim()} onClick={() => act(async () => { await cave.updateSourceText(source.id, replacement); setEditingSource(null); }, source.id)}>{t('set.nodes.update')}</button></div></div>}<NodeList rows={rows} locale={state.locale} isSelected={isSelected} onSelect={n => void select(n)} /></div>
      </div>;
    })}
    <div class="new-source"><Icon name="plus" /><b>{t('set.nodes.newSource')}</b><button id="add-source" class="btn" onClick={openSourceEditor}><Icon name="link" />{t('set.nodes.url')}</button><button class="btn" disabled={busy.has('import-file')} onClick={importFile}><Icon name="file-up" />{t('set.nodes.file')}</button><button class="btn" onClick={() => { setEditor(false); setPasteOpen(!pasteOpen); }}><Icon name="clipboard-paste" />{t('set.nodes.paste')}</button></div>
    {editor && <div id="source-editor" ref={editorRef} class="source-editor">
      <div class="editor-head"><div class="label"><b>{t('set.nodes.addTitle')}</b></div><button class="icon-btn sm" aria-label={t('set.nodes.close')} onClick={() => setEditor(false)}><Icon name="x" /></button></div>
      <label class="editor-field"><span>{t('set.nodes.url')}</span><input id="sub-url" value={subUrl} onInput={e => setSubUrl(e.currentTarget.value)} placeholder="https://…" spellcheck={false} /></label>
      <label class="editor-field"><span>{t('set.nodes.method')}</span><select id="sub-via" value={subVia} onChange={e => setSubVia(e.currentTarget.value as SubscriptionVia)}><option value="direct">{t('set.nodes.direct')}</option><option value="proxy">{t('set.nodes.proxy')}</option></select></label>
      <div class="editor-actions"><span class="editor-fetch">{subReason && <small id="sub-fetch-reason">{subReason}</small>}<button id="sub-fetch" class="btn primary" disabled={subDisabled} onClick={fetchSubscription}>{t('set.nodes.fetchNodes')}</button></span></div>
    </div>}
    {!showHero && pasteOpen && pasteEditor}
    </div>
  </section>;
}

function ProfilesGroup({ active, data, act, confirm, busy }: Pick<Props, 'active' | 'data' | 'act' | 'confirm' | 'busy'>) {
  const [creatingProfile, setCreatingProfile] = useState(false);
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
      <button type="button" class="btn" id="new-profile-toggle" onClick={() => setCreatingProfile(v => !v)}><Icon name="plus" />{t('set.profiles.new')}</button>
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
      <div class="editor-actions">
        <button type="button" class="btn" onClick={resetCreator}>{t('set.dialog.cancel')}</button>
        <button type="button" class="btn" disabled={!newProfileName.trim() || busy.has('create-profile')} onClick={() => create(false)}>{t('set.profiles.create')}</button>
        <button type="button" class="btn primary" disabled={!newProfileName.trim() || busy.has('create-profile')} onClick={() => create(true)}>{t('set.profiles.createAndLaunch')}</button>
      </div>
    </div>}
    <div class="card" id="profiles-list">
      {data.profiles.map(p => <div key={p.id} class="row profile-row" data-profile-id={p.id}>
        <span class={`swatch-dot ${p.accent}`} />
        <div class="label">
          {renamingProfile === p.id ? <div class="profile-rename-row">
            <input value={renameText} maxLength={MAX_PROFILE_NAME_LENGTH} spellcheck={false} onInput={e => setRenameText(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); saveRename(p.id); } if (e.key === 'Escape') setRenamingProfile(null); }} />
            <button type="button" class="btn link" disabled={!renameText.trim() || busy.has(`rename-${p.id}`)} onClick={() => saveRename(p.id)}>{t('set.nodes.saveName')}</button>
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
            <button type="button" class="btn primary" disabled={busy.has(`switch-${p.id}`)} onClick={() => act(() => cave.switchProfile(p.id), `switch-${p.id}`)}>{t('set.profiles.switch')}</button>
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

function EnvSection({ active, state, data, act, confirm, checks, runChecks, busy }: Props) {
  const values = (p: Profile) => ({ egressCountry:p.egressCountry, timezone:p.timezone, locale:p.locale, acceptLanguages:p.acceptLanguages.join(', '), platform:p.platform as string, latitude:p.geolocation ? String(p.geolocation.latitude) : '', longitude:p.geolocation ? String(p.geolocation.longitude) : '', accuracy:p.geolocation ? String(p.geolocation.accuracy) : '' });
  const [fields, setFields] = useState(() => values(data.profile));
  const [saved, setSaved] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => { if (!formRef.current?.contains(document.activeElement)) setFields(values(data.profile)); }, [data.profile]);
  const saveProfile = (e: Event) => { e.preventDefault(); const num = (s: string) => s.trim() === '' ? NaN : Number(s); const lat = num(fields.latitude), lon = num(fields.longitude), acc = num(fields.accuracy); void act(async () => { await cave.updateProfile({egressCountry:fields.egressCountry.trim(), timezone:fields.timezone.trim(), locale:fields.locale.trim(), acceptLanguages:fields.acceptLanguages.split(',').map(s => s.trim()).filter(Boolean), platform: fields.platform as Profile['platform'], geolocation:[lat,lon,acc].every(Number.isFinite) ? {latitude:lat,longitude:lon,accuracy:acc} : null}); (document.activeElement as HTMLElement)?.blur(); setSaved(true); setTimeout(() => setSaved(false), 1500); }, 'save'); };
  return <section data-section="env" class="entering" hidden={!active}>
    <h2>{t('set.env.title')}</h2>
    <p class="intro">{t('set.env.intro')}</p>
    <ProfilesGroup active={active} data={data} act={act} confirm={confirm} busy={busy} />
    <form ref={formRef} id="profile" onSubmit={saveProfile}>
      <h2 class="subheading">{t('set.env.current')}</h2>
      <div class="group">
        <h3>{t('set.env.region')}</h3>
        <div class="card">
          <label class="row"><div class="label"><b>{t('set.overview.country')}</b><small>{t('set.env.countryHint')}</small></div><input name="egressCountry" value={fields.egressCountry} onInput={e => setFields({...fields, egressCountry: e.currentTarget.value})} maxLength={2} placeholder={t('set.env.countryPlaceholder')} spellcheck={false} class="short" /></label>
          <label class="row"><div class="label"><b>{t('set.env.timezone')}</b><small>{t('set.env.timezoneHint')}</small></div><input name="timezone" value={fields.timezone} onInput={e => setFields({...fields, timezone: e.currentTarget.value})} list="zones" spellcheck={false} /></label>
          <div class="row"><div class="label"><b>{t('set.env.location')}</b><small>{t('set.env.locationHint')}</small></div>
            <div class="inline"><input name="latitude" value={fields.latitude} onInput={e => setFields({...fields, latitude: e.currentTarget.value})} placeholder={t('set.env.latitude')} inputMode="decimal" class="num" /><input name="longitude" value={fields.longitude} onInput={e => setFields({...fields, longitude: e.currentTarget.value})} placeholder={t('set.env.longitude')} inputMode="decimal" class="num" /><input name="accuracy" value={fields.accuracy} onInput={e => setFields({...fields, accuracy: e.currentTarget.value})} placeholder={t('set.env.accuracy')} inputMode="decimal" class="num" /></div></div>
        </div>
      </div>
      <div class="group">
        <h3>{t('set.env.languagePlatform')}</h3>
        <div class="card">
          <label class="row"><div class="label"><b>{t('set.env.language')}</b><small>{t('set.env.languageHint')}</small></div><input name="locale" value={fields.locale} onInput={e => setFields({...fields, locale: e.currentTarget.value})} spellcheck={false} /></label>
          <label class="row"><div class="label"><b>{t('set.env.acceptLabel')}</b><small>{t('set.env.acceptHint')}</small></div><input name="acceptLanguages" value={fields.acceptLanguages} onInput={e => setFields({...fields, acceptLanguages: e.currentTarget.value})} spellcheck={false} /></label>
          <label class="row"><div class="label"><b>{t('set.env.platform')}</b><small id="platform-hint">{t('set.env.platformHint', {platform: data.hostPlatform})}</small></div>
            <select name="platform" value={fields.platform} onInput={e => setFields({...fields, platform: e.currentTarget.value})}><option value="host">{t('set.env.host')}</option><option value="macos">macOS</option><option value="windows">Windows</option></select></label>
        </div>
      </div>
      <div class="savebar"><span id="profile-msg">{saved ? t('set.env.saved') : ''}</span><button class="btn primary" type="submit" disabled={busy.has('save')}>{t('set.env.save')}</button></div>
    </form>
    <datalist id="zones">{Intl.supportedValuesOf('timeZone').map(z => <option value={z} />)}</datalist>
  </section>;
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
      <div class="row"><div class="label"><b>{t('set.storage.cache')}</b><small>{t('set.storage.cacheHint')}</small></div>{cacheButton(own.id)}{size(own.cache)}</div>
      <div class="row"><div class="label"><b>{t('set.storage.siteData')}</b><small>{t('set.storage.siteDataHint')}</small></div>{size(own.siteData)}</div>
      <div class="row"><div class="label"><b>{t('set.storage.downloads')}</b><small>{t('set.storage.downloadsHint')}</small></div>
        <button type="button" class="btn" onClick={() => void (defaultDownloads ? cave.revealDownloadsDir() : cave.revealProfileDir(own.id))}><Icon name="folder-open" />{t(defaultDownloads ? 'set.storage.openDownloads' : 'set.storage.openFolder')}</button>{size(own.downloads)}</div>
      <div class="row"><div class="label"><b>{t('set.storage.other')}</b><small>{t('set.storage.otherHint')}</small></div>{size(own.other)}</div>
    </div>}
    {report && <div class="card storage-card" id="storage-sites">
      <div class="row storage-head"><div class="label"><b>{t('set.storage.sites')}</b><small>{t('set.storage.sitesHint')}</small></div></div>
      {!sites.length && <div class="row storage-empty">{t('set.storage.noSites')}</div>}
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

function PrivacySection({ active, state, data, act, confirm, checks, runChecks, busy }: Props) {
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
  return <section data-section="privacy" class="entering" hidden={!active}>
    <h2>{t('set.privacy.title')}</h2>
    <div class="group">
      <h3>{t('set.privacy.permissions')}</h3>
      <div class="card">
        <label class="row"><div class="label"><b>{t('set.privacy.local')}</b><small>{t('set.privacy.localHint')}</small></div><input type="checkbox" class="switch" id="allowPrivateNetwork" checked={data.profile.allowPrivateNetwork} onChange={e => act(() => cave.updateProfile({allowPrivateNetwork: e.currentTarget.checked}))} /></label>
      </div>
    </div>
    <div class="group">
      <h3>{t('set.privacy.notificationTitle')}</h3>
      <div class="card">
        {(['notifications', 'notificationBackground', 'notificationDesktop', 'notificationPreview', 'notificationBadge'] as const).map(key => {
          const hint = key === 'notifications' ? 'notificationHint' : key === 'notificationPreview' ? 'notificationPreviewHint' : key === 'notificationBadge' ? 'notificationBadgeHint' : null;
          const disabled = (key !== 'notifications' && !data.profile.notifications) || (key === 'notificationPreview' && !data.profile.notificationDesktop);
          return <label class="row" key={key}>
            <div class="label"><b>{t(`set.privacy.${key}`)}</b>{hint && <small>{t(`set.privacy.${hint}`)}</small>}</div>
            <input type="checkbox" class="switch" id={key} disabled={disabled} checked={data.profile[key]} onChange={e => act(() => cave.updateProfile({ [key]: e.currentTarget.checked }))} />
          </label>;
        })}
      </div>
    </div>
    <div class="group">
      <h3>{t('set.permissions.title')}</h3>
      <div class="card" id="site-permissions">
        {!data.permissions.length && <div class="row">{t('set.permissions.empty')}</div>}
        {data.permissions.map(p => <div class="row"><Icon name="shield-check" /><div class="label"><b>{p.origin}</b><small>{t(permissionLabels[p.permission])} · {t(p.decision === 'allow' ? 'set.permissions.allow' : 'set.permissions.deny')}</small></div><button class="icon-btn" title={t('set.permissions.remove')} aria-label={t('set.permissions.remove')} onClick={() => act(() => cave.removePermission(p.origin, p.permission))}><Icon name="trash-2" /></button></div>)}
      </div>
    </div>
    <div class="group">
      <h3>{t('set.ua.title')} <span class="hint">{t('set.ua.hint')}</span></h3>
      <div class="card" id="site-ua-list">
        {!data.uaOverrides.length && <div class="row">{t('set.ua.empty')}</div>}
        {data.uaOverrides.map(entry => <div class="row">
          <Icon name="globe" />
          <div class="label">
            <b>{entry.origin}</b>
            <small>{builtinUa(entry.origin) ? t('set.ua.builtin', { mode: uaModeLabel(builtinUa(entry.origin)!) }) : t('set.ua.defaultChromium')}</small>
          </div>
          <select aria-label={`${t('set.ua.title')} ${entry.origin}`} value={entry.mode} onChange={e => act(() => cave.setSiteUa(entry.origin, e.currentTarget.value as UaPreference))}>
            <option value="chromium">Chromium</option>
            <option value="chrome">Chrome</option>
            <option value="electron">Electron</option>
          </select>
          <button class="icon-btn" title={t('set.ua.reset')} aria-label={t('set.ua.reset')} onClick={() => act(() => cave.setSiteUa(entry.origin, 'default'))}><Icon name="trash-2" /></button>
        </div>)}
      </div>
    </div>
    <StorageGroup active={active} state={state} data={data} act={act} confirm={confirm} busy={busy} cleared={cleared} onCleared={onCleared} />
    <div class="group">
      <h3>{t('set.privacy.data')} <span class="hint">{t('set.privacy.dataHint')}</span></h3>
      <div class="card" id="clear-data">
        
        <label class="row">{t('clear_range')} <select value={range} onChange={e => setRange(e.currentTarget.value)}><option value="hour">{t('clear_hour')}</option><option value="day">{t('clear_day')}</option><option value="all">{t('clear_all')}</option></select></label>
        <label class="row">{t('clear_history')}<input type="checkbox" checked={history} onChange={e => setHistory(e.currentTarget.checked)} /></label>
        <label class="row">{t('clear_site_data')}<input type="checkbox" checked={siteData} onChange={e => setSiteData(e.currentTarget.checked)} /></label>
        <label class="row">{t('clear_cache')}<input type="checkbox" checked={cache} onChange={e => setCache(e.currentTarget.checked)} /></label>
        <label class="row">{t('clear_downloads')}<input type="checkbox" checked={downloads} onChange={e => setDownloads(e.currentTarget.checked)} /></label>
        <div class="row"><span>{t('clear_note')}</span><button class="btn" disabled={busy.has('clear-data') || !(history || siteData || cache || downloads)} onClick={clearData}>{t('clear_title')}</button></div>
      </div>
      <div class="card">
        <div class="row"><div class="label"><b>{t('set.privacy.current')}<span id="site-name">{host || '—'}</span></b><small>{t('set.privacy.currentHint')}</small></div><button id="clear-site" class="btn" disabled={!host || busy.has('clear-site')} onClick={clearSite}><Icon name="trash-2" />{t('set.privacy.clearSite')}</button></div>
        <div class="row"><div class="label"><b>{t('set.privacy.reset')}</b><small>{t('set.privacy.resetHint')}</small></div><button id="reset-env" disabled={busy.has('reset-env')} onClick={resetEnv} class="btn danger">{t('set.privacy.resetButton')}</button></div>
      </div>
    </div>
  </section>;
}

function DownloadsSection({ active, state, data, act, confirm, checks, runChecks, busy }: Props) {
  const dateFormat = useDownloadDateFormat(state);
  const isDefault = state.downloadsDir === state.defaultDownloadsDir;
  return <section data-section="downloads" class="entering" hidden={!active}>
    <h2>{t('set.downloads.title')}</h2>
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
      <h3>{t('set.downloads.list')}</h3>
      <div class="card">
        <ul id="downloads" class="downloads">
          {!state.downloads.length && <li class="empty">{t('downloads_empty')}</li>}
          {state.downloads.map(d => {
            const status = d.state === 'progressing'
              ? `${d.paused ? t('download_paused') + ' · ' : ''}${d.total ? Math.round(d.received / d.total * 100) : 0}%`
              : { completed: t('set.downloads.completed'), cancelled: t('set.downloads.cancelled'), interrupted: t('set.downloads.interrupted') }[d.state];
            return <li key={d.id}><Icon name="file" />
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
        {state.downloads.some(d => d.state !== 'progressing') && <button class="btn" onClick={() => state.downloads.filter(d => d.state !== 'progressing').forEach(d => void cave.downloadAction(d.id, 'remove'))}>{t('downloads_clear')}</button>}
      </div>
    </div>
  </section>;
}

function AppearanceSection({ active, state, data, act, confirm, checks, runChecks, busy }: Props) {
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
  return <section data-section="appearance" class="entering" hidden={!active}>
    <h2>{t('set.appearance.title')}</h2>
    <div class="group">
      <h3>{t('set.appearance.colors')}</h3>
      <div class="card">
        <div class="row"><div class="label"><b>{t('set.appearance.mode')}</b><small>{state.theme === 'system' ? t('set.appearance.following', { mode: t(dark ? 'set.appearance.dark' : 'set.appearance.light') }) : t(state.theme === 'dark' ? 'set.appearance.alwaysDark' : 'set.appearance.alwaysLight')}</small></div><ThemePicker value={state.theme} onChange={mode => cave.setTheme(mode)} label={t('set.appearance.mode')} /></div>
        <div class="row"><div class="label"><b>{t('set.appearance.accent')}</b><small>{t('set.appearance.currentAccent', { name: t(`set.accent.${state.accent}`) })}{state.accent === 'teal' ? t('set.appearance.defaultAccent') : ''}</small></div><div class="accent-picker" role="radiogroup" aria-label={t('set.appearance.accent')}>{ACCENTS.map(accent => <label class={`swatch ${accent}`} title={t(`set.accent.${accent}`)}><input type="radio" name="accent" value={accent} aria-label={t(`set.accent.${accent}`)} checked={state.accent === accent} onChange={() => cave.setAccent(accent)} /><span /></label>)}</div></div>
      </div>
    </div>
    <div class="group">
      <h3>{t('set.appearance.tabs')}</h3>
      <div class="card" id="tab-layout">
        <label class="row"><span><Icon name="panel-top" /></span><div class="label"><b>{t('set.appearance.top')}</b><small>{t('set.appearance.topHint')}</small></div><input type="radio" name="tabLayout" value="top" checked={state.tabLayout === 'top'} onChange={() => cave.setTabLayout('top')} /></label>
        <label class="row"><span><Icon name="panel-left" /></span><div class="label"><b>{t('set.appearance.side')}</b><small>{t('set.appearance.sideHint')}</small></div><input type="radio" name="tabLayout" value="side" checked={state.tabLayout === 'side'} onChange={() => cave.setTabLayout('side')} /></label>
      </div>
      <div class="card"><label class="row"><span class="label"><b>{t('set.restoreSession')}</b></span><input id="restore-session" type="checkbox" class="switch" checked={state.restoreSession} onChange={e => cave.setRestoreSession(e.currentTarget.checked)} /></label></div>
    </div>
    <div class="group"><div class="card">
      <label class="row"><div class="label"><b>{t('set.appearance.showTime')}</b></div><input type="checkbox" class="switch" checked={state.showTime} onChange={e => cave.setShowTime(e.currentTarget.checked)} /></label>
      <label class="row"><div class="label"><b>{t('set.appearance.clock24Hour')}</b></div><input type="checkbox" class="switch" checked={state.clock24Hour} onChange={e => cave.setClock24Hour(e.currentTarget.checked)} /></label>
    </div></div>
    <div class="group"><h3>{t('set.appearance.language')}</h3><div class="card"><label class="row"><div class="label"><b>{t('set.appearance.language')}</b></div><select id="ui-locale" value={state.localePreference} onChange={e => cave.setLocale(e.currentTarget.value as LocalePreference)}><option value="system">{t('set.appearance.system')}</option><option value="zh">{t('set.appearance.chinese')}</option><option value="en">English</option></select></label></div></div>
    <div class="group" ref={form} onFocusOut={() => {
      setTimeout(() => { if (!form.current?.contains(document.activeElement) && !dirty.current) sync(latest.current); }, 0);
    }}>
      <h3>{t('set.search.title')}</h3><div class="card">
        <label class="row"><span class="label"><b>{t('set.search.title')}</b></span><select value={kind} onChange={e => {
          const next = e.currentTarget.value as SearchEngine['kind']; setKind(next); setError(null);
          if (next === 'custom') dirty.current = true;
          else void save({ kind: next });
        }}>{SEARCH_PRESETS.map(p => <option value={p.id}>{p.label}</option>)}<option value="custom">{t('set.search.custom')}</option></select></label>
        {kind === 'custom' && <form onSubmit={e => { e.preventDefault(); void save({ kind: 'custom', template }); }}>
          <label class="row"><span class="label"><b>{t('set.search.template')}</b></span><input value={template} onInput={e => { dirty.current = true; setTemplate(e.currentTarget.value); setError(null); }} /></label>
          <div class="row"><button class="btn" type="submit">{t('set.env.save')}</button></div>
        </form>}
        {error && <p class="search-error" role="alert">{error === 'invalid' ? t('set.search.invalid', { query: '{query}' }) : t('set.search.failed')}</p>}
      </div>
    </div>
  </section>;
}

function AdvancedSection({ active, data, act, busy }: Props) {
  return <section data-section="advanced" class="entering" hidden={!active}>
    <h2>{t('set.advanced.title')}</h2>
    <div class="card">
      <div class="row"><div class="label"><b>{t('set.advanced.folder')}</b><small id="profile-dir">{data.profileDir}</small></div><button id="reveal" onClick={() => cave.revealProfile()} class="btn"><Icon name="folder-open" />{t('set.advanced.open')}</button></div>
      <label class="row"><span class="label"><b>{t('set.advanced.saveLog')}</b></span><input id="save-diagnostic-log" type="checkbox" class="switch" checked={data.saveDiagnosticLog} disabled={busy.has('save-diagnostic-log')} onChange={e => { const enabled = e.currentTarget.checked; void act(() => cave.setSaveDiagnosticLog(enabled), 'save-diagnostic-log'); }} /></label>
      <div class="row end"><button id="export-diagnostic-log" type="button" class="btn" disabled={busy.has('export-diagnostic-log')} onClick={() => act(() => cave.exportDiagnosticLog(), 'export-diagnostic-log')}>{t('set.advanced.exportLog')}</button></div>
    </div>
  </section>;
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

function formatBytes(bytes: number): string {
  const kb = 1024;
  const mb = kb * 1024;
  if (bytes < kb) return `${bytes} B`;
  const gb = mb * 1024;
  if (bytes < mb) return `${(bytes / kb).toFixed(1)} KB`;
  if (bytes < gb) return `${(bytes / mb).toFixed(1)} MB`;
  return `${(bytes / gb).toFixed(2)} GB`;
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

function AboutMark() {
  return <svg width="28" height="28" viewBox="179.36 173.36 665.28 665.28" aria-hidden="true"><path d="M228 540C332 560 430 430 512 296C594 430 692 560 796 540Q822 560 796 590C692 614 590 530 512 470C434 530 332 614 228 590Q202 560 228 540Z" fill="currentColor" /><path d="M438 642a74 74 0 1 0 148 0a74 74 0 1 0 -148 0Z" fill="currentColor" /></svg>;
}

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

  return <section data-section="about" class="entering" hidden={!active}>
    <h2>{t('set.about.title')}</h2>
    <div class="about-head">
      <div class="about-mark"><AboutMark /></div>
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
            {(downloading || verifying) && <button type="button" id="cancel-update" class="btn" disabled={verifying || busy.has('cancel-update')} onClick={() => act(() => cave.cancelUpdateDownload(), 'cancel-update')}>{t('set.about.cancelDownload')}</button>}
            {showInstall && <button type="button" id="install-update" class="btn primary" disabled={installing || actionsBusy} onClick={() => act(() => cave.installUpdate(), 'install-update')}><Icon name={installAction.icon} />{t(failed ? 'set.about.retryInstall' : installAction.label)}</button>}
            {showRelease && <button type="button" id="open-update-release" class={showDownload || showInstall ? 'btn' : 'btn primary'} disabled={actionsBusy} onClick={() => void cave.openUpdateUrl(available?.url)}><Icon name="external-link" />{t('set.about.openRelease')}</button>}
            {showCheck && <button type="button" id="check-updates" class="btn" disabled={actionsBusy} onClick={() => act(() => cave.checkForUpdates(), 'check-updates')}>{t(available || failed || ready ? 'set.about.recheck' : 'set.about.checkNow')}</button>}
          </div>
        </div>
        {downloading && <AboutProgress progress={u.progress} />}
        <label class="row">
          <div class="label">
            <b>{t('set.about.autoCheck')}</b>
            <small>{t('set.about.autoCheckHint')}</small>
          </div>
          <input id="auto-check-updates" type="checkbox" class="switch" checked={u.autoCheck} disabled={verifying || installing || installBusy} onChange={e => void cave.setAutoCheckUpdates(e.currentTarget.checked)} />
        </label>
      </div>
    </div>
    <div class="group">
      <h3>{t('set.about.infoHeading')}</h3>
      <div class="card">
        <div class="row">
          <div class="label"><b>{t('set.about.repo')}</b><small>github.com/5nix/anyu-browser</small></div>
          <button type="button" class="btn" onClick={() => void cave.openUpdateUrl(GITHUB_REPO_URL)}><Icon name="external-link" />{t('set.about.openRepo')}</button>
        </div>
        <div class="row">
          <div class="label"><b>{t('set.about.runtime')}</b><small>{`Electron ${data.runtime.electron} · Chromium ${data.runtime.chrome} · mihomo ${data.runtime.mihomo}`}</small></div>
        </div>
        <div class="row">
          <div class="label"><b>{t('set.about.license')}</b><small>{t('set.about.licenseDetail')}</small></div>
        </div>
      </div>
    </div>
  </section>;
}

const sections: Record<SettingsSection, typeof OverviewSection> = {overview: OverviewSection, nodes: NodesSection, env: EnvSection, privacy: PrivacySection, downloads: DownloadsSection, appearance: AppearanceSection, advanced: AdvancedSection, about: AboutSection};

export function SettingsView() {
  const state = useCave();
  const [data, setData] = useState<PanelData | null>(null), [checks, setChecks] = useState<CheckItem[]>([]);
  const [selectedSection, setSection] = useState<SettingsSection | null>(null), [notice, setNotice] = useState<string | null>(null);
  const section = selectedSection ?? state?.settingsSection ?? 'overview';
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const [updateDismissedTag, setUpdateDismissedTag] = useState<string | null>(null);
  const contentRef = useRef<HTMLElement>(null);
  const refresh = async () => { const next = await cave.panelData(); if (next) setData(next); };
  const runChecks = async () => { const next = await cave.runChecks(); if (Array.isArray(next)) setChecks(next); };
  const act = async (fn: () => Promise<unknown>, key?: string) => { if (key) setBusy(prev => new Set(prev).add(key)); try { await fn(); setNotice(null); } catch (err: any) { setNotice(String(err.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); } finally { if (key) setBusy(prev => { const next = new Set(prev); next.delete(key); return next; }); await refresh(); } };
  const confirm = (title: string, body: string, ok: string, danger = false) => new Promise<boolean>(resolve => setDialog({title, body, ok, danger, resolve}));
  useEffect(() => { cave.on('section', setSection); void refresh(); void runChecks(); }, []);
  useEffect(() => { if (state) void refresh(); }, [state]);
  useEffect(() => { if (state) void runChecks(); }, [state?.gate.state, state?.locale]);
  useEffect(() => { setNotice(state?.notice ?? null); }, [state?.notice]);
  useEffect(() => { contentRef.current?.scrollTo(0, 0); void refresh(); }, [section]);
  if (!state || !data) return null;
  setLocale(state.locale);
  document.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en';
  const u = state.update;
  const hasUpdate = !!u.ready || (!!u.available && ['available', 'downloading', 'verifying', 'ready'].includes(u.status));
  const updateTag = u.ready?.tag ?? u.available?.tag;
  const showUpdateBanner = hasUpdate && !!updateTag && section !== 'about' && updateDismissedTag !== updateTag;
  const updateBanner = u.status === 'ready' && u.ready
    ? t('set.about.bannerReady', { tag: u.ready.tag })
    : updateTag && t(u.available?.prerelease ? 'set.about.bannerPre' : 'set.about.banner', { tag: updateTag });
  const nav: [SettingsSection, string, string][] = [['overview','shield-check',t('set.overview.title')], ['nodes','network',t('set.nodes.title')], ['env','fingerprint',t('set.env.title')], ['privacy','database',t('set.privacy.title')], ['downloads','download',t('set.downloads.title')], ['appearance','palette',t('set.appearance.title')], ['advanced','wrench',t('set.advanced.title')], ['about','info',t('set.about.title')]];
  return <><nav id="nav" aria-label={t('set.nav.label')}><h1>{t('set.nav.settings')}</h1>{nav.map(([id, icon, label]) => <a data-section={id} tabindex={0} role="button" aria-current={section === id ? 'page' : undefined} class={section === id ? 'current' : ''} onClick={() => setSection(id)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSection(id); } }}><Icon name={icon} /><span>{label}</span>{id === 'about' && hasUpdate && <span class="nav-dot" aria-hidden="true" />}</a>)}</nav><main ref={contentRef} id="content"><div id="restart-banner" class="banner" hidden={!data.restartNeeded}><Icon name="triangle-alert" /><span>{t('set.restart.banner')}</span><button id="restart-app" class="btn" onClick={() => cave.restart()}>{t('set.restart.now')}</button></div>
    <div id="update-banner" class="banner info" hidden={!showUpdateBanner}>
      <Icon name="info" /><span>{updateBanner}</span>
      <button type="button" class="btn" onClick={() => setSection('about')}>{t('set.about.bannerView')}</button>
      <button type="button" class="icon-btn sm" aria-label={t('set.nodes.close')} onClick={() => setUpdateDismissedTag(updateTag ?? null)}><Icon name="x" /></button>
    </div>
    <p id="notice" class="banner" hidden={!notice}>{notice ?? ''}</p>{Object.entries(sections).map(([id, Component]) => <Component active={section === id} state={state} data={data} act={act} confirm={confirm} checks={checks} runChecks={runChecks} busy={busy} />)}</main><SettingsDialog request={dialog} onClose={() => setDialog(null)} /></>;
}
