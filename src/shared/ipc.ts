// The one contract between the main process and the shell's own pages: the state it sends, the
// calls the pages may make and the events they may hear. The preload builds the bridge from
// CALLS and EVENTS, the main process must implement every call (Handlers), and the pages see
// the result as CaveApi, so a call that is missing or mistyped on any side fails the typecheck.
import type { Accent, Theme } from './appearance.ts';
import type { IconName } from '../renderer/icons.ts';
import type { GateView } from '../main/gate.ts';
import type { Locale, LocalePreference } from './i18n/index.ts';
import type { CommandId } from './commands.ts';
import type { Profile, ProfilePatch, SubscriptionVia, NodeSelection, SetupChoices } from './profile.ts';
import type { CreateProfileInput, ProfileSummary } from './profiles.ts';
import type { SetupStep } from './welcome.ts';
import type { UaMode, UaOverrideEntry, UaPreference } from './ua.ts';
import type { DownloadRoute, UpdateError, UpdateState } from '../main/updater.ts';

export interface Shortcut { id: number; name: string; url: string; favicon?: string | null }

/** Bytes on disk of one environment's folder; the four parts add up to `total`. */
export interface ProfileStorage {
  id: string;
  total: number;
  /** Rebuilt on demand: HTTP, compiled-code and GPU caches. */
  cache: number;
  /** What sites stored: cookies, IndexedDB, Cache Storage, service workers, local storage. */
  siteData: number;
  /** Files in the environment's own download folder. */
  downloads: number;
  other: number;
}
export interface SiteStorage { origin: string; bytes: number }
/** `sites` covers the current environment only, largest first. */
export interface StorageReport { profiles: ProfileStorage[]; sites: SiteStorage[] }
export interface ClearDataOptions { from: number; to: number; history: boolean; siteData: boolean; cache: boolean; downloads: boolean }
export interface CertificateDetails { issuer: string; subject: string; validFrom: string; validTo: string }
export interface HistoryRow { url: string; title: string; lastVisit: number; favicon?: string | null }

export interface TabState {
  id: number;
  kind: 'web' | 'settings' | 'history' | 'bookmarks';
  title: string;
  url: string;
  favicon: string | null;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  audible: boolean;
  pinned: boolean;
  muted: boolean;
  /** The page's process died; a reload brings it back. */
  crashed: boolean;
  insecure: boolean;
  /** Why the last load of the page failed (a Chromium net error), until something else is loaded. */
  error: { code: number; url: string; kind: 'network' | 'gate' | 'certificate'; generation: number } | null;
}
export interface DownloadState { id: number; name: string; path: string; received: number; total: number; paused: boolean; started: number; ended: number | null; exists: boolean; trashing?: boolean; trashFailed?: boolean; state: 'progressing' | 'completed' | 'cancelled' | 'interrupted' }
export type DownloadAction = 'pause' | 'resume' | 'cancel' | 'open' | 'reveal' | 'trash' | 'remove';
export interface CheckItem { id: number; title: string; pass: boolean; detail: string }
export type DelayOutcome = { status: 'untested' } | { status: 'measured'; ms: number } | { status: 'timeout' };
/** country: the egress last seen through that node in this run ('' until it has been checked) */
export interface NodeState { nodes: { source: string; name: string; type: string; delay: DelayOutcome; country: string }[]; selected: NodeSelection | null }

export type SearchPresetId = 'duckduckgo' | 'google' | 'bing';

export type SearchEngine =
  | { kind: SearchPresetId }
  | { kind: 'custom'; template: string };

export type TabLayout = 'top' | 'side';
export type SettingsSection = 'overview' | 'nodes' | 'env' | 'privacy' | 'downloads' | 'appearance' | 'advanced' | 'about';
/** In window coordinates (CSS pixels from the content area's top left). */
export interface Rect { x: number; y: number; width: number; height: number }
export type Permission = 'media-camera' | 'media-microphone' | 'geolocation' | 'notifications' | 'clipboard-read';
/** What can float above the page: each is an element of the overlay page, anchored to an element of the chrome. */
export type SurfaceName = 'siteInfo' | 'status' | 'menu' | 'contextMenu' | 'suggestions' | 'permission' | 'httpAuth' | 'restoreSession' | 'downloads' | 'bookmarkEdit';
export type MenuEntry = { separator: true } | MenuItemEntry;
export type MenuItemEntry = {
  id: string; label: string; enabled: boolean; icon?: IconName; shortcut?: string;
  /** Buttons in the row, which then does nothing itself: each has its own id, a label, and an icon or text to show. The menu stays open. */
  steps?: { id: string; label: string; enabled: boolean; icon?: IconName; text?: string }[];
};

export interface AddressSuggestion { id: string; kind: 'tab' | 'bookmark' | 'history' | 'search'; title: string; url: string; favicon?: string | null }
export interface AddressQueryResult { session: string; sequence: number; items: AddressSuggestion[]; unavailable: boolean }

export type Bookmark = { id: number; parent: number | null; position: number; kind: 'folder' | 'link'; title: string; url: string | null; favicon?: string | null };

export interface ShellState {
  fullscreen: boolean;
  chromeHidden: boolean;
  /** The hidden chrome is unfolded over the page. */
  unfolded: boolean;
  windowFocused: boolean;
  /** The frame shows the system's window material, so the pages leave it unpainted. */
  material: boolean;
  bookmarked: boolean;
  bookmarkMatches: Bookmark[];
  /** Native traffic-light origin; other platforms use the titlebar-area CSS environment variables. */
  trafficLightPosition: { x: number; y: number } | null;
  tabs: TabState[];
  recovery: { tabId: number; generation: number; kind: 'network' | 'gate' | 'certificate' | 'crash'; displayUrl: string; code: number | null; canRetry: boolean; canContinue: boolean } | null;
  shortcuts: Shortcut[];
  active: number | null;
  zoom: number;
  zoomError: boolean;
  addressTooLong: boolean;
  /** Origin of the web tab most recently in front ('' when none): the site "this site" refers to. */
  site: string;
  gate: GateView;
  downloads: DownloadState[];
  downloadsDir: string;
  defaultDownloadsDir: string;
  notice: string | null;
  tabLayout: TabLayout;
  sidebarWidth: number;
  accent: Accent;
  theme: Theme;
  showTime: boolean;
  clock24Hour: boolean;
  timezone: string;
  systemTimezone: string;
  locale: Locale;
  localePreference: LocalePreference;
  searchEngine: SearchEngine;
  restoreSession: boolean;
  /** The surface that is open, and where its anchor is. */
  surface: { name: SurfaceName; generation: number; anchor: Rect; viewport: { width: number; height: number } } | null;
  httpAuthPrompt: { id: string; origin: string; realm: string; error: boolean } | null;
  permissionPrompt: { id: string; origin: string; permissions: Permission[]; error: boolean } | null;
  address: { session: string } | null;
  contextMenu: { token: string; items: MenuEntry[] } | null;
  /** Which of the window's pages has the keyboard: the chrome, the page in front, or the overlay. */
  focus: 'chrome' | 'page' | 'overlay';
  settingsSection: SettingsSection;
  /** First-run setup: the derived step ('normal' outside setup), and whether setup is still unfinished. */
  setup: { step: SetupStep; pending: boolean };
  /** Current profile summary and total profile count for the toolbar badge. */
  currentProfile: { id: string; name: string; accent: Accent };
  profiles: ProfileSummary[];
  update: UpdateState & { downloadRoute: DownloadRoute | null };
  updateMenuUnseen: boolean;
}

export interface PermissionEntry { origin: string; permission: Permission; decision: 'allow' | 'deny' }
export interface SiteUaInfo { origin: string; preference: UaPreference; builtin: UaMode | null }

export type MonitorUrlTestResult =
  | { ok: true; ip: string; country: string }
  | { ok: false; message: string };

export interface PanelData {
  collapsedSources: string[];
  permissions: PermissionEntry[];
  uaOverrides: UaOverrideEntry[];
  profile: Profile;
  profileError: string | null;
  profileDir: string;
  saveDiagnosticLog: boolean;
  hostPlatform: string;
  nodes: NodeState;
  restartNeeded: boolean;
  profiles: ProfileSummary[];
  runtime: { electron: string; chrome: string; mihomo: string };
}

/** Every call a shell page can make, as the main process sees it. Each acts on the caller's own window. */
export interface CaveCalls {
  respondHttpAuth(id: string, credentials: { username: string; password: string } | null): void;
  respondPermission(id: string, decision: 'once' | 'allow' | 'deny'): void;
  beginAddress(): { session: string; initial: string };
  suggestAddress(session: string, sequence: number, input: string): AddressQueryResult;
  selectAddress(session: string, sequence: number, active: number): void;
  chooseAddress(session: string, sequence: number, id: string): boolean;
  submitAddress(session: string, input: string): boolean;
  testSuggestionBounds(): Rect;
  cancelAddress(session: string, focus: 'page' | 'chrome' | 'none'): void;
  getState(): ShellState;
  retryTab(id: number, generation: number): void;
  backFromError(id: number, generation: number): void;
  recoveryStatus(id: number, generation: number): void;
  continueCertificate(id: number, generation: number): void;
  importBookmarks(): { added: number; skipped: number };
  bookmarkChildren(parent: number | null): Bookmark[];
  bookmarkMove(id: number, parent: number | null, position: number): void;
  bookmarkAdd(parent: number | null, kind: Bookmark["kind"], title: string, url: string | null): number;
  bookmarkUpdate(id: number, title: string, url: string | null): void;
  bookmarkRemove(id: number): void;
  clearData(options: ClearDataOptions): void;
  historyDelete(urls: string[]): void;
  historyList(query: string, before: number | null, limit: number): HistoryRow[];
  shortcuts(): Shortcut[];
  saveShortcut(input: { id?: number; name: string; url: string }): void;
  removeShortcut(id: number): void;
  newTab(url?: string): void;
  closeTab(id: number): void;
  pinTab(id: number, pinned: boolean): void;
  moveTab(id: number, index: number): void;
  duplicateTab(id: number): void;
  setTabMuted(id: number, muted: boolean): void;
  activate(id: number): void;
  navigate(input: string): void;
  run(command: CommandId): void;
  find(text: string, forward: boolean): void;
  stopFind(keepSelection?: boolean): void;
  /** Hands the keyboard to the page in front. */
  focusPage(): void;
  closeFind(): void;
  openSettings(section?: SettingsSection): void;
  toggleSurface(name: SurfaceName): void;
  closeSurface(): void;
  /** `field`: whether the address has a selection, and any text. */
  openAddressMenu(anchor: Rect, field: { selection: boolean; text: boolean }): void;
  openTabMenu(tabId: number, anchor: Rect): void;
  openTabStripMenu(anchor: Rect): void;
  openShortcutMenu(id: number, anchor: Rect): void;
  contextAction(token: string, id: string): void;
  setSurfaceBounds(session: string, sequence: number, bounds: Rect, generation: number): boolean;
  setAnchors(anchors: Partial<Record<SurfaceName, Rect>>): void;
  setTabLayout(layout: TabLayout): void;
  setShowTime(enabled: boolean): void;
  setClock24Hour(enabled: boolean): void;
  /** Without `commit` the window only follows a drag; nothing is saved or announced. */
  /** While its edge is dragged (`commit` false) only the window it is dragged in follows; null drops that and leaves the saved width as it is. */
  setSidebarWidth(width: number | null, commit: boolean): void;
  /** Folds the unfolded chrome up again, for a press beside it. */
  foldChrome(): void;
  /** One frame of the chrome being shown or hidden, both from 0 to 1: how much room the page leaves for it, and how much of it is there. */
  slidePage(room: number, open: number): void;
  setAccent(accent: Accent): void;
  setTheme(theme: Theme): void;
  setLocale(locale: LocalePreference): void;
  restoreSession(): void;
  discardSession(): void;
  setRestoreSession(enabled: boolean): void;
  setSearchEngine(engine: SearchEngine): boolean;
  downloadAction(id: number, action: DownloadAction): void;
  chooseDownloadsDir(): string | null;
  resetDownloadsDir(): void;
  revealDownloadsDir(): void;
  siteInfo(): { permissions: PermissionEntry[]; cookies: number; certificate: CertificateDetails | null; ua: SiteUaInfo | null };
  panelData(): PanelData;
  removePermission(origin: string, permission: Permission): void;
  setSiteUa(origin: string, preference: UaPreference): void;
  updateProfile(patch: ProfilePatch): PanelData;
  importSubscriptionFile(): boolean;
  importSubscriptionText(text: string): void;
  addSubscription(url: string, via: SubscriptionVia): void;
  updateSource(id: string): void;
  updateSourceFile(id: string): boolean;
  updateSourceText(id: string, text: string): void;
  renameSource(id: string, name: string): void;
  removeSource(id: string): void;
  selectNode(source: string, name: string): void;
  testDelays(sourceId?: string): void;
  testMonitorUrl(url: string): MonitorUrlTestResult;
  setCollapsedSources(ids: string[]): void;
  measureExit(): { country: string; colo: string };
  pause(): void;
  resume(): void;
  restartAndCheck(): void;
  runChecks(): CheckItem[];
  copyReport(): void;
  clearSite(url: string): void;
  resetEnvironment(): void;
  storageReport(): StorageReport;
  /** Clears only rebuildable caches. Another environment must not be running. */
  clearProfileCache(id: string): void;
  setSaveDiagnosticLog(enabled: boolean): void;
  exportDiagnosticLog(): void;
  restart(): void;
  /** Records a setup choice; the window follows the step derived from it. */
  setSetup(choices: Partial<SetupChoices>): void;
  /** Leaves "set up later" and shows setup at the derived step. */
  continueSetup(): void;
  /** Resets setup completion flags without deleting profile data or changing the gate. */
  restartSetup(): void;
  /** Whether something accepts connections at the configured local proxy port (loopback only). */
  localPortOpen(): boolean;
  createProfile(input: CreateProfileInput): ProfileSummary;
  renameProfile(id: string, name: string): ProfileSummary[];
  deleteProfile(id: string): ProfileSummary[];
  launchProfile(id: string): void;
  switchProfile(id: string): void;
  importProfileDirectory(): ProfileSummary | null;
  revealProfileDir(id?: string): void;
  checkForUpdates(): UpdateState;
  setAutoCheckUpdates(enabled: boolean): void;
  openUpdateUrl(url?: string): void;
  downloadUpdate(): UpdateState;
  cancelUpdateDownload(): UpdateState;
  installUpdate(): UpdateState;
}

/** Every event the main process sends to a shell page, with its payload. */
export interface CaveEvents {
  state: ShellState;
  addressResults: AddressQueryResult & { active: number };
  found: { tabId: number; query: string; active: number; total: number };
  resetFind: { keepText: boolean };
  focusAddress: void;
  cancelAddressEdit: void;
  openFind: void;
  section: SettingsSection;
  shortcutAction: { id: number; action: 'edit' | 'remove' };
}

/** The names at run time. A Record, so leaving one out (or adding a stray one) does not compile. */
export const CALLS: Record<keyof CaveCalls, true> = {
  respondHttpAuth: true, respondPermission: true, retryTab: true, backFromError: true, recoveryStatus: true, continueCertificate: true,
  testSuggestionBounds: true, beginAddress: true, suggestAddress: true, selectAddress: true, chooseAddress: true, submitAddress: true, cancelAddress: true,
  importBookmarks: true, bookmarkChildren: true, bookmarkMove: true, bookmarkAdd: true, bookmarkUpdate: true, bookmarkRemove: true,
  clearData: true, historyDelete: true, historyList: true, shortcuts: true, saveShortcut: true, removeShortcut: true, getState: true, newTab: true, closeTab: true, pinTab: true, moveTab: true, duplicateTab: true, setTabMuted: true, activate: true, navigate: true, run: true, find: true, stopFind: true, focusPage: true, closeFind: true,
  setSurfaceBounds: true, openAddressMenu: true, openTabMenu: true, openTabStripMenu: true, openShortcutMenu: true, contextAction: true, openSettings: true, toggleSurface: true, closeSurface: true, setAnchors: true, setTabLayout: true, setShowTime: true, setClock24Hour: true, setSidebarWidth: true, foldChrome: true, slidePage: true, setAccent: true, setTheme: true, setLocale: true, restoreSession: true, discardSession: true, setRestoreSession: true, setSearchEngine: true, downloadAction: true, chooseDownloadsDir: true, resetDownloadsDir: true, revealDownloadsDir: true,

  siteInfo: true, removePermission: true, setSiteUa: true, panelData: true, updateProfile: true, importSubscriptionFile: true, importSubscriptionText: true, addSubscription: true, updateSource: true, updateSourceFile: true, updateSourceText: true, renameSource: true, removeSource: true,
  selectNode: true, testDelays: true, testMonitorUrl: true, setCollapsedSources: true, measureExit: true, pause: true, resume: true, restartAndCheck: true, runChecks: true, copyReport: true,
  clearSite: true, resetEnvironment: true, storageReport: true, clearProfileCache: true, restart: true, setSetup: true, continueSetup: true, restartSetup: true, localPortOpen: true,
  setSaveDiagnosticLog: true, exportDiagnosticLog: true,
  createProfile: true, renameProfile: true, deleteProfile: true, launchProfile: true, switchProfile: true, importProfileDirectory: true, revealProfileDir: true,
  checkForUpdates: true, setAutoCheckUpdates: true, openUpdateUrl: true, downloadUpdate: true, cancelUpdateDownload: true, installUpdate: true,
};
export const EVENTS: Record<keyof CaveEvents, true> = { state: true, addressResults: true, found: true, resetFind: true, focusAddress: true, cancelAddressEdit: true, openFind: true, section: true, shortcutAction: true };

export const channel = (name: keyof CaveCalls | keyof CaveEvents): string => `cave:${name}`;

/** What the main process implements: a call that returns nothing may return anything (it is dropped). */
export type Handlers = {
  [K in keyof CaveCalls]: (...args: Parameters<CaveCalls[K]>) => ReturnType<CaveCalls[K]> extends void ? unknown : ReturnType<CaveCalls[K]> | Promise<ReturnType<CaveCalls[K]>>;
};

/** What a shell page holds as `cave`. */
export type CaveApi = {
  [K in keyof CaveCalls]: (...args: Parameters<CaveCalls[K]>) => Promise<ReturnType<CaveCalls[K]>>;
} & {
  platform: string;
  on<E extends keyof CaveEvents>(event: E, listener: (data: CaveEvents[E]) => void): void;
};

export type { GateView, UpdateError };
