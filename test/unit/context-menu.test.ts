import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { addressMenu, offers, pageMenu, shortcutMenu, tabMenu, tabStripMenu, toolbarMenu, validWeb, type WindowMenuState } from '../../src/main/shell/context-menu.ts';
import { PATHS } from '../../src/renderer/icons.ts';
import { accelerator } from '../../src/shared/commands.ts';
import { t } from '../../src/shared/i18n/index.ts';
import type { MenuEntry, MenuItemEntry } from '../../src/shared/ipc.ts';

const flags = { canUndo: false, canRedo: true, canCut: false, canCopy: true, canPaste: false, canSelectAll: true };
const params = (extra: object = {}) => ({ linkURL: '', srcURL: '', mediaType: 'none', isEditable: false, selectionText: '', editFlags: flags, ...extra }) as Electron.ContextMenuParams;
const page = (extra: object = {}, { back = false, forward = false, gate = true, mac = true, engine = undefined as Parameters<typeof pageMenu>[4] } = {}) => pageMenu(params(extra), back, forward, gate, engine, mac);
const view = (extra: Partial<WindowMenuState> = {}): WindowMenuState => ({ web: true, page: true, zoomable: true, back: false, forward: false, canReopen: false, canBookmark: false, fullscreen: false, chromeHidden: false, canToggleChrome: true, layout: 'top', ...extra });
const tab = { web: true, pinned: false, muted: false, others: true, after: true };
const ids = (items: MenuEntry[]) => items.map(i => 'separator' in i ? '|' : i.id);
const find = (items: MenuEntry[], id: string) => items.find((i): i is MenuItemEntry => !('separator' in i) && i.id === id);

const LINK = { linkURL: 'https://example.com/path', linkText: ' Example ' };
const IMAGE = { mediaType: 'image', srcURL: 'https://example.com/a' };

test('the page menu has the groups of what was clicked, and moves through history only on empty ground', () => {
  assert.deepEqual(ids(page({}, { forward: true })), ['page.forward', 'page.reload', '|', 'inspect']);
  assert.deepEqual(ids(page({}, { forward: true, mac: false })), ['page.back', 'page.forward', 'page.reload', '|', 'inspect']);
  assert.deepEqual(ids(page(LINK)), ['openLink', 'openLinkWindow', '|', 'copyLink', 'copyLinkText', 'saveLink', '|', 'inspect']);
  assert.deepEqual(ids(page({ ...LINK, ...IMAGE, linkText: '' })), ['openLink', 'openLinkWindow', '|', 'copyLink', 'saveLink', '|', 'openImage', 'copyImage', 'saveImage', '|', 'inspect']);
  assert.deepEqual(ids(page({ isEditable: true })), ['redo', '|', 'cut', 'copy', 'paste', 'pastePlain', 'selectAll', '|', 'inspect']);
});
test('what does not apply is hidden on macOS and dimmed on Windows, and never runs', () => {
  const p = { ...LINK, ...IMAGE, linkURL: 'javascript:alert(1)' };
  assert.deepEqual(ids(page(p, { gate: false })), ['copyLink', 'copyLinkText', '|', 'openImage', 'copyImage', '|', 'inspect']);
  const windows = page(p, { gate: false, mac: false });
  for (const id of ['openLink', 'openLinkWindow', 'saveLink', 'saveImage']) { assert.equal(find(windows, id)?.enabled, false, id); assert.ok(!offers(windows, id), id); }
  assert.ok(offers(page(LINK), 'saveLink')); assert.ok(offers(page(IMAGE), 'saveImage'));
  assert.ok(!offers(page({ linkURL: 'about:blank' }), 'saveLink'));
  assert.equal(find(page({ isEditable: true }), 'cut')?.enabled, false, 'the clipboard items keep their place');
});
test('a selection offers copy and search once, also on a link and in a text box', () => {
  assert.deepEqual(ids(page({ ...LINK, selectionText: 'Example' })), ids(page(LINK)), 'a link selected by the right click itself');
  assert.deepEqual(ids(page({ ...LINK, selectionText: 'example.com' })), ['openLink', 'openLinkWindow', '|', 'copyLink', 'saveLink', '|', 'copy', '|', 'searchSelection', '|', 'inspect']);
  for (const isEditable of [true, false]) {
    const menu = page({ isEditable, selectionText: ' example.com/path ' }, { engine: { kind: 'google' } });
    assert.ok(offers(menu, 'copy') && offers(menu, 'openSelectedUrl'));
    assert.equal(find(menu, 'searchSelection')?.label, t('searchSelection', { engine: 'Google', snippet: 'example.com/path' }));
  }
  const long = page({ selectionText: 'One\n\t' + '字'.repeat(29) });
  assert.equal(find(long, 'searchSelection')?.label, t('searchSelection', { engine: 'DuckDuckGo', snippet: 'One ' + '字'.repeat(24) + '…' }));
  assert.ok(!ids(long).includes('openSelectedUrl'));
  assert.deepEqual(ids(page({ selectionText: ' \n ' })), ids(page()));
});
test('the address menu follows the box and the clipboard', () => {
  assert.deepEqual(addressMenu(false, false, false, true).map(i => 'separator' in i ? '|' : [i.id, i.enabled]), [['cut', false], ['copy', false], ['paste', false]]);
  assert.deepEqual(ids(addressMenu(true, true, true, true)), ['cut', 'copy', 'paste', 'address.pasteAndGo', 'selectAll']);
  assert.ok(!offers(addressMenu(false, true, false, false), 'address.pasteAndGo') && offers(addressMenu(false, true, false, false), 'selectAll'));
});
test('tab and tab-strip menus name the result, follow the layout and drop what does not apply', () => {
  assert.deepEqual(ids(tabMenu(tab, 'top', true)), ['page.reload', 'tab.duplicate', 'tab.pin', 'tab.mute', '|', 'tab.close', 'tab.closeOthers', 'tab.closeAfter']);
  assert.deepEqual(ids(tabMenu({ ...tab, web: false, others: false, after: false }, 'top', true)), ['tab.close']);
  assert.equal(find(tabMenu(tab, 'side'), 'tab.closeAfter')?.label, t('tab_closeBelow'));
  const on = tabMenu({ ...tab, pinned: true, muted: true }, 'top');
  assert.deepEqual([find(on, 'tab.pin')?.icon, find(on, 'tab.mute')?.icon, find(on, 'tab.mute')?.label], ['pin-off', 'volume-2', t('tab_unmute')]);
  assert.deepEqual(ids(tabStripMenu(view(), true)), ['tab.new', '|', 'tabs.side', '|', 'window.hideChrome']);
  assert.deepEqual(ids(tabStripMenu(view({ layout: 'side', canReopen: true, canToggleChrome: false }), true)), ['tab.new', 'tab.reopen', '|', 'tabs.top']);
});
test('the toolbar menu reports the window and zooms in place', () => {
  const menu = toolbarMenu(view(), 110);
  assert.deepEqual(ids(menu), ['tab.new', 'window.new', '|', 'history.open', 'bookmarks.open', 'downloads.open', '|', 'zoom', 'page.find', 'page.print', '|', 'window.hideChrome', 'window.fullscreen', '|', 'settings.open']);
  assert.deepEqual(find(menu, 'zoom')?.steps?.map(s => [s.id, s.text]), [['zoom.out', undefined], ['zoom.reset', '110%'], ['zoom.in', undefined]]);
  assert.ok(offers(menu, 'zoom.in') && !offers(menu, 'zoom'), 'the row itself is no command');
  assert.ok(!offers(toolbarMenu(view(), 300), 'zoom.in') && !offers(toolbarMenu(view(), 50), 'zoom.out'));
  const blank = toolbarMenu(view({ page: false, zoomable: false }));
  for (const id of ['zoom.reset', 'page.find', 'page.print']) assert.ok(!offers(blank, id), id);
  const chrome = (s: Partial<WindowMenuState>) => { const e = find(toolbarMenu(view(s)), 'window.hideChrome')!; return [e.label, e.icon]; };
  assert.deepEqual(chrome({}), [t('command_window_hideChrome'), 'panel-top-close']);
  assert.deepEqual(chrome({ chromeHidden: true }), [t('command_window_showChrome'), 'panel-top-open']);
  assert.deepEqual(chrome({ layout: 'side' }), [t('command_window_hideSidebar'), 'panel-left-close']);
  assert.deepEqual(chrome({ layout: 'side', chromeHidden: true }), [t('command_window_showSidebar'), 'panel-left-open']);
  const full = toolbarMenu(view({ fullscreen: true, canToggleChrome: false }));
  assert.equal(find(full, 'window.fullscreen')?.icon, 'minimize-2'); assert.ok(!offers(full, 'window.hideChrome'));
});
test('icons come by the group and never twice; shortcuts only where they act on the same thing', () => {
  for (const mac of [true, false]) {
    const context = { tab: tabMenu(tab, 'top', mac), strip: tabStripMenu(view({ canReopen: true }), mac), address: addressMenu(true, true, true, mac), shortcut: shortcutMenu() };
    const pages = Object.fromEntries(Object.entries({ blank: {}, link: LINK, linkSelection: { ...LINK, selectionText: 'x.test' }, linkImage: { ...LINK, ...IMAGE }, image: IMAGE, selection: { selectionText: 'x.test' }, editable: { isEditable: true, selectionText: 'x.test' }, editableLink: { ...LINK, isEditable: true } }).map(([name, p]) => [name, page(p, { back: true, forward: true, mac })]));
    for (const [name, menu] of Object.entries({ toolbar: toolbarMenu(view(), 100, 'v1', mac), ...context, ...pages })) {
      const entries = menu.filter((i): i is MenuItemEntry => !('separator' in i)), icons = entries.flatMap(i => i.icon ? [PATHS[i.icon]] : []);
      assert.equal(new Set(icons).size, icons.length, `${name}: an icon twice`);
      let group: boolean[] = [];
      for (const i of [...menu, { separator: true } as const]) if ('separator' in i) { assert.ok(new Set(group).size <= 1, `${name}: a group with some icons`); group = []; } else group.push(!!i.icon);
      if (mac && name !== 'toolbar' || name in context) assert.ok(entries.every(i => !i.shortcut), `${name}: no shortcuts`);
    }
    assert.equal(find(toolbarMenu(view(), 100, null, mac), 'window.hideChrome')?.shortcut, accelerator('window.hideChrome', mac));
  }
  assert.equal(find(page({}, { mac: false }), 'page.reload')?.shortcut, 'CmdOrCtrl+R');
});
test('web URL validation limits length and rejects privileged schemes', () => {
  for (const value of ['file:///tmp/a', 'javascript:alert(1)', 'https://' + 'a'.repeat(8192), '', null]) assert.equal(validWeb(value), false);
  assert.equal(validWeb('https://example.com/'), true);
});
