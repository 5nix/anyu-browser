import { t } from '../shared/i18n/index.ts';
import type { TabState } from '../shared/ipc.ts';

/** The browser's own pages: one icon and one name each, for the tab, the address field and the title band. */
const PAGES: Record<Exclude<TabState['kind'], 'web'>, { icon: string; title: () => string }> = {
  settings: { icon: 'settings', title: () => t('caveSettings') },
  history: { icon: 'history', title: () => t('command_history_open') },
  bookmarks: { icon: 'bookmark', title: () => t('command_bookmarks_open') },
};

export const internalPage = (kind: TabState['kind'] | undefined) => kind && kind !== 'web' ? PAGES[kind] : undefined;
