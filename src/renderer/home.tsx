import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../shared/i18n/index.ts';
import { shortcutUrl } from '../shared/shortcut.ts';
import type { Shortcut } from '../shared/ipc.ts';
import { cave } from './bridge.ts';
import { Modal } from './ui/dialog.tsx';
import { Icon, Mark, useCave } from './ui/index.tsx';
import { Actions } from './ui/page.tsx';

function Home() {
  const state = useCave();
  const [editing, setEditing] = useState<Shortcut | 'new' | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [invalid, setInvalid] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  // Only what is added while the page is open fades in, not the page's first tiles.
  const [settled, setSettled] = useState(false);
  useEffect(() => { if (state) setSettled(true); }, [!!state]);
  // With the chrome hidden a new tab is typed into here instead of the address.
  const hidden = !!state?.chromeHidden;
  useEffect(() => {
    if (!hidden) return;
    const take = () => { if (document.activeElement === document.body) search.current?.focus(); };
    if (document.hasFocus()) take();
    addEventListener('focus', take);
    return () => removeEventListener('focus', take);
  }, [hidden]);
  const open = (item: Shortcut | 'new') => { setName(item === 'new' ? '' : item.name); setUrl(item === 'new' ? '' : item.url); setInvalid(false); setEditing(item); };
  const shortcuts = useRef<Shortcut[]>([]);
  shortcuts.current = state?.shortcuts ?? [];
  useEffect(() => { cave.on('shortcutAction', ({ id, action }) => { const item = shortcuts.current.find(s => s.id === id); if (!item) return; if (action === 'edit') open(item); else void cave.removeShortcut(id); }); }, []);
  useEffect(() => { const close = () => { void cave.closeSurface(); }; window.addEventListener('wheel', close, { passive: true }); window.addEventListener('scroll', close, true); return () => { window.removeEventListener('wheel', close); window.removeEventListener('scroll', close, true); }; }, []);
  const save = async () => {
    const valid = shortcutUrl(url);
    if (!valid) { setInvalid(true); return; }
    await cave.saveShortcut({ ...(editing !== 'new' && editing ? { id: editing.id } : {}), name, url: valid });
    setEditing(null);
  };
  return <main><div class="home">
    <Mark className="home-mark" />
    <form class="search" onSubmit={(e) => { e.preventDefault(); const value = search.current?.value.trim(); if (value) void cave.navigate(value); }}>
      <Icon name="search" /><input ref={search} aria-label={t('homeSearch')} placeholder={t('homeSearch')} />
    </form>
    {state?.setup.pending && state.gate.state !== 'open' && <p class="closed-line"><span class="dot closed" />{t('welcome.home.closed')}<button id="continue-setup" class="btn link" onClick={() => void cave.continueSetup()}>{t('welcome.home.continue')}</button></p>}
    <div class={settled ? 'shortcuts settled' : 'shortcuts'}>{state?.shortcuts.map((item) => <div class="tile" key={item.id} onContextMenu={(e) => { e.preventDefault(); void cave.openShortcutMenu(item.id, { x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}>
      <button class="tile-link" onClick={(e) => { if (e.metaKey || e.ctrlKey) void cave.newTab(item.url); else void cave.navigate(item.url); }} onAuxClick={(e) => { if (e.button === 1) void cave.newTab(item.url); }}><span class="avatar">{item.favicon ? <img src={item.favicon} alt="" /> : Array.from(item.name)[0]?.toUpperCase()}</span><span class="tile-name">{item.name}</span></button>
      <button class="more icon-btn" aria-label={t('homeMore')} onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); void cave.openShortcutMenu(item.id, { x: r.x, y: r.y, width: r.width, height: r.height }); }}><Icon name="ellipsis" /></button>
    </div>)}{(state?.shortcuts.length ?? 0) < 10 && <button class="tile-link add" onClick={() => open('new')}><span class="avatar"><Icon name="plus" /></span><span class="tile-name">{t('homeAdd')}</span></button>}</div>
  </div><Modal open={!!editing} title={t(editing === 'new' ? 'homeAdd' : 'homeEdit')} onClose={() => setEditing(null)}><form onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <label>{t('homeName')}<input value={name} onInput={(e) => setName(e.currentTarget.value)} /></label>
    <label>{t('homeUrl')}<input value={url} onInput={(e) => { setUrl(e.currentTarget.value); setInvalid(false); }} aria-invalid={invalid} autoFocus /></label>
    {invalid && <p class="invalid" role="alert">{t('homeInvalid')}</p>}
    <Actions primary={<button class="btn primary" type="submit" disabled={!url.trim() || (editing !== 'new' && name === editing?.name && url === editing?.url)}>{t('homeSave')}</button>}><button type="button" class="btn" onClick={() => setEditing(null)}>{t('cancel')}</button></Actions>
  </form></Modal></main>;
}
render(<Home />, document.body);
