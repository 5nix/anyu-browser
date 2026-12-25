import { accelerator, chromeLabel, label, type CommandId } from '../../shared/commands.ts';
import { t, type TranslationKey } from '../../shared/i18n/index.ts';
import type { MenuEntry, MenuItemEntry, SearchEngine, TabLayout } from '../../shared/ipc.ts';
import { DEFAULT_SEARCH_ENGINE, searchEngineName, selectedUrl } from '../../shared/url.ts';
import { ZOOM_STEPS } from '../../shared/zoom.ts';
import type { IconName } from '../../renderer/icons.ts';
const WEB = /^(https?|about|blob|data):/i;
const MAC = process.platform === 'darwin';

/** What the window in front allows right now: the menu bar and the toolbar menu are drawn from it. */
export interface WindowMenuState {
  /** A web tab is in front. */
  web: boolean;
  /** Its page is on screen, not the home page or an error page. */
  page: boolean;
  zoomable: boolean;
  back: boolean;
  forward: boolean;
  canReopen: boolean;
  canBookmark: boolean;
  fullscreen: boolean;
  chromeHidden: boolean;
  canToggleChrome: boolean;
  layout: TabLayout;
}

export const validWeb = (url: unknown): url is string => typeof url === 'string' && url.length <= 8192 && URL.canParse(url) && WEB.test(url);
export const fullscreenLabel = (fullscreen: boolean): string => t(fullscreen ? 'command_window_exitFullscreen' : 'command_window_fullscreen');
/** Whether a menu offers this id now; a row of steps offers its steps, never itself. */
export const offers = (items: readonly MenuEntry[], id: string): boolean => items.some((i) => !('separator' in i) && (i.steps ?? [i]).some((s) => s.id === id && s.enabled));

const item = (id: string, text: string, icon?: IconName, enabled = true): MenuItemEntry => ({ id, label: text, enabled, ...(icon && { icon }) });
const entry = (id: string, key: TranslationKey, icon?: IconName, enabled = true, params?: Record<string, string>) => item(id, t(key, params), icon, enabled);
const command = (id: CommandId, icon?: IconName, enabled = true) => item(id, label(id), icon, enabled);
const withKeys = (entries: MenuItemEntry[], mac: boolean): MenuItemEntry[] => entries.map((e) => { const shortcut = accelerator(e.id as CommandId, mac); return shortcut ? { ...e, shortcut } : e; });
const groups = (...parts: MenuEntry[][]): MenuEntry[] => parts.filter(p => p.length).flatMap((p, i) => i ? [{ separator: true } as MenuEntry, ...p] : p);

/** A context menu on macOS leaves out what does not apply, except these; Windows dims it. */
const ALWAYS = new Set(['cut', 'copy', 'paste', 'pastePlain']);
const contextGroups = (mac: boolean, ...parts: MenuItemEntry[][]): MenuEntry[] => groups(...parts.map((p) => mac ? p.filter((e) => e.enabled || ALWAYS.has(e.id)) : p));

export function toolbarMenu(s: WindowMenuState, zoom = 100, updateTag: string | null = null, mac = MAC): MenuEntry[] {
  const chromeIcon = `panel-${s.layout === 'side' ? 'left' : 'top'}-${s.chromeHidden ? 'open' : 'close'}` as const;
  const zoomRow: MenuItemEntry = {
    ...entry('zoom', 'menuZoom', 'zoom-in', s.zoomable),
    steps: [
      { ...command('zoom.out', 'minus', s.zoomable && zoom > ZOOM_STEPS[0]) },
      { ...entry('zoom.reset', 'zoomReset', undefined, s.zoomable, { percent: String(zoom) }), text: `${zoom}%` },
      { ...command('zoom.in', 'plus', s.zoomable && zoom < ZOOM_STEPS.at(-1)!) },
    ],
  };
  return groups(
    updateTag ? [entry('settings.about', 'command_settings_about', 'circle-arrow-up', true, { tag: updateTag })] : [],
    withKeys([command('tab.new', 'plus'), command('window.new', 'app-window')], mac),
    withKeys([command('history.open', 'rotate-ccw-clock'), command('bookmarks.open', 'bookmark'), command('downloads.open', 'download')], mac),
    [zoomRow, ...withKeys([command('page.find', 'search', s.page), command('page.print', 'printer', s.page)], mac)],
    withKeys([
      item('window.hideChrome', chromeLabel(s.chromeHidden, s.layout), chromeIcon, s.canToggleChrome),
      item('window.fullscreen', fullscreenLabel(s.fullscreen), s.fullscreen ? 'minimize-2' : 'maximize-2'),
    ], mac),
    withKeys([command('settings.open', 'settings')], mac),
  );
}

export function addressMenu(selection: boolean, text: boolean, clipboard: boolean, mac = MAC): MenuEntry[] {
  return contextGroups(mac, [
    entry('cut', 'cut', 'scissors', selection), entry('copy', 'copy', 'copy', selection), entry('paste', 'paste', 'clipboard', clipboard),
    command('address.pasteAndGo', 'clipboard-paste', clipboard), entry('selectAll', 'selectAll', 'square-dashed-text', text),
  ]);
}

/** Acts on the tab under the pointer, which the shortcuts do not: so it shows none. */
export function tabMenu(tab: { web: boolean; pinned: boolean; muted: boolean; others: boolean; after: boolean }, layout: TabLayout, mac = MAC): MenuEntry[] {
  return contextGroups(mac, [
    command('page.reload', 'rotate-cw', tab.web), command('tab.duplicate', 'copy-plus', tab.web),
    entry('tab.pin', tab.pinned ? 'tab_unpin' : 'command_tab_pin', tab.pinned ? 'pin-off' : 'pin', tab.web),
    entry('tab.mute', tab.muted ? 'tab_unmute' : 'tab_mute', tab.muted ? 'volume-2' : 'volume-x', tab.web),
  ], [
    command('tab.close'), entry('tab.closeOthers', 'tab_closeOthers', undefined, tab.others),
    entry('tab.closeAfter', layout === 'side' ? 'tab_closeBelow' : 'tab_closeRight', undefined, tab.after),
  ]);
}

export function tabStripMenu(s: Pick<WindowMenuState, 'layout' | 'chromeHidden' | 'canToggleChrome' | 'canReopen'>, mac = MAC): MenuEntry[] {
  return contextGroups(mac,
    [command('tab.new'), command('tab.reopen', undefined, s.canReopen)],
    [s.layout === 'top' ? entry('tabs.side', 'switchToSideTabs') : entry('tabs.top', 'switchToTopTabs')],
    [item('window.hideChrome', chromeLabel(s.chromeHidden, s.layout), undefined, s.canToggleChrome)],
  );
}

export function shortcutMenu(): MenuEntry[] {
  return groups([entry('open', 'homeOpenNewTab', 'square-plus')], [entry('edit', 'homeEditAction', 'pencil'), entry('remove', 'homeRemove', 'trash')]);
}

export function pageMenu(p: Electron.ContextMenuParams, back: boolean, forward: boolean, gate: boolean, searchEngine: SearchEngine = DEFAULT_SEARCH_ENGINE, mac = MAC): MenuEntry[] {
  const flags = p.editFlags;
  const linkText = p.linkText?.trim() ?? '';
  // A right click on a link selects its text on macOS; that is the link again, not a selection of its own.
  const selected = p.selectionText.trim(), selection = p.linkURL && !p.isEditable && selected === linkText ? '' : selected;
  const image = p.mediaType === 'image' && !!p.srcURL;
  const selectionItems: MenuItemEntry[] = [];
  if (selection) {
    const display = selection.replace(/\s+/g, ' ');
    const prefix = display.match(/^.{1,28}/u)![0];
    const snippet = display.length > prefix.length ? `${prefix}…` : prefix;
    selectionItems.push(entry('searchSelection', 'searchSelection', 'search', true, { engine: searchEngineName(searchEngine), snippet }));
    if (!p.linkURL && validWeb(selectedUrl(selection))) selectionItems.push(entry('openSelectedUrl', 'openSelectedUrl', 'globe', true, { snippet }));
  }
  const webLink = validWeb(p.linkURL);
  const navigation = [command('page.back', 'arrow-left', back), command('page.forward', 'arrow-right', forward), command('page.reload', 'rotate-cw')];
  return contextGroups(mac,
    p.linkURL ? [entry('openLink', 'openLink', 'square-plus', webLink), entry('openLinkWindow', 'openLinkWindow', 'app-window', webLink)] : [],
    p.linkURL ? [
      entry('copyLink', 'copyLink', 'link'),
      ...(linkText && !selection && !p.isEditable ? [entry('copyLinkText', 'copyLinkText', 'copy')] : []),
      entry('saveLink', 'saveLink', 'download', gate && webLink && /^https?:/i.test(p.linkURL)),
    ] : [],
    image ? [entry('openImage', 'openImage', 'image', validWeb(p.srcURL)), entry('copyImage', 'copyImage', 'images'), entry('saveImage', 'saveImage', 'image-down', gate && validWeb(p.srcURL) && /^https?:/i.test(p.srcURL))] : [],
    p.isEditable ? [entry('undo', 'undo', 'undo-2', flags.canUndo), entry('redo', 'redo', 'redo-2', flags.canRedo)] : [],
    p.isEditable ? [
      entry('cut', 'cut', 'scissors', flags.canCut), entry('copy', 'copy', 'copy', flags.canCopy), entry('paste', 'paste', 'clipboard', flags.canPaste),
      entry('pastePlain', 'pastePlain', 'clipboard-type', flags.canPaste), entry('selectAll', 'selectAll', 'square-dashed-text', flags.canSelectAll),
    ] : selection ? [entry('copy', 'copy', 'copy', flags.canCopy)] : [],
    selectionItems,
    p.linkURL || image || selection || p.isEditable ? [] : mac ? navigation : withKeys(navigation, mac),
    [entry('inspect', 'inspect')],
  );
}
