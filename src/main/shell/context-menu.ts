import { accelerator, label, type CommandId } from '../../shared/commands.ts';
import { t, type TranslationKey } from '../../shared/i18n/index.ts';
import type { MenuEntry, SearchEngine, TabLayout } from '../../shared/ipc.ts';
import { DEFAULT_SEARCH_ENGINE, searchEngineName, selectedUrl } from '../../shared/url.ts';
const WEB = /^(https?|about|blob|data):/i;

export const validWeb = (url: unknown): url is string => typeof url === 'string' && url.length <= 8192 && URL.canParse(url) && WEB.test(url);
const item = (id: string, key: TranslationKey, enabled = true, params?: Record<string, string>): MenuEntry => ({ id, label: t(key, params), enabled });
const command = (id: CommandId, enabled = true, params?: Record<string, string | number>): MenuEntry => ({ id, label: label(id, params), enabled, shortcut: accelerator(id, process.platform === 'darwin') });
const groups = (...parts: MenuEntry[][]): MenuEntry[] => parts.filter(p => p.length).flatMap((p, i) => i ? [{ separator: true } as MenuEntry, ...p] : p);
const chromeToggle = (chromeHidden: boolean, enabled: boolean): MenuEntry => ({
  id: 'window.hideChrome',
  label: chromeHidden ? t('command_window_showChrome') : label('window.hideChrome'),
  enabled,
  shortcut: accelerator('window.hideChrome', process.platform === 'darwin'),
});

export function toolbarMenu(web: boolean, zoomable = web, updateTag: string | null = null, fullscreen = false, chromeHidden = false, canToggleChrome = true): MenuEntry[] {
  return groups(
    updateTag ? [command('settings.about', true, { tag: updateTag })] : [],
    [command('tab.new'), command('window.new')],
    [command('history.open'), command('bookmarks.open'), command('downloads.open')],
    [command('zoom.out', zoomable), command('zoom.reset', zoomable), command('zoom.in', zoomable)],
    [chromeToggle(chromeHidden, canToggleChrome), {
      id: 'window.fullscreen',
      label: fullscreen ? t('command_window_exitFullscreen') : label('window.fullscreen'),
      enabled: true,
      shortcut: accelerator('window.fullscreen', process.platform === 'darwin'),
    }],
    [command('page.print', web), command('settings.open')],
  );
}
export function addressMenu(): MenuEntry[] { return [item('cut', 'cut'), item('copy', 'copy'), item('paste', 'paste'), command('address.pasteAndGo'), item('selectAll', 'selectAll')]; }
export function tabMenu(web: boolean, pinned = false, muted = false, canReopen = false): MenuEntry[] { return [command('page.reload', web), item('tab.pin', pinned ? 'tab_unpin' : 'tab_pin', web), command('tab.duplicate', web), item('tab.mute', muted ? 'tab_unmute' : 'tab_mute_menu', web), command('tab.close'), command('tab.reopen', canReopen)]; }
export function tabStripMenu(layout: TabLayout, chromeHidden = false, canToggleChrome = true): MenuEntry[] {
  return [
    item('tab.new', 'newTab'),
    item(layout === 'top' ? 'tabs.side' : 'tabs.top', layout === 'top' ? 'switchToSideTabs' : 'switchToTopTabs'),
    chromeToggle(chromeHidden, canToggleChrome),
  ];
}
export function pageMenu(p: Electron.ContextMenuParams, back: boolean, forward: boolean, gate: boolean, searchEngine: SearchEngine = DEFAULT_SEARCH_ENGINE): MenuEntry[] {
  const flags = p.editFlags;
  const selection = p.selectionText.trim();
  const selectionItems: MenuEntry[] = [];
  if (selection) {
    const display = selection.replace(/\s+/g, ' ');
    const prefix = display.match(/^.{1,28}/u)![0];
    const snippet = display.length > prefix.length ? `${prefix}…` : prefix;
    if (!p.linkURL && validWeb(selectedUrl(selection))) selectionItems.push(item('openSelectedUrl', 'openSelectedUrl', true, { snippet }));
    selectionItems.push(item('searchSelection', 'searchSelection', true, { engine: searchEngineName(searchEngine), snippet }));
  }
  const webLink = validWeb(p.linkURL);
  return groups(
    p.linkURL ? [
      item('openLink', 'openLink', webLink),
      item('openLinkWindow', 'openLinkWindow', webLink),
      item('copyLink', 'copyLink'),
      ...(p.linkText?.trim() ? [item('copyLinkText', 'copyLinkText')] : []),
      item('saveLink', 'saveLink', gate && webLink && /^https?:/i.test(p.linkURL)),
    ] : [],
    p.mediaType === 'image' && p.srcURL ? [item('openImage', 'openImage', validWeb(p.srcURL)), item('copyImage', 'copyImage'), item('saveImage', 'saveImage', gate && validWeb(p.srcURL) && /^https?:/i.test(p.srcURL))] : [],
    p.isEditable ? [item('undo', 'undo', flags.canUndo), item('redo', 'redo', flags.canRedo)] : [],
    p.isEditable ? [item('cut', 'cut', flags.canCut), item('copy', 'copy', flags.canCopy), item('paste', 'paste', flags.canPaste), item('selectAll', 'selectAll', flags.canSelectAll)] : p.selectionText ? [item('copy', 'copy', flags.canCopy)] : [],
    selectionItems,
    [command('page.back', back), command('page.forward', forward), command('page.reload')], [item('inspect', 'inspect')],
  );
}
