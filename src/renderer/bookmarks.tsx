import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Bookmark } from '../shared/ipc.ts';
import { t } from '../shared/i18n/index.ts';
import { cave } from './bridge.ts';
import { Dialog, Modal, type DialogRequest } from './ui/dialog.tsx';
import { Icon, useCave } from './ui/index.tsx';
import { Menu, type MenuItem } from './ui/menu.tsx';
import { Actions, Empty, Notice, Page, Row } from './ui/page.tsx';
import { place } from './ui/place.ts';

type Folder = { id: number | null; label: string; within: number[] };
type Draft = { id?: number; kind: 'folder' | 'link'; title: string; url: string };

/** What is seldom done to a bookmark. A native popover: it closes on a press elsewhere or Esc, and gives the focus back. */
function MoreMenu({ id, label, items, folders }: { id: string; label: string; items: (choose: () => void) => MenuItem[]; folders: MenuItem[] }) {
  const popover = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState(0), [moving, setMoving] = useState(false);
  const close = () => popover.current?.hidePopover();
  const choose = () => setMoving(true);
  const closing = (item: MenuItem): MenuItem => 'separator' in item || item.action === choose ? item : { ...item, action: () => { close(); item.action(); } };
  useLayoutEffect(() => {
    if (!opened) return;
    const el = popover.current!, { x, y, width, height } = button.current!.getBoundingClientRect();
    const at = place({ x, y, width, height }, { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight });
    el.style.left = `${at.x}px`; el.style.top = `${at.y}px`;
  }, [opened, moving]);
  useEffect(() => { addEventListener('scroll', close); return () => removeEventListener('scroll', close); }, []);
  return <>
    <button ref={button} class="icon-btn sm" popovertarget={id} aria-haspopup="menu" title={t('homeMore')} aria-label={label}><Icon name="ellipsis" /></button>
    <div ref={popover} id={id} class="row-menu" popover="auto" onToggle={e => { if (e.newState === 'open') { setMoving(false); setOpened(n => n + 1); } }}>
      {opened > 0 && <Menu key={`${opened}${moving}`} ariaLabel={moving ? t('bookmarks_move') : label} onClose={close} items={(moving ? folders : items(choose)).map(closing)} />}
    </div>
  </>;
}

function Manager() {
  const state = useCave();
  const [path, setPath] = useState<Bookmark[]>([]);
  /** null until the first answer. */
  const [rows, setRows] = useState<Bookmark[] | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [confirm, setConfirm] = useState<DialogRequest | null>(null);
  const [failed, setFailed] = useState<'load' | 'action' | null>(null);
  const [result, setResult] = useState<{ added: number; skipped: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0), original = useRef<Draft | null>(null);
  const parent = path.at(-1)?.id ?? null;
  /** The folder on screen now: an action can finish after the user has moved on to another. */
  const showing = useRef(parent); showing.current = parent;
  const load = async () => {
    const id = ++sequence.current;
    try {
      const next = await cave.bookmarkChildren(showing.current);
      const all: Folder[] = [{ id: null, label: t('bookmarks_root'), within: [] }];
      const walk = async (p: number | null, prefix: string, within: number[]) => {
        if (within.length > 16) return;
        for (const row of await cave.bookmarkChildren(p)) if (row.kind === 'folder') { const label = `${prefix} / ${row.title}`; all.push({ id: row.id, label, within }); await walk(row.id, label, [...within, row.id]); }
      };
      await walk(null, t('bookmarks_root'), []);
      if (id === sequence.current) { setRows(next); setFolders(all); setFailed(old => old === 'load' ? null : old); }
    } catch { if (id === sequence.current) setFailed('load'); }
  };
  useEffect(() => { if (state?.tabs.find(tab => tab.id === state.active)?.kind === 'bookmarks') void load(); return () => { sequence.current++; }; }, [state, parent]);
  const run = async (action: () => Promise<unknown>) => { if (busy) return; setBusy(true); try { await action(); setFailed(null); await load(); } catch { setFailed('action'); } finally { setBusy(false); } };
  const edit = (draft: Draft) => { original.current = draft; setFailed(null); setEditing(draft); };
  const save = () => { if (!editing) return; const url = editing.kind === 'folder' ? null : editing.url; void run(async () => { if (editing.id) await cave.bookmarkUpdate(editing.id, editing.title, url); else await cave.bookmarkAdd(parent, editing.kind, editing.title, url); setEditing(null); }); };
  const importFile = () => void run(async () => { setResult(await cave.importBookmarks()); });
  const remove = (row: Bookmark) => void run(async () => {
    if (row.kind === 'folder' && (await cave.bookmarkChildren(row.id)).length && !await new Promise<boolean>(resolve => setConfirm({ title: t('bookmarks_confirmTitle', { name: row.title }), body: t('bookmarks_confirmBody'), ok: t('bookmarks_delete'), danger: true, resolve }))) return;
    await cave.bookmarkRemove(row.id);
  });
  if (!state) return null;
  const changed = !!editing && (editing.title !== original.current?.title || editing.url !== original.current?.url) && (editing.kind === 'folder' ? !!editing.title.trim() : !!editing.url.trim());
  const editTitle = editing && t(editing.id ? 'bookmarks_edit' : editing.kind === 'folder' ? 'bookmarks_folder' : 'bookmarks_link');
  return <Page title={t('command_bookmarks_open')}>
    <div class="manager-heading"><nav aria-label={t('bookmarks_root')}>
      {path.length ? <button onClick={() => setPath([])}>{t('bookmarks_root')}</button> : <span aria-current="page">{t('bookmarks_root')}</span>}
      {path.map((folder, i) => <><Icon name="chevron-right" />{i === path.length - 1 ? <span aria-current="page">{folder.title}</span> : <button onClick={() => setPath(path.slice(0, i + 1))}>{folder.title}</button>}</>)}
    </nav><div class="actions"><button class="btn" onClick={() => edit({ kind: 'folder', title: '', url: '' })}><Icon name="folder-plus" />{t('bookmarks_folder')}</button><button class="btn" onClick={() => edit({ kind: 'link', title: '', url: '' })}><Icon name="plus" />{t('bookmarks_link')}</button><button class="btn" disabled={busy} onClick={importFile}><Icon name="upload" />{t('bookmarks_import')}</button></div></div>
    {result && (result.added > 0 || result.skipped > 0) && <Notice tone="info" onClose={() => setResult(null)}>{t('bookmarks_import_result', result)}</Notice>}
    {failed && rows && !editing && <Notice tone="danger" sticky onClose={() => setFailed(null)}>{t(failed === 'load' ? 'bookmarks_failed' : 'bookmarks_error')}</Notice>}
    {!rows && failed && <Empty icon="triangle-alert" title={t('bookmarks_failed')}><button class="btn" onClick={() => void load()}>{t('error_retry')}</button></Empty>}
    {rows && !rows.length && (path.length ? <Empty icon="folder-open" title={t('bookmarks_folderEmpty')} /> : <Empty icon="bookmark" title={t('bookmarks_empty')} hint={t('bookmarks_emptyHint')}><button class="btn" disabled={busy} onClick={importFile}>{t('bookmarks_importFile')}</button></Empty>)}
    {!!rows?.length && <div>{rows.map((row, i) => {
      const name = row.title || row.url || '';
      const move = (to: number | null, position: number) => void run(() => cave.bookmarkMove(row.id, to, position));
      const targets = folders.filter(f => f.id !== row.id && f.id !== parent && !f.within.includes(row.id));
      return <Row key={row.id} title={name} hint={row.kind === 'link' ? row.url : undefined} onOpen={() => row.kind === 'folder' ? setPath([...path, row]) : void cave.newTab(row.url!)}
        lead={row.favicon ? <img class="row-favicon" src={row.favicon} alt="" /> : <Icon name={row.kind === 'folder' ? 'folder' : 'globe'} />}>
        <span class="row-actions">
          <button class="icon-btn sm" aria-label={`${t('bookmarks_edit')}: ${name}`} title={t('bookmarks_edit')} onClick={() => edit({ id: row.id, kind: row.kind, title: row.title, url: row.url ?? '' })}><Icon name="pencil" /></button>
          <MoreMenu id={`more-${row.id}`} label={`${t('homeMore')}: ${name}`} folders={targets.map(f => ({ label: f.label, disabled: busy, action: () => move(f.id, 20000) }))} items={choose => [
            { label: t('bookmarks_up'), icon: 'arrow-up', disabled: busy || i === 0, action: () => move(parent, i - 1) },
            { label: t('bookmarks_down'), icon: 'arrow-down', disabled: busy || i === rows.length - 1, action: () => move(parent, i + 1) },
            { label: t('bookmarks_move'), icon: 'folder-input', disabled: busy || !targets.length, action: choose },
            { separator: true },
            { label: t('bookmarks_delete'), icon: 'trash-2', disabled: busy, action: () => remove(row) },
          ]} />
        </span>
      </Row>;
    })}</div>}
    <Modal id="edit" open={!!editing} title={editTitle ?? ''} onClose={() => setEditing(null)}>{editing && <form onSubmit={e => { e.preventDefault(); save(); }}>
      <label>{t('bookmarks_title')}<input autoFocus value={editing.title} maxLength={1024} onInput={e => setEditing({ ...editing, title: e.currentTarget.value })} /></label>
      {editing.kind === 'link' && <label>{t('bookmarks_url')}<input type="url" required value={editing.url} maxLength={2048} onInput={e => setEditing({ ...editing, url: e.currentTarget.value })} /></label>}
      {failed === 'action' && <p class="invalid" role="alert">{t('bookmarks_error')}</p>}
      <Actions primary={<button class="btn primary" disabled={busy || !changed}>{t('bookmarks_save')}</button>}><button type="button" class="btn" onClick={() => setEditing(null)}>{t('bookmarks_cancel')}</button></Actions>
    </form>}</Modal>
    <Dialog request={confirm} onClose={() => setConfirm(null)} />
  </Page>;
}
render(<Manager />, document.body);
