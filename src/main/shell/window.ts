import { trustworthyPermissionOrigin } from './permission-origin.ts';
// One browser window. Its chrome page fills it and draws the tab strip and toolbar (on top) or
// the sidebar (on the left); the active tab, or the settings page as a tab of its own, sits
// over the rest; the overlay page comes on top while a surface is open (surfaces.ts).
import { BaseWindow, BrowserWindow, View, WebContentsView, nativeTheme, clipboard, screen, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { restorableUrl, type SavedTab, type SavedWindow } from './session-snapshot.ts';
import { ClosedTabs } from './closed-tabs.ts';
import { moveOrder, pinOrder } from './tab-order.ts';
import { join } from 'node:path';
import { zoomOrigin, zoomStep } from '../../shared/zoom.ts';
import { t } from '../../shared/i18n/index.ts';
import { canBookmarkTab, searchUrl, selectedUrl, toUrl } from '../../shared/url.ts';
import { FRAME, METRICS, SETUP_CAPTION, between, captionHeight, pageBounds, peekBounds, setupTrafficLights, trafficLights, type ChromeMode } from '../../shared/layout.ts';
import { channel, type CaveEvents, type SettingsSection, type ShellState, type TabLayout, type MenuEntry, type Rect, type SurfaceName, type Permission } from '../../shared/ipc.ts';
import { frameMaterial, mac, titleBar } from '../platform.ts';
import { Peek, PEEK_ENTER_MS } from './peek.ts';
import { addressMenu, offers, pageMenu, shortcutMenu, tabMenu, tabStripMenu, toolbarMenu, validWeb, type WindowMenuState } from './context-menu.ts';
import { type CommandId } from '../../shared/commands.ts';
import { DEFAULT_PROFILE_ID } from '../../shared/profiles.ts';
import type { LocalSuggestion, LocalTab } from './suggestions.ts';
import type { AddressQueryResult } from '../../shared/ipc.ts';
import { PermissionQueue } from '../permission-queue.ts';
import { Surfaces } from './surfaces.ts';
import { displayFailureUrl } from './recovery.ts';
import { Tab, WEB, type TabHost } from './tab.ts';
import { originOf } from '../../shared/content-blocker.ts';

/** Chromium's own URL limit; anything longer from a page of ours is refused. */
const MAX_ADDRESS = 2 * 1024 * 1024;
const backgroundE2e = process.env.CAVE_E2E_BACKGROUND === '1';
const theme = () => (nativeTheme.shouldUseDarkColors ? FRAME.dark : FRAME.light);

/** Whether a rectangle sent by a page is well formed and inside the given area. */
const fits = (r: Rect, area: { width: number; height: number }): boolean => !!r && typeof r === 'object'
  && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.x >= 0 && r.y >= 0 && r.width >= 0 && r.height >= 0 && r.x + r.width <= area.width && r.y + r.height <= area.height;

/** What a window needs from the browser it belongs to. */
export interface WindowHost {
  bookmarkMatches(url: string): import('../../shared/ipc.ts').Bookmark[];
  toggleBookmark(win: ShellWindow): void;
  suggest(win: ShellWindow, input: string): { items: LocalSuggestion[]; unavailable: boolean };
  activateSuggestion(target: LocalTab): boolean;
  favicon(url: string): string | null;
  fetchFavicon(tab: Tab, url: string, icons: string[], chrome: WebContents, active: () => boolean, cache: boolean): Promise<string | null>;
  historyVisit(url: string, title: string, typed: boolean): void;
  historyTitle(url: string, title: string): void;
  rendererDir: string;
  preload: string;
  tabLayout(): TabLayout;
  setTabLayout(layout: TabLayout): void;
  sidebarWidth(): number;
  chromeCollapsed(): boolean;
  saveChromeCollapsed(collapsed: boolean): void;
  /** The part of the state that is the same in every window. */
  shared(): Pick<ShellState, 'shortcuts' | 'gate' | 'downloads' | 'downloadsDir' | 'defaultDownloadsDir' | 'notice' | 'locale' | 'localePreference' | 'accent' | 'theme' | 'showTime' | 'clock24Hour' | 'timezone' | 'systemTimezone' | 'searchEngine' | 'restoreSession' | 'setup' | 'currentProfile' | 'profiles' | 'update' | 'updateMenuUnseen'>;
  updateMenuTag(): string | null;
  updateMenuOpened(win: ShellWindow): void;
  refreshProfiles(): void;
  canBrowse(): boolean;
  newWindow(url?: string): void;
  run(id: CommandId, win: ShellWindow): void;
  prepareTab(wc: WebContents): void;
  readNotifications(wc: WebContents | null): void;
  allowCertificate(host: string, fingerprint: string): boolean;
  hasCertificateException(url: string): boolean;
  permissionDecision(origin: string, permission: Permission): 'allow' | 'deny' | null;
  savePermissions(origin: string, permissions: Permission[], decision: 'allow' | 'deny'): void;
  getZoom(origin: string): number;
  setZoom(origin: string, value: number): void;
  load(wc: WebContents, url: string): void;
  forget(wc: WebContents): void;
  back(wc: WebContents): void;
  focused(win: ShellWindow): void;
  closedTabsChanged(): void;
  activeStateChanged(): void;
  sessionChanged(): void;
  sessionResume(): void;
  windowClosing(): void;
  lastTabClosed(): void;
  closed(win: ShellWindow): void;
}

type AuthCredentials = { username: string; password: string };
type Prompt = { kind: 'permission'; id: string; wc: WebContents; key: string; origin: string; permissions: Permission[]; valid: () => boolean; error: boolean } | { kind: 'auth'; id: string; wc: WebContents; key: string; origin: string; realm: string; error: boolean };

export class ShellWindow implements TabHost {
  readonly win: BaseWindow;
  readonly chrome: WebContentsView;
  readonly settings: WebContentsView;
  /** First-run setup. It replaces `root` in the window: while it is shown, nothing of the browser is attached. */
  readonly welcome: WebContentsView;
  /** Holds every browser view (chrome, pages, overlay). Detached as a whole during setup, so no
   *  browser view can be shown, focused or clicked then, whatever adds itself to it meanwhile. */
  private readonly root = new View();
  private setup = false;
  get inSetup(): boolean { return this.setup; }
  readonly history: WebContentsView;
  readonly bookmarks: WebContentsView;
  readonly overlay: WebContentsView;
  /** Paints the open card's shadow. It ignores the mouse, so the shadow can never take a press. */
  private shadow: BrowserWindow;
  private shadowCard: Rect | null = null;
  private shadowHide: ReturnType<typeof setTimeout> | null = null;
  readonly recovery: WebContentsView;
  private recoveryVisible = false;
  readonly surfaces: Surfaces;
  private addressSession: { session: string; tab: number | null; sequence: number; items: LocalSuggestion[]; unavailable: boolean; active: number } | null = null;
  private keepingAddress = false;
  private suggestionPress = false;
  private pendingAddressCancel: ReturnType<typeof setTimeout> | null = null;
  private cancelAfterSuggestionPress: (() => void) | null = null;
  private generations = new Map<number, number>();
  private settingsTab: Tab;
  private historyTab: Tab;
  private bookmarksTab: Tab;
  private tabs: Tab[] = [];
  private closedTabs = new ClosedTabs();
  get canReopenTab(): boolean { return this.closedTabs.available; }
  get canBookmark(): boolean { const tab = this.tabs.find((t) => t.id === this.active); return canBookmarkTab(tab?.state); }
  private homes = new Map<number, WebContentsView>();
  private visibleHome: number | null = null;
  private active: number | null = null;
  private zoomError = false;
  private addressTooLong = false;
  private fullscreen = false;
  private fullscreenTarget: boolean | null = null;
  private chromeHidden: boolean;
  private readonly peek = new Peek(
    () => this.peekChanged(),
    () => !!this.surfaces.state || !!this.addressSession || this.findOpen || this.chromePressed,
    () => this.pointerOverPeek(),
  );
  /** A mouse button is down in the chrome (a tab or the sidebar's edge may be on its way). */
  private chromePressed = false;
  /** The chrome is above the page: it peeks, slides away again, or is being kept and the page still moves out from under it. */
  private raised = false;
  /** How much room the page leaves for the chrome now: 1 shown, 0 hidden. The chrome page moves it frame by frame together with itself. */
  private room: number;
  /** How much of the chrome is there: more than `room` while it peeks. */
  private open: number;
  /** The chrome page is hidden, stuck or gone: whatever it was moving arrives without it. */
  private arrive: ReturnType<typeof setTimeout> | null = null;

  /** A card asked for while its button was hidden; it opens when the peeking chrome reports the button. */
  private awaitingAnchor: 'status' | 'bookmarkEdit' | null = null;
  private lastGate: string | null = null;
  /** The page card's hairline. A native view, so it does not blink when the chrome page changes size for a peek. */
  private readonly rim = new View();
  private resizeSettled: ReturnType<typeof setTimeout> | null = null;
  private htmlFullscreenTabId: number | null = null;
  private htmlFullscreenPrevWindow = false;
  private findOpen = false;
  private findRequest: { tab: Tab; text: string; requestId: number } | null = null;
  /** The web tab most recently in front: "this site" for the settings page. */
  private lastWeb: number | null = null;
  /** Which of the window's pages has the keyboard. */
  private focus: ShellState['focus'] = 'chrome';
  private settingsSection: SettingsSection = 'overview';
  private permissionQueue = new PermissionQueue<Prompt, boolean | AuthCredentials>();
  /** The request the tab in front is waiting on; other tabs' requests wait for their tab. */
  private get prompt() { const wc = this.tabs.find(t => t.id === this.active)?.wc; return wc ? this.permissionQueue.find(p => p.wc === wc) : null; }
  private get permission() { const p = this.prompt; return p?.kind === 'permission' ? p : null; }
  private get auth() { const p = this.prompt; return p?.kind === 'auth' ? p : null; }
  private suppressed = new Map<WebContents, Set<string>>();
  private grantedOnce = new Map<WebContents, Set<string>>();
  private bookmarkTarget: { tab: number | null; url: string } | null = null;
  private closing = false;
  private resetting = false;
  /** Current height of the Windows/Linux caption-button band. */
  private caption: number;
  private menu: { token: string; items: MenuEntry[]; kind: 'toolbar' | 'tab' | 'tabStrip' | 'page' | 'address' | 'shortcut'; tab?: Tab; params?: Electron.ContextMenuParams; shortcutId?: number; pageContents?: WebContents } | null = null;

  constructor(private host: WindowHost) {
    const t = theme();
    const layout = host.tabLayout();
    this.chromeHidden = host.chromeCollapsed();
    this.room = this.open = this.chromeHidden ? 0 : 1;
    this.caption = captionHeight(layout);
    this.win = new BaseWindow({
      width: 1280,
      height: 860,
      minWidth: 720,
      minHeight: 480,
      title: 'Anyu',
      icon: join(host.rendererDir, 'app-icon.png'),
      backgroundColor: frameMaterial ? '#00000000' : t.frame,
      ...frameMaterial,
      show: false,
      // Off-screen keeps a test window off the desktop on macOS, which still draws it; elsewhere
      // an off-screen window is occluded and its pages turn hidden.
      ...(backgroundE2e && mac ? { x: -32000, y: -32000 } : {}),
      autoHideMenuBar: false,
      ...titleBar(t.frame, t.symbol, layout),
    });
    if (!mac) this.win.setMenuBarVisibility(false);
    const ui = { preload: host.preload, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false };
    this.chrome = new WebContentsView({ webPreferences: ui });
    this.settings = new WebContentsView({ webPreferences: ui });
    this.welcome = new WebContentsView({ webPreferences: ui });
    this.history = new WebContentsView({ webPreferences: ui });
    this.bookmarks = new WebContentsView({ webPreferences: ui });
    this.overlay = new WebContentsView({ webPreferences: { ...ui, backgroundThrottling: false } });
    this.recovery = new WebContentsView({ webPreferences: { ...ui, focusOnNavigation: false } });
    this.recovery.webContents.on('focus', () => this.focused());
    this.recovery.webContents.on('before-input-event', this.escapeOnKeyDown);
    this.recovery.webContents.on('before-mouse-event', (_event, mouse) => {
      if (mouse.type === 'mouseMove' || mouse.type === 'mouseEnter') this.pagePointer();
      if (mouse.type === 'mouseDown') { this.outsidePress(); this.focused(); }
    });
    this.overlay.setBackgroundColor('#00000000');
    this.shadow = new BrowserWindow({ parent: this.win, show: false, ...(process.platform === 'win32' ? { width: 1, height: 1 } : {}), backgroundColor: '#00000000', frame: false, transparent: true, hasShadow: false, focusable: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, roundedCorners: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    this.shadow.setIgnoreMouseEvents(true);
    if (process.platform === 'win32') this.shadow.webContents.once('did-finish-load', () => {
      // Show a transparent, click-through 1px window once. Showing it for each menu
      // would add Windows' own entrance animation to our instant card appearance.
      const show = () => { if (this.alive && !this.shadow.isDestroyed()) this.shadow.showInactive(); };
      if (this.win.isVisible()) show(); else this.win.once('show', show);
    });
    this.shadow.webContents.on('will-navigate', (e) => e.preventDefault());
    this.shadow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    void this.shadow.loadFile(join(host.rendererDir, 'shadow.html'));
    for (const [v, page] of [[this.chrome, 'shell.html'], [this.settings, 'settings.html'], [this.welcome, 'welcome.html'], [this.history, 'history.html'], [this.bookmarks, 'bookmarks.html'], [this.overlay, 'overlay.html'], [this.recovery, 'internal-error.html']] as const) {
      // The shell's own pages never navigate anywhere and never open windows.
      v.webContents.on('will-navigate', (e) => e.preventDefault());
      v.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      void v.webContents.loadFile(join(host.rendererDir, page));
    }
    this.chrome.webContents.on('before-input-event', this.escapeOnKeyDown);
    this.chrome.webContents.on('focus', () => this.setFocus('chrome'));
    this.chrome.webContents.on('before-mouse-event', (_event, mouse) => {
      if (this.chromeMode === 'collapsed') this.chromePointer(mouse);
      if (mouse.type === 'mouseDown') this.chromePressed = true;
      if (mouse.type === 'mouseUp') { this.chromePressed = false; if (!this.pointerOverPeek()) this.peek.leave(); }
      if (mouse.type !== 'mouseDown') return;
      const anchor = this.surfaces.anchor('suggestions');
      if (this.addressSession && (!anchor || mouse.x < anchor.x || mouse.x >= anchor.x + anchor.width || mouse.y < anchor.y || mouse.y >= anchor.y + anchor.height)) this.send(this.chrome, 'cancelAddressEdit');
      this.surfaces.outsidePress(mouse.x, mouse.y);
    });
    this.overlay.webContents.on('focus', () => this.setFocus('overlay'));
    this.overlay.webContents.on('before-mouse-event', (_event, mouse) => {
      if (this.surfaces.state?.name !== 'suggestions') return;
      if (mouse.type === 'mouseDown') {
        this.suggestionPress = true;
        if (this.pendingAddressCancel) { clearTimeout(this.pendingAddressCancel); this.pendingAddressCancel = null; }
      } else if (mouse.type === 'mouseUp') {
        this.suggestionPress = false;
        if (this.cancelAfterSuggestionPress) this.pendingAddressCancel = setTimeout(this.cancelAfterSuggestionPress, 100);
      }
    });
    this.settingsTab = Tab.settings(this.settings);
    this.settingsTab.host = this;
    this.historyTab = Tab.history(this.history);
    this.historyTab.host = this;
    this.bookmarksTab = Tab.bookmarks(this.bookmarks);
    this.bookmarksTab.host = this;
    this.surfaces = new Surfaces(
      this.root,
      this.overlay,
      () => [this.chrome.webContents, this.recovery.webContents, ...this.tabs.map((tab) => tab.wc)].find((wc) => wc.isFocused()) ?? null,
      () => this.broadcast(),
      // Closing a surface answers nothing: a waiting prompt returns once nothing else is in front.
      () => { queueMicrotask(() => this.showPermission()); this.menu = null; if (!this.keepingAddress) this.addressSession = null; this.peek.leave(); },
      () => this.focusPage(),
      () => this.win.getContentBounds(),
      (card) => this.castShadow(card),
    );
    this.paint();
    nativeTheme.on('updated', this.paint);
    this.rim.setBorderRadius(METRICS.radius + 1);
    this.root.addChildView(this.chrome);
    this.root.addChildView(this.rim);
    this.root.addChildView(this.overlay);
    this.setup = this.host.shared().setup.step !== 'normal';
    this.win.contentView.addChildView(this.setup ? this.welcome : this.root);
    // While the window is being resized only what is in sight follows; the hidden tabs catch up once.
    this.win.on('resize', () => {
      this.layout({ visibleOnly: true });
      if (this.resizeSettled) clearTimeout(this.resizeSettled);
      this.resizeSettled = setTimeout(() => { this.resizeSettled = null; this.layout(); }, 150);
    });
    this.win.on('enter-full-screen', () => this.fullscreenChanged(true));
    this.win.on('leave-full-screen', () => this.fullscreenChanged(false));
    this.win.on('move', () => { if (this.alive) this.castShadow(this.shadowCard); });
    this.win.on('focus', () => { if (this.alive) { this.broadcast(); host.focused(this); host.readNotifications(this.current); } });
    this.win.on('blur', () => {
      if (!this.alive) return;
      this.addressSession = null;
      this.chromePressed = false;
      if (!this.findOpen) this.peek.hide();
      this.broadcast();
      // A prompt waiting behind another card would open now and pull the focus back to this window.
      if (!this.prompt && this.surfaces.state?.name !== 'restoreSession') this.surfaces.close(false);
    });
    // Windows routes right-clicks on drag regions to the system menu, never to the page.
    this.win.on('system-context-menu', (event, point) => {
      if (this.setup) return;
      event.preventDefault();
      const b = this.win.getContentBounds();
      this.openTabStripMenu({ x: Math.max(0, point.x - b.x), y: Math.max(0, point.y - b.y), width: 0, height: 0 });
    });
    const cleanup = () => {
      this.closing = true;
      this.surfaces.dispose();
      this.peek.reset();
      if (this.arrive) clearTimeout(this.arrive);
      if (this.resizeSettled) clearTimeout(this.resizeSettled);
      this.clearPendingAddressCancel();
      this.permissionQueue.clear();
      if (this.shadowHide) { clearTimeout(this.shadowHide); this.shadowHide = null; }
    };
    this.win.on('close', () => { host.windowClosing(); cleanup(); });
    this.win.on('closed', () => {
      cleanup();
      nativeTheme.off('updated', this.paint);
      const contents = [...new Set([
        ...this.tabs.map((tab) => tab.wc),
        ...this.ui.map((v) => v.webContents),
        ...(this.shadow.isDestroyed() ? [] : [this.shadow.webContents]),
      ])];
      // BaseWindow does not own its WebContents. Retain this window and its views until
      // every page has finished closing, then leave the native destroyed callback before
      // removing the owner (and potentially quitting the app).
      const destroyed = Promise.all(contents.map((wc) => new Promise<void>((resolve) => {
        if (wc.isDestroyed()) resolve();
        else wc.once('destroyed', () => resolve());
      })));
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fallback);
        setImmediate(() => host.closed(this));
      };
      const fallback = setTimeout(finish, 2000);
      void destroyed.then(finish);
      if (!this.shadow.isDestroyed()) this.shadow.destroy();
      for (const wc of contents) {
        host.forget(wc);
        if (!wc.isDestroyed()) wc.close();
      }
    });
    this.chrome.webContents.once('did-finish-load', () => {
      if (!this.alive) return;
      if (backgroundE2e) this.win.showInactive(); else this.win.show();
    });
    this.layout();
  }

  /** Window and view backgrounds follow the system theme, so nothing flashes white in dark mode. */
  private paint = (): void => {
    const t = theme();
    const material = this.material;
    this.win.setBackgroundColor(frameMaterial ? '#00000000' : t.frame);
    this.root.setBackgroundColor(material ? t.tint : t.frame);
    this.rim.setBackgroundColor(t.rim);
    if (!mac) this.win.setTitleBarOverlay({ color: t.frame, symbolColor: t.symbol, height: this.caption });
    this.paintChrome();
    this.settings.setBackgroundColor(t.surface);
    this.welcome.setBackgroundColor(t.surface);
  };

  /** The system's material shows through the frame, unless the user asked for less of that. */
  private get material(): boolean { return !!frameMaterial && !nativeTheme.prefersReducedTransparency && !nativeTheme.shouldUseHighContrastColors; }

  /** Opaque wherever it can be, for sharper text; see-through while it lies over the page or on the material. */
  private paintChrome(): void { this.chrome.setBackgroundColor(this.material || this.chromeHidden || this.raised ? '#00000000' : theme().frame); }

  get state(): ShellState {
    const web = this.tabs.find((t) => t.id === this.lastWeb);
    const bookmarkMatches = this.canBookmark && this.current ? this.host.bookmarkMatches(this.current.getURL()) : [];
    const tabLayout = this.host.tabLayout();
    return {
      ...this.host.shared(),
      bookmarked: bookmarkMatches.length > 0,
      bookmarkMatches,
      tabs: this.tabs.map((t) => t.state),
      recovery: this.recoveryState,
      active: this.active,
      zoom: this.zoomValue,
      settingsSection: this.settingsSection,
      zoomError: this.zoomError,
      addressTooLong: this.addressTooLong,
      site: web ? originOf(web.wc.getURL()) : '',
      fullscreen: this.fullscreen,
      chromeHidden: this.chromeHidden,
      peek: this.peek.shown,
      windowFocused: this.win.isFocused(),
      material: this.material,
      tabLayout,
      sidebarWidth: this.host.sidebarWidth(),
      surface: this.surfaces.state,
      address: this.addressSession && { session: this.addressSession.session },
      httpAuthPrompt: this.auth && { id: this.auth.id, origin: this.auth.origin, realm: this.auth.realm, error: this.auth.error },
      permissionPrompt: this.permission && { id: this.permission.id, origin: this.permission.origin, permissions: this.permission.permissions, error: this.permission.error },
      contextMenu: this.menu && { token: this.menu.token, items: this.menu.items },
      focus: this.focus,
      trafficLightPosition: mac ? (this.setup ? setupTrafficLights() : trafficLights(tabLayout)) : null,
    };
  }

  private get recoveryState(): ShellState['recovery'] {
    const tab = this.tabs.find((t) => t.id === this.active && t.kind === 'web');
    if (!tab) return null;
    const state = tab.state;
    if (!state.crashed && !state.error) return null;
    const target = tab.recoveryTarget;
    return { tabId: tab.id, generation: tab.recoveryGeneration, kind: state.crashed ? 'crash' : state.error!.kind, displayUrl: displayFailureUrl(target), code: state.crashed ? null : state.error!.code, canRetry: !tab.retryPending && WEB.test(target) && target !== 'about:blank', canContinue: !tab.retryPending && tab.canContinueCertificate };
  }

  retryTab(id: number, generation: number): void {
    const recovery = this.recoveryState;
    const tab = this.tabs.find((t) => t.id === id);
    if (!recovery || recovery.tabId !== id || recovery.generation !== generation || !recovery.canRetry || !tab) return;
    tab.retryPending = true;
    this.host.load(tab.wc, tab.recoveryTarget);
    this.broadcast();
  }

  backFromError(id: number, generation: number): void {
    const recovery = this.recoveryState;
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab || recovery?.tabId !== id || recovery.generation !== generation || recovery.kind !== 'certificate') return;
    this.host.forget(tab.wc);
    this.host.back(tab.wc);
  }

  invalidateCertificates(host?: string): void { for (const tab of this.tabs) tab.invalidateCertificate(host); this.broadcast(); }

  certificateTab(wc: WebContents): Tab | undefined { return this.tabs.find(t => t.kind === 'web' && t.wc === wc); }

  continueCertificate(id: number, generation: number): void {
    const recovery = this.recoveryState;
    const tab = this.tabs.find(t => t.id === id);
    if (!tab || recovery?.tabId !== id || recovery.generation !== generation || recovery.kind !== 'certificate' || !recovery.canContinue) return;
    const challenge = tab.takeCertificate(generation);
    if (!challenge) return;
    if (!this.host.allowCertificate(challenge.host, challenge.fingerprint)) return;
    this.retryTab(id, generation);
  }

  recoveryStatus(id: number, generation: number): void {
    const recovery = this.recoveryState;
    if (recovery?.tabId === id && recovery.generation === generation && recovery.kind === 'gate') this.openAnchored('status');
  }

  reload(hard = false): void {
    const recovery = this.recoveryState;
    if (recovery) this.retryTab(recovery.tabId, recovery.generation);
    else if (hard) this.current?.reloadIgnoringCache(); else this.current?.reload();
  }

  gateState(): string { return this.host.shared().gate.state; }
  hasCertificateException(url: string): boolean { return this.host.hasCertificateException(url); }

  /** The shell's own pages in this window. */
  private get ui(): WebContentsView[] {
    return [this.chrome, this.settings, this.welcome, this.history, this.bookmarks, this.overlay, this.recovery, ...this.homes.values()];
  }

  isUi(wc: WebContents): boolean {
    return this.ui.some((v) => v.webContents === wc);
  }

  requestHttpAuth(wc: WebContents, details: Electron.AuthenticationResponseDetails, info: Electron.AuthInfo, callback: (username?: string, password?: string) => void): void {
    const tab = this.tabs.find(t => t.kind === 'web' && t.wc === wc && t.id === this.active);
    let origin = '';
    try {
      const url = new URL(details.url);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && url.hostname.toLowerCase() === info.host.toLowerCase() && Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === info.port) origin = url.origin;
    } catch {}
    if (!tab || !details.isRequestForNavigation || !wc.isLoadingMainFrame() || tab.recoveryTarget !== details.url || !origin) return callback();
    const item: Prompt = { kind: 'auth', id: randomUUID(), wc, key: randomUUID(), origin, realm: info.realm.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 256), error: false };
    const first = !this.prompt;
    this.permissionQueue.enqueue(item, result => { if (typeof result === 'object') callback(result.username, result.password); else callback(); });
    if (first) { this.surfaces.close(false); this.showPermission(); }
  }

  respondHttpAuth(id: string, credentials: AuthCredentials | null): void {
    const p = this.auth;
    if (!p || p.id !== id || this.surfaces.state?.name !== 'httpAuth') return;
    if (credentials !== null && (!credentials || typeof credentials.username !== 'string' || typeof credentials.password !== 'string' || credentials.username.length > 1024 || credentials.password.length > 1024)) { p.error = true; this.broadcast(); return; }
    this.permissionQueue.finish(p, credentials ?? false);
    this.closePromptSurface(true);
  }

  /** The user closed the surface in front: Escape or a press beside the card refuses a prompt. */
  dismissSurface(): void {
    const name = this.surfaces.state?.name;
    if (name === 'permission') this.finishPermission(false);
    else if (name === 'httpAuth' && this.auth) this.permissionQueue.finish(this.auth, false);
    this.surfaces.close();
  }

  notificationPermission(wc: WebContents, origin: string): NotificationPermission {
    const key = `${origin}:notifications`;
    const decision = this.host.permissionDecision(origin, 'notifications');
    if (decision === 'deny' || this.suppressed.get(wc)?.has(key)) return 'denied';
    return decision === 'allow' || this.grantedOnce.get(wc)?.has(key) ? 'granted' : 'default';
  }

  revealNotification(wc: WebContents): void {
    const tab = this.tabs.find(t => t.kind === 'web' && t.wc === wc);
    if (!tab || !this.alive || backgroundE2e) return;
    this.activate(tab.id);
    if (this.win.isMinimized()) this.win.restore();
    this.win.show();
    this.win.focus();
  }

  requestPermission(wc: WebContents, permission: string, details: Electron.PermissionRequest, callback: (allow: boolean) => void, profile: () => import('../../shared/profile.ts').Profile, startup: import('../../shared/profile.ts').Profile): void {
    const tab = this.tabs.find(t => t.wc === wc && t.kind === 'web' && t.id === this.active);
    const media = details as Electron.MediaAccessPermissionRequest;
    const types = permission === 'media' ? media.mediaTypes : undefined;
    const permissions: Permission[] = permission === 'media' ? (types && types.length && types.every(t => t === 'audio' || t === 'video') ? [...new Set(types.map(t => t === 'audio' ? 'media-microphone' as const : 'media-camera' as const))] : []) : ['geolocation', 'notifications', 'clipboard-read'].includes(permission) ? [permission as Permission] : [];
    let origin = '';
    try { const url = new URL(details.requestingUrl); if (trustworthyPermissionOrigin(url)) origin = url.origin; } catch {}
    const valid = () => {
      if (!tab || this.active !== tab.id || wc.isDestroyed() || !details.isMainFrame || !origin) return false;
      try { if (new URL(wc.getURL()).origin !== origin || (media.securityOrigin && new URL(media.securityOrigin).origin !== origin)) return false; } catch { return false; }
      const current = profile();
      if (permissions.includes('notifications') && (!current.notifications || !this.host.canBrowse())) return false;
      if (permissions.includes('geolocation') && (!startup.geolocation || !current.geolocation || JSON.stringify(startup.geolocation) !== JSON.stringify(current.geolocation))) return false;
      return true;
    };
    if (!permissions.length || permissions.some(p => this.suppressed.get(wc)?.has(`${origin}:${p}`))) return callback(false);
    if (!valid()) return callback(false);
    const decisions = permissions.map(p => { const saved = this.host.permissionDecision(origin, p); return saved === 'deny' ? saved : this.grantedOnce.get(wc)?.has(`${origin}:${p}`) ? 'allow' : saved; });
    if (decisions.includes('deny')) return callback(false);
    if (decisions.every(d => d === 'allow')) return callback(true);
    const item = { kind: 'permission' as const, error: false, id: randomUUID(), wc, key: `${origin}:${[...permissions].sort().join(',')}`, origin, permissions, valid };
    const first = !this.prompt;
    this.permissionQueue.enqueue(item, result => callback(result === true));
    if (first) { this.surfaces.close(false); this.showPermission(); }
  }

  respondPermission(id: string, decision: 'once' | 'allow' | 'deny'): void {
    const p = this.permission;
    if (!p || p.id !== id || (decision !== 'once' && decision !== 'allow' && decision !== 'deny')) return;
    if (!p.valid() || p.permissions.some(item => this.host.permissionDecision(p.origin, item) === 'deny')) { this.finishPermission(false); this.closePromptSurface(); return; }
    if (decision !== 'once') { try { this.host.savePermissions(p.origin, p.permissions, decision); } catch { p.error = true; this.broadcast(); return; } }
    const allow = decision !== 'deny';
    if (decision === 'once') { const set = this.grantedOnce.get(p.wc) ?? new Set<string>(); for (const item of p.permissions) set.add(`${p.origin}:${item}`); this.grantedOnce.set(p.wc, set); }
    this.finishPermission(allow);
    this.closePromptSurface(true);
  }

  private finishPermission(allow: boolean): void {
    const p = this.permission;
    if (!p) return;
    if (!allow) { const set = this.suppressed.get(p.wc) ?? new Set<string>(); for (const item of p.permissions) set.add(`${p.origin}:${item}`); this.suppressed.set(p.wc, set); }
    this.permissionQueue.finish(p, allow);
  }

  checkPermission(wc: WebContents, permission: string, requestingOrigin: string, details: Electron.PermissionCheckHandlerHandlerDetails, profile: () => import('../../shared/profile.ts').Profile, startup: import('../../shared/profile.ts').Profile): boolean {
    const tab = this.tabs.find(t => t.wc === wc && t.kind === 'web' && t.id === this.active);
    if (!tab || wc.isDestroyed() || !details.isMainFrame || !details.requestingUrl) return false;
    let origin: string;
    try {
      const url = new URL(details.requestingUrl);
      if (!trustworthyPermissionOrigin(url)) return false;
      origin = url.origin;
      if (new URL(wc.getURL()).origin !== origin || new URL(requestingOrigin).origin !== origin || (details.securityOrigin && new URL(details.securityOrigin).origin !== origin)) return false;
    } catch { return false; }
    const p: Permission | null = permission === 'media' ? details.mediaType === 'video' ? 'media-camera' : details.mediaType === 'audio' ? 'media-microphone' : null : ['geolocation', 'clipboard-read'].includes(permission) ? permission as Permission : null;
    if (!p) return false;
    const current = profile();
    if (p === 'geolocation' && (!startup.geolocation || !current.geolocation || JSON.stringify(startup.geolocation) !== JSON.stringify(current.geolocation))) return false;
    const decision = this.host.permissionDecision(origin, p);
    return decision !== 'deny' && !this.suppressed.get(wc)?.has(`${origin}:${p}`) && (this.grantedOnce.get(wc)?.has(`${origin}:${p}`) || decision === 'allow');
  }

  private dropTabPermissions(wc: WebContents): void {
    const visible = this.prompt?.wc === wc;
    this.permissionQueue.removeTab(wc);
    if (visible) this.closePromptSurface();
    this.suppressed.delete(wc);
    this.grantedOnce.delete(wc);
  }

  cancelAllPermissions(): void { this.permissionQueue.clear(); this.closePromptSurface(); this.suppressed.clear(); this.grantedOnce.clear(); }

  private closePromptSurface(restore = false): void {
    const name = this.surfaces.state?.name;
    if (name === 'permission' || name === 'httpAuth') this.surfaces.close(restore && this.win.isFocused());
  }

  private showPermission(): void {
    const open = this.surfaces.state?.name;
    if (!this.alive || (open && open !== 'permission' && open !== 'httpAuth')) return;
    const p = this.permission;
    if (!p) { if (this.auth) this.surfaces.open('httpAuth'); return; }
    const decisions = p.permissions.map(item => this.host.permissionDecision(p.origin, item));
    if (!p.valid() || decisions.includes('deny') || p.permissions.some(item => this.suppressed.get(p.wc)?.has(`${p.origin}:${item}`))) { this.finishPermission(false); return this.showPermission(); }
    if (decisions.every(decision => decision === 'allow')) { this.finishPermission(true); return this.showPermission(); }
    this.surfaces.open('permission');
  }

  hasTab(wc: WebContents): boolean {
    return this.tabs.some((t) => t.wc === wc);
  }

  get alive(): boolean {
    return !this.closing && !this.win.isDestroyed();
  }

  send<E extends keyof CaveEvents>(view: WebContentsView, event: E, ...data: CaveEvents[E] extends void ? [] : [CaveEvents[E]]): void {
    if (!view.webContents.isDestroyed()) view.webContents.send(channel(event), ...data);
  }

  broadcast(): void {
    if (!this.alive) return;
    if (this.surfaces.state?.name === 'bookmarkEdit' && (!this.canBookmark || this.bookmarkTarget?.tab !== this.active || this.bookmarkTarget?.url !== this.current?.getURL())) { this.bookmarkTarget = null; this.surfaces.close(false); return; }
    const s = this.state;
    const title = s.profiles.length > 1 || s.currentProfile.id !== DEFAULT_PROFILE_ID ? `Anyu · ${s.currentProfile.name}` : 'Anyu';
    if (this.win.getTitle() !== title) this.win.setTitle(title);
    this.host.sessionChanged();
    this.host.activeStateChanged();
    for (const v of this.ui) this.send(v, 'state', s);
    this.gateChanged(s.gate);
  }

  /** The gate shutting on its own is worth a look even when the chrome is hidden. */
  private gateChanged(gate: ShellState['gate']): void {
    const before = this.lastGate;
    this.lastGate = gate.state;
    if (before && before !== 'closed' && gate.state === 'closed' && !gate.paused && this.chromeMode === 'collapsed' && !this.setup) this.peek.hint(2500);
  }

  broadcastHomeShortcuts(): void {
    if (!this.alive || !this.homes.size) return;
    const state = this.state;
    for (const home of this.homes.values()) this.send(home, 'state', state);
  }

  sessionSnapshot(): SavedWindow | null {
    const eligible = this.tabs.filter(t => t.kind === 'web' && !t.wc.isDestroyed() && restorableUrl(t.state.url));
    if (!eligible.length) return null;
    const active = eligible.findIndex(t => t.id === this.active);
    return { tabs: eligible.map(t => ({ url: t.state.url, title: t.state.title.slice(0, 4096), pinned: t.pinned })), active: Math.max(0, active) };
  }

  suggestionTabs(requester: ShellWindow): LocalTab[] {
    return this.tabs.filter(t => t.kind === 'web' && !(this === requester && t.id === this.active)).map(t => ({ windowId: this.win.id, tabId: t.id, title: t.state.title, url: t.state.url, generation: this.generations.get(t.id) ?? 0 }));
  }

  activateSuggestion(target: LocalTab): boolean {
    const tab = this.tabs.find(t => t.id === target.tabId && t.kind === 'web' && t.state.url === target.url && (this.generations.get(t.id) ?? 0) === target.generation);
    if (!tab || !this.alive) return false;
    this.activate(tab.id); if (!backgroundE2e) { if (this.win.isMinimized()) this.win.restore(); this.win.show(); this.win.focus(); } return true;
  }

  beginAddress(): { session: string; initial: string } {
    this.clearPendingAddressCancel();
    // A right click that also gives the address the keyboard reports the focus after its menu has opened.
    if (this.menu?.kind !== 'address') this.surfaces.close(false);
    let initial = this.tabs.find(t => t.id === this.active)?.state.url ?? '';
    try { const url = new URL(initial); url.username = ''; url.password = ''; initial = url.href; } catch { /* empty or internal */ }
    this.addressTooLong = false;
    this.addressSession = { session: randomUUID(), tab: this.active, sequence: 0, items: [], unavailable: false, active: -1 };
    this.broadcast(); return { session: this.addressSession.session, initial };
  }

  suggestAddress(session: string, sequence: number, input: string): AddressQueryResult {
    const empty = { session, sequence, items: [], unavailable: true };
    const a = this.addressSession;
    if (!a || a.session !== session || a.tab !== this.active || !Number.isSafeInteger(sequence) || sequence <= a.sequence || typeof input !== 'string') return empty;
    a.sequence = sequence; a.active = -1;
    const found = input.length <= 2048 ? this.host.suggest(this, input) : { items: [], unavailable: true };
    a.items = found.items; a.unavailable = found.unavailable;
    if (a.items.length && this.surfaces.anchor('suggestions')) this.surfaces.open('suggestions');
    else if (this.surfaces.state?.name === 'suggestions') { this.keepingAddress = true; this.surfaces.close(false); this.keepingAddress = false; }
    const result = { session, sequence, items: a.items.map(({ id, kind, title, url }) => ({ id, kind, title, url, favicon: kind === 'search' ? null : this.host.favicon(url) })), unavailable: a.unavailable };
    if (a.items.length) this.send(this.overlay, 'addressResults', { ...result, active: -1 });
    return result;
  }

  setSuggestionBounds(session: string, sequence: number, bounds: Rect, generation: number): boolean {
    if (this.addressSession?.session === session && this.addressSession.sequence === sequence) return this.surfaces.setBounds(bounds, 'suggestions', generation);
    else if (sequence === -1 && ['siteInfo', 'status', 'downloads', 'menu', 'bookmarkEdit', 'contextMenu'].includes(session)) return this.surfaces.setBounds(bounds, session as SurfaceName, generation);
    return false;
  }

  selectAddress(session: string, sequence: number, active: number): void {
    const a = this.addressSession;
    if (!a || a.session !== session || a.sequence !== sequence || !Number.isInteger(active) || active < -1 || active >= a.items.length) return;
    a.active = active;
    const result = { session, sequence, items: a.items.map(({ id, kind, title, url }) => ({ id, kind, title, url, favicon: kind === 'search' ? null : this.host.favicon(url) })), unavailable: a.unavailable, active };
    this.send(this.overlay, 'addressResults', result);
    this.send(this.chrome, 'addressResults', result);
  }

  chooseAddress(session: string, sequence: number, id: string): boolean {
    const a = this.addressSession;
    if (!a || a.session !== session || a.sequence !== sequence || a.tab !== this.active || typeof id !== 'string') return false;
    const item = a.items.find(i => i.id === id);
    if (!item) return false;
    this.clearPendingAddressCancel();
    this.addressSession = null; this.surfaces.close(false); this.peek.leave();
    // A suggested tab that has closed or moved on since is opened as an address instead.
    if (typeof item.target !== 'string' && this.host.activateSuggestion(item.target)) return true;
    this.navigate(typeof item.target === 'string' ? item.target : item.url, true); return true;
  }

  submitAddress(session: string, input: string): boolean {
    const a = this.addressSession;
    if (!a || a.session !== session || a.tab !== this.active || typeof input !== 'string') return false;
    this.addressSession = null; this.surfaces.close(false); this.peek.leave(); this.navigate(input, true); return true;
  }

  private clearPendingAddressCancel(): void {
    if (this.pendingAddressCancel) clearTimeout(this.pendingAddressCancel);
    this.pendingAddressCancel = null; this.cancelAfterSuggestionPress = null; this.suggestionPress = false;
  }

  cancelAddress(session: string, focus: 'page' | 'chrome' | 'none'): void {
    if (!this.addressSession || this.addressSession.session !== session || !['page', 'chrome', 'none'].includes(focus)) return;
    if (focus === 'none' && this.surfaces.state?.name === 'suggestions') {
      const cancel = () => { this.clearPendingAddressCancel(); if (this.addressSession?.session === session) { this.addressSession = null; this.surfaces.close(false); this.broadcast(); this.peek.leave(); } };
      this.cancelAfterSuggestionPress = cancel;
      if (!this.suggestionPress) this.pendingAddressCancel = setTimeout(cancel, 100);
      return;
    }
    this.clearPendingAddressCancel();
    this.addressSession = null; this.surfaces.close(false); this.broadcast(); this.peek.leave();
    if (focus === 'page') this.focusPage(); else if (focus === 'chrome') this.chrome.webContents.focus();
  }

  // ---- tabs ----

  newTab(url?: string, adopt?: WebContents, foreground = true, saved?: SavedTab): WebContents {
    this.host.sessionResume();
    const tab = Tab.web(this.host.prepareTab, adopt);
    tab.host = this;
    if (saved) { tab.saved = { url: saved.url, title: saved.title, started: false }; tab.pinned = saved.pinned; }
    tab.wc.on('render-process-gone', () => {
      this.leaveHtmlFullscreen(tab);
      this.dropTabPermissions(tab.wc);
    });
    if (!adopt) {
      const home = new WebContentsView({ webPreferences: { preload: this.host.preload, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, focusOnNavigation: false } });
      home.webContents.on('will-navigate', (e) => e.preventDefault());
      home.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      home.webContents.on('focus', () => this.focused());
      home.webContents.on('before-input-event', this.escapeOnKeyDown);
      home.webContents.on('context-menu', (_e, p) => { if (this.visibleHome === tab.id) this.showPageMenu(tab, p, home); });
      home.webContents.on('before-mouse-event', (_event, mouse) => {
        if (mouse.type === 'mouseMove' || mouse.type === 'mouseEnter') this.pagePointer();
        if (mouse.type === 'mouseDown') { const bounds = home.getBounds(); this.send(this.chrome, 'cancelAddressEdit'); this.surfaces.outsidePress(bounds.x + mouse.x, bounds.y + mouse.y); this.focused(); }
      });
      void home.webContents.loadFile(join(this.host.rendererDir, 'home.html'));
      this.homes.set(tab.id, home);
    }
    this.tabs.push(tab);
    if (adopt) this.committed(tab, tab.wc.getURL());
    if (!saved && (foreground || this.active === null)) {
      this.activate(tab.id);
      this.showTabsBriefly();
    }
    if (url) this.host.load(tab.wc, url);
    else if (!saved && !adopt && foreground && !this.setup) this.focusNewTab();
    this.broadcast();
    return tab.wc;
  }

  restoreWindow(saved: SavedWindow): void {
    const tabs = saved.tabs.map(item => this.newTab(undefined, undefined, false, item));
    this.activate(tabs[saved.active].id);
  }

  setTabMuted(id: number, muted: boolean): void {
    if (!Number.isSafeInteger(id) || typeof muted !== 'boolean') return;
    const tab = this.tabs.find(t => t.id === id && t.kind === 'web');
    if (!tab || tab.wc.isDestroyed()) return;
    tab.wc.setAudioMuted(muted);
    this.broadcast();
  }

  muteActive(): void {
    const tab = this.tabs.find(t => t.id === this.active && t.kind === 'web');
    if (tab) this.setTabMuted(tab.id, !tab.wc.isAudioMuted());
  }

  duplicateTab(id: number): void {
    if (!Number.isSafeInteger(id)) return;
    const source = this.tabs.find(t => t.id === id && t.kind === 'web');
    if (!source || source.wc.isDestroyed()) return;
    const url = source.state.url;
    const wc = this.newTab(url || undefined);
    const tab = this.tabs.find(t => t.wc === wc)!;
    if (source.pinned) this.pinTab(tab.id, true);
    this.moveTab(tab.id, this.tabs.indexOf(source) + 1);
  }

  duplicateActive(): void { if (this.active !== null) this.duplicateTab(this.active); }

  moveTab(id: number, index: number): void {
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(index) || index < 0) return;
    const tab = this.tabs.find(t => t.id === id);
    if (!tab) return;
    this.tabs = moveOrder(this.tabs, tab, index);
    this.broadcast();
  }

  pinTab(id: number, pinned: boolean): void {
    if (!Number.isSafeInteger(id) || typeof pinned !== 'boolean') return;
    const tab = this.tabs.find(t => t.id === id && t.kind === 'web');
    if (!tab || tab.pinned === pinned) return;
    tab.pinned = pinned;
    this.tabs = pinOrder(this.tabs, tab);
    this.broadcast();
  }

  pinActive(): void {
    const tab = this.tabs.find(t => t.id === this.active);
    if (tab) this.pinTab(tab.id, !tab.pinned);
  }

  closeTab(id: number): void {
    // The settings page outlives its tab; a web tab goes when its webContents does.
    if (id === this.settingsTab.id) return this.closed(this.settingsTab);
    if (id === this.bookmarksTab.id) return this.closed(this.bookmarksTab);
    if (id === this.historyTab.id) return this.closed(this.historyTab);
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab || tab.wc.isDestroyed()) return;
    const state = tab.state;
    if (!this.resetting && tab.kind === 'web' && /^https?:/i.test(state.url) && URL.canParse(state.url)) {
      this.closedTabs.push({ url: state.url, title: state.title, pinned: tab.pinned, position: this.tabs.indexOf(tab) });
      this.host.closedTabsChanged();
    }
    tab.close();
  }

  /** What closeOtherTabs and closeTabsAfter would close: pinned tabs stay. */
  private closableTabs(id: number, after: boolean): Tab[] {
    const index = this.tabs.findIndex(t => t.id === id);
    return index < 0 ? [] : this.tabs.filter((t, i) => !t.pinned && (after ? i > index : i !== index));
  }

  closeOtherTabs(id: number): void { this.closeTabs(id, this.closableTabs(id, false)); }

  closeTabsAfter(id: number): void { this.closeTabs(id, this.closableTabs(id, true)); }

  private closeTabs(keep: number, tabs: Tab[]): void {
    if (tabs.some(t => t.id === this.active)) this.activate(keep);
    // Last first: reopening then brings them back from the left, each to its own place.
    for (const tab of tabs.reverse()) this.closeTab(tab.id);
  }

  reopenClosedTab(): void {
    const saved = this.closedTabs.pop();
    if (!saved) return;
    const wc = this.newTab(saved.url);
    const tab = this.tabs.find(t => t.wc === wc)!;
    if (saved.pinned) this.pinTab(tab.id, true);
    this.moveTab(tab.id, saved.position);
    this.host.closedTabsChanged();
  }

  activate(id: number): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    if (this.active !== id) {
      this.exitHtmlFullscreen();
      this.resetFind();
      this.zoomError = false;
      this.addressTooLong = false;
      const previous = this.tabs.find((t) => t.id === this.active);
      if (previous?.state.error || previous?.state.crashed) { this.host.forget(previous.wc); previous.retryPending = false; previous.invalidateRecovery(); }
    }
    this.addressSession = null; this.surfaces.close();
    // The page in front already is this one: taking it out and putting it back could blink.
    if (this.active === id && this.root.children.includes(tab.view)) { this.focusPage(); this.showPermission(); this.broadcast(); return; }
    for (const t of this.tabs) { if (t !== tab) this.root.removeChildView(t.view); const home = this.homes.get(t.id); if (home) this.root.removeChildView(home); }
    this.visibleHome = null;
    this.root.removeChildView(this.recovery);
    this.recoveryVisible = false;
    this.root.addChildView(tab.view);
    this.root.addChildView(this.overlay);
    this.active = id;
    if (this.win.isFocused()) this.host.readNotifications(this.current);
    if (tab.saved && !tab.saved.started) { tab.saved.started = true; this.host.load(tab.wc, tab.saved.url); }
    this.updateHome(tab);
    this.updateRecovery();
    if (tab.kind === 'web') this.lastWeb = id;
    this.layout();
    // The visible tab needs focus, including for modal dialog close events.
    this.focusPage();
    this.showPermission();
    this.broadcast();
  }

  cycle(step: number): void {
    const i = this.tabs.findIndex((t) => t.id === this.active);
    if (i < 0) return;
    this.activate(this.tabs[(i + step + this.tabs.length) % this.tabs.length].id);
    this.showTabsBriefly();
  }

  closeActive(): void {
    if (this.active !== null) this.closeTab(this.active);
  }

  get currentCertificate() { return this.tabs.find(t => t.id === this.active && t.kind === 'web')?.certificateDetails ?? null; }

  /** The active web page; null while the settings tab is in front. */
  get current(): WebContents | null {
    const tab = this.tabs.find((t) => t.id === this.active);
    return tab?.kind === 'web' ? tab.wc : null;
  }

  toggleBookmark(): void { this.host.toggleBookmark(this); if (!this.surfaces.state && !this.awaitingAnchor && this.chromeMode === 'collapsed') this.peek.hint(800); }
  editBookmark(): void { if (!this.canBookmark) return; this.bookmarkTarget = { tab: this.active, url: this.current?.getURL() ?? '' }; this.openAnchored('bookmarkEdit', true); }

  private get zoomValue(): number {
    const wc = this.current;
    const origin = wc && !this.recoveryState && zoomOrigin(wc.getURL());
    return origin ? this.host.getZoom(origin) : 100;
  }

  zoom(direction: 1 | -1 | 0): void {
    const wc = this.current;
    const origin = wc && !this.recoveryState && zoomOrigin(wc.getURL());
    if (!origin) return;
    const value = direction === 0 ? 100 : zoomStep(this.host.getZoom(origin), direction);
    try { this.host.setZoom(origin, value); this.zoomError = false; }
    catch { this.zoomError = true; }
    this.broadcast();
  }

  applyOriginZoom(origin: string, value: number): void {
    for (const tab of this.tabs) if (tab.kind === 'web' && !tab.wc.isDestroyed() && zoomOrigin(tab.wc.getURL()) === origin) tab.wc.setZoomFactor(value / 100);
    this.broadcast();
  }

  committed(tab: Tab, url: string): void {
    const origin = zoomOrigin(url);
    tab.wc.setZoomFactor((origin ? this.host.getZoom(origin) : 100) / 100);
    this.broadcast();
  }

  /** Brings up the one tab of a built-in page, opening it next to the active tab if it is not open yet. */
  private showPageTab(tab: Tab): void {
    if (!this.tabs.includes(tab)) {
      this.tabs = moveOrder([...this.tabs, tab], tab, this.tabs.findIndex((t) => t.id === this.active) + 1);
    }
    this.activate(tab.id);
  }

  openSettings(section?: SettingsSection): void {
    if (section) this.settingsSection = section;
    this.showPageTab(this.settingsTab);
    if (section) this.send(this.settings, 'section', section);
  }

  openProfiles(): void {
    this.host.refreshProfiles();
    this.openAnchored('status', true);
  }

  openBookmarks(): void {
    this.showPageTab(this.bookmarksTab);
  }

  openHistory(): void {
    this.showPageTab(this.historyTab);
  }

  clearClosedTabs(): void { this.closedTabs.clear(); this.host.closedTabsChanged(); }

  clearFavicons(origin?: string): void { for (const tab of this.tabs) tab.clearFavicon(origin); this.broadcast(); }

  reloadWebTabs(): void { for (const tab of this.tabs) if (tab.kind === 'web' && /^https?:/i.test(tab.wc.getURL())) tab.wc.reload(); }

  /** Reloads the tabs showing this origin, e.g. after its site data was cleared. */
  reloadOrigin(origin: string): void {
    for (const t of this.tabs) if (t.kind === 'web' && originOf(t.wc.getURL()) === origin) t.wc.reload();
  }

  /** A clean slate after a full reset: every tab (and the state it holds in memory) replaced by one empty tab. */
  resetTabs(): void {
    const old = [...this.tabs];
    this.resetting = true;
    try {
      this.closedTabs.clear();
      this.newTab();
      for (const t of old) this.closeTab(t.id);
    } finally { this.resetting = false; this.host.closedTabsChanged(); }
  }

  navigate(input: string, typed = false): void {
    this.host.sessionResume();
    if (this.addressSession) { this.addressSession = null; this.surfaces.close(false); this.broadcast(); }
    this.addressTooLong = input.length > MAX_ADDRESS;
    if (this.addressTooLong || !input.trim()) { this.focusPage(); this.broadcast(); return; }
    const wc = this.current ?? this.newTab();
    const url = toUrl(input, this.host.shared().searchEngine);
    if (typed) this.tabs.find(t => t.wc === wc)!.typedTarget = url;
    this.host.load(wc, url);
    this.focusPage();
  }

  // ---- what the window's tabs tell it (TabHost) ----

  favicon(url: string): string | null { return this.host.favicon(url); }
  fetchFavicon(tab: Tab, url: string, icons: string[], active: () => boolean, cache: boolean): Promise<string | null> {
    return this.host.fetchFavicon(tab, url, icons, this.chrome.webContents, active, cache);
  }
  historyVisit(url: string, title: string, typed: boolean): void { this.host.historyVisit(url, title, typed); }
  historyTitle(url: string, title: string): void { this.host.historyTitle(url, title); }

  changed(tab: Tab): void {
    if (!this.alive) return;
    if (tab.id === this.active) { this.updateHome(tab); this.updateRecovery(); }
    this.broadcast();
  }

  private updateRecovery(): void {
    const visible = !!this.recoveryState;
    if (visible === this.recoveryVisible) return;
    this.recoveryVisible = visible;
    if (visible) {
      this.root.addChildView(this.recovery);
      this.root.addChildView(this.overlay);
      this.layout();
      if (this.focus === 'page' && !this.setup) this.recovery.webContents.focus();
    } else {
      const hadFocus = this.recovery.webContents.isFocused();
      this.root.removeChildView(this.recovery);
      if (hadFocus && !this.setup) this.current?.focus();
    }
  }

  private updateHome(tab: Tab): void {
    const home = this.homes.get(tab.id);
    if (!home) return;
    const blank = !tab.saved && !tab.state.error && !tab.state.crashed && (!tab.wc.getURL() || tab.wc.getURL() === 'about:blank');
    if ((this.visibleHome === tab.id) === blank) return;
    this.root.removeChildView(home);
    this.visibleHome = blank ? tab.id : null;
    if (blank) { this.root.addChildView(home); this.root.addChildView(this.overlay); }
    this.layout();
    if (blank && this.focus === 'page' && !this.setup) home.webContents.focus();
  }

  closed(tab: Tab): void {
    const i = this.tabs.indexOf(tab);
    if (i < 0 || !this.alive) return;
    this.dropTabPermissions(tab.wc);
    if (this.active === tab.id) this.resetFind();
    if (this.menu?.tab === tab) this.surfaces.close();
    this.tabs.splice(i, 1);
    this.host.forget(tab.wc);
    const home = this.homes.get(tab.id);
    if (home) { this.root.removeChildView(home); if (this.visibleHome === tab.id) this.visibleHome = null; this.homes.delete(tab.id); if (!home.webContents.isDestroyed()) home.webContents.close(); }
    this.root.removeChildView(tab.view);
    if (this.lastWeb === tab.id) this.lastWeb = null;
    if (this.active === tab.id) this.active = null;
    this.leaveHtmlFullscreen(tab);
    if (this.tabs.length === 0) {
      this.host.lastTabClosed();
      // This runs inside WebContents' native destroyed notification. Close its owner
      // only after that notification has unwound. A new tab may arrive in the meantime.
      setImmediate(() => { if (this.alive && this.tabs.length === 0) this.win.close(); });
      return;
    }
    else if (this.active === null) this.activate(this.tabs[Math.min(i, this.tabs.length - 1)].id);
    this.broadcast();
  }

  outsidePress(): void {
    if (!this.alive) return;
    this.send(this.chrome, 'cancelAddressEdit');
    this.surfaces.outsidePress();
    this.peek.leave();
  }

  private escapeOnKeyDown = (_event: Electron.Event, input: Electron.Input): void => {
    if (input.type === 'keyDown' && input.key === 'Escape') this.escapeSurface();
  };

  escapeSurface(): void {
    if (!this.alive) return;
    if (this.surfaces.state) this.surfaces.escape();
    else if (this.peek.shown && this.findOpen && this.focus === 'page') this.closeFind();
    else if (this.peek.shown && !this.findOpen) this.peek.hide();
  }

  focused(): void {
    if (!this.alive) return;
    if (this.addressSession) this.send(this.chrome, 'cancelAddressEdit');
    this.setFocus('page');
  }

  find(text: string, forward: boolean): void {
    if (typeof text !== 'string' || typeof forward !== 'boolean' || text.length > 4096) return;
    if (!text) { this.stopFind(); return; }
    const tab = this.tabs.find(t => t.id === this.active && t.kind === 'web');
    if (!tab || tab.wc.isDestroyed() || this.visibleHome !== null || this.recoveryVisible) return;
    const next = this.findRequest?.tab === tab && this.findRequest.text === text;
    if (this.findRequest && !next) this.stopFind();
    const requestId = tab.wc.findInPage(text, { forward, findNext: next });
    this.findRequest = { tab, text, requestId };
  }

  stopFind(keepSelection = false): void {
    const request = this.findRequest;
    this.findRequest = null;
    if (request && !request.tab.wc.isDestroyed()) request.tab.wc.stopFindInPage(keepSelection ? 'keepSelection' : 'clearSelection');
  }

  closeFind(): void {
    this.resetFind(true);
    this.peek.leave();
    this.focusPage();
  }

  private resetFind(keepSelection = false): void {
    this.findOpen = false;
    this.stopFind(keepSelection);
    this.send(this.chrome, 'resetFind', { keepText: keepSelection });
  }

  findNavigation(tab: Tab): void {
    if (tab.id !== this.active) return;
    this.exitHtmlFullscreen();
    this.resetFind();
  }

  found(tab: Tab, result: Electron.Result): void {
    if ((result.matches > 0 || result.finalUpdate) && tab.id === this.active && this.findRequest?.tab === tab && this.findRequest.requestId === result.requestId)
      this.send(this.chrome, 'found', { tabId: tab.id, query: this.findRequest.text, active: result.activeMatchOrdinal, total: result.matches });
  }

  opened(wc: WebContents, foreground: boolean): WebContents {
    if (!this.alive) {
      if (!wc.isDestroyed()) wc.close();
      return wc;
    }
    return this.newTab(undefined, wc, foreground);
  }

  navigated(tab: Tab, sameDocument: boolean): void {
    if (!this.alive) return;
    if (!sameDocument) this.dropAuth(tab);
    this.generations.set(tab.id, (this.generations.get(tab.id) ?? 0) + 1);
    if (this.menu?.tab === tab) this.surfaces.close(false);
  }

  loadStopped(tab: Tab): void {
    if (this.alive && !tab.wc.isLoadingMainFrame()) this.dropAuth(tab);
  }

  /** An HTTP auth challenge belongs to the navigation that raised it, not to the document. */
  private dropAuth(tab: Tab): void {
    const auth = this.permissionQueue.find(p => p.kind === 'auth' && p.wc === tab.wc);
    if (!auth) return;
    const visible = this.auth === auth;
    this.permissionQueue.finish(auth, false);
    if (visible) this.closePromptSurface();
  }

  replaced(tab: Tab): void {
    if (this.alive) this.dropTabPermissions(tab.wc);
  }

  private showMenu(kind: 'toolbar' | 'tab' | 'tabStrip' | 'page' | 'address' | 'shortcut', items: MenuEntry[] | (() => MenuEntry[]), anchor?: Rect, tab?: Tab, params?: Electron.ContextMenuParams): void {
    this.surfaces.close();
    this.menu = { token: randomUUID(), get items() { return typeof items === 'function' ? items() : items; }, kind, tab, params };
    this.surfaces.open(kind === 'toolbar' ? 'menu' : 'contextMenu', anchor);
  }

  /** What the menus may offer now; the menu bar is rebuilt when it changes. */
  get menuState(): WindowMenuState {
    const wc = this.current, live = wc && !wc.isDestroyed() ? wc : null;
    return {
      web: !!live, page: !!live && this.visibleHome === null && !this.recoveryState, zoomable: !!live && !this.recoveryState && !!zoomOrigin(live.getURL()),
      back: !!live?.navigationHistory.canGoBack(), forward: !!live?.navigationHistory.canGoForward(),
      canReopen: this.canReopenTab, canBookmark: this.canBookmark,
      fullscreen: this.fullscreen, chromeHidden: this.chromeHidden, canToggleChrome: this.htmlFullscreenTabId === null, layout: this.host.tabLayout(),
    };
  }

  toggleMenu(): void {
    if (this.surfaces.state?.name === 'menu') { this.surfaces.close(); return; }
    this.host.updateMenuOpened(this);
    this.showMenu('toolbar', () => toolbarMenu(this.menuState, this.zoomValue, this.host.updateMenuTag()));
  }

  openTabMenu(id: number, anchor: Rect): void {
    if (!Number.isInteger(id) || !fits(anchor, this.win.getContentBounds())) return;
    const tab = this.tabs.find(t => t.id === id);
    if (tab) this.showMenu('tab', tabMenu({ web: tab.kind === 'web', pinned: tab.pinned, muted: tab.state.muted, others: this.closableTabs(id, false).length > 0, after: this.closableTabs(id, true).length > 0 }, this.host.tabLayout()), anchor, tab);
  }

  openTabStripMenu(anchor: Rect): void {
    if (!fits(anchor, this.win.getContentBounds())) return;
    this.showMenu('tabStrip', () => tabStripMenu(this.menuState), anchor);
  }

  isActiveHome(wc: WebContents): boolean { return this.visibleHome !== null && this.homes.get(this.visibleHome)?.webContents === wc; }

  openShortcutMenu(id: number, anchor: Rect): void {
    const home = this.visibleHome === null ? undefined : this.homes.get(this.visibleHome);
    if (!home || !Number.isInteger(id) || !this.host.shared().shortcuts.some(item => item.id === id)) return;
    const page = home.getBounds();
    if (!fits(anchor, page)) return;
    // The button closes its own menu again; a right click opens one at the pointer.
    if (anchor.width > 0 && this.menu?.kind === 'shortcut' && this.menu.shortcutId === id && this.surfaces.state?.name === 'contextMenu') { this.surfaces.close(); return; }
    this.showMenu('shortcut', shortcutMenu(), { x: page.x + anchor.x, y: page.y + anchor.y, width: anchor.width, height: anchor.height });
    if (this.menu) this.menu.shortcutId = id;
  }

  openAddressMenu(anchor: Rect, field: { selection: boolean; text: boolean }): void {
    if (!fits(anchor, this.win.getContentBounds())) return;
    void Promise.resolve().then(() => clipboard.has('text/plain')).catch(() => true).then((paste) => { if (this.alive) this.showMenu('address', addressMenu(field?.selection === true, field?.text === true, paste), anchor); });
  }

  contextMenu(tab: Tab, p: Electron.ContextMenuParams): void {
    if (tab.id !== this.active || tab.wc.isDestroyed() || (tab.kind === 'web' && this.visibleHome !== null)) return;
    this.showPageMenu(tab, p, tab.view);
  }

  private showPageMenu(tab: Tab, p: Electron.ContextMenuParams, view: WebContentsView): void {
    try {
      const bounds = view.getBounds(), all = this.win.getContentBounds(), wc = view.webContents;
      const x = Math.max(0, Math.min(all.width, bounds.x + p.x)), y = Math.max(0, Math.min(all.height, bounds.y + p.y));
      const items = pageMenu(p, wc.navigationHistory.canGoBack(), wc.navigationHistory.canGoForward(), this.host.canBrowse(), this.host.shared().searchEngine);
      this.showMenu('page', items, { x, y, width: 0, height: 0 }, tab, p);
      if (this.menu) this.menu.pageContents = wc;
    } catch { this.surfaces.close(); }
  }

  contextAction(token: string, id: string): void {
    const menu = this.menu;
    if (!this.alive || typeof token !== 'string' || typeof id !== 'string' || !menu || menu.token !== token || !offers(menu.items, id)) return;
    // Not through host.run, which closes the menu: the percentage changes under the pointer.
    if (menu.kind === 'toolbar' && id.startsWith('zoom.')) { this.zoom(id === 'zoom.in' ? 1 : id === 'zoom.out' ? -1 : 0); return; }
    this.surfaces.close();
    const tab = menu.tab, p = menu.params;
    if (menu.kind === 'shortcut') {
      const home = this.visibleHome === null ? undefined : this.homes.get(this.visibleHome);
      if (id === 'open') { const url = this.host.shared().shortcuts.find(s => s.id === menu.shortcutId)?.url; if (url) this.newTab(url); }
      else if (home && menu.shortcutId !== undefined && (id === 'edit' || id === 'remove')) this.send(home, 'shortcutAction', { id: menu.shortcutId, action: id });
      return;
    }
    if (menu.kind === 'address') {
      if (id === 'address.pasteAndGo') {
        const active = this.active;
        void Promise.resolve().then(() => clipboard.readText()).catch(() => '').then(value => {
          if (!this.alive || this.active !== active) return;
          const text = value.trim(); if (text) this.navigate(text, true); else this.focusPage();
        });
      } else {
        const wc = this.chrome.webContents;
        if (!wc.isDestroyed()) { wc.focus(); if (id === 'cut') wc.cut(); else if (id === 'copy') wc.copy(); else if (id === 'paste') wc.paste(); else if (id === 'selectAll') wc.selectAll(); }
      }
      return;
    }
    if (menu.kind === 'tabStrip') {
      if (id === 'tab.new' || id === 'tab.reopen' || id === 'window.hideChrome') this.host.run(id, this);
      else if (id === 'tabs.side') this.host.setTabLayout('side');
      else if (id === 'tabs.top') this.host.setTabLayout('top');
      return;
    }
    if (menu.kind === 'toolbar') {
      this.host.run(id as CommandId, this);
      return;
    }
    if (!tab || !this.tabs.includes(tab) || tab.wc.isDestroyed()) return;
    if (menu.kind === 'tab') { if (id === 'tab.closeOthers') this.closeOtherTabs(tab.id); else if (id === 'tab.closeAfter') this.closeTabsAfter(tab.id); else if (id === 'tab.mute') this.setTabMuted(tab.id, !tab.wc.isAudioMuted()); else if (id === 'tab.duplicate') this.duplicateTab(tab.id); else if (id === 'tab.pin') this.pinTab(tab.id, !tab.pinned); else if (id === 'tab.close') this.closeTab(tab.id); else if (id === 'page.reload' && tab.kind === 'web') tab.wc.reload(); return; }
    if (!p || tab.id !== this.active || !menu.pageContents || menu.pageContents.isDestroyed()) return;
    const wc = menu.pageContents;
    try {
      switch (id) {
        case 'openLink': if (validWeb(p.linkURL)) this.newTab(p.linkURL, undefined, false); break;
        case 'openLinkWindow': if (validWeb(p.linkURL)) this.host.newWindow(p.linkURL); break;
        case 'copyLink': clipboard.writeText(p.linkURL); break;
        case 'copyLinkText': clipboard.writeText(p.linkText); break;
        case 'saveLink': if (this.host.canBrowse() && validWeb(p.linkURL) && /^https?:/i.test(p.linkURL)) wc.downloadURL(p.linkURL); break;
        case 'openSelectedUrl': {
          const url = selectedUrl(p.selectionText);
          if (!p.linkURL && validWeb(url)) this.newTab(url, undefined, true);
          break;
        }
        case 'searchSelection': {
          const query = p.selectionText.trim();
          if (query) this.newTab(searchUrl(query, this.host.shared().searchEngine), undefined, true);
          break;
        }
        case 'openImage': if (validWeb(p.srcURL)) this.newTab(p.srcURL, undefined, false); break;
        case 'copyImage': wc.copyImageAt(p.x, p.y); break;
        case 'saveImage': if (this.host.canBrowse() && validWeb(p.srcURL) && /^https?:/i.test(p.srcURL)) wc.downloadURL(p.srcURL); break;
        case 'undo': if (p.editFlags.canUndo) wc.undo(); break;
        case 'redo': if (p.editFlags.canRedo) wc.redo(); break;
        case 'cut': if (p.editFlags.canCut) wc.cut(); break;
        case 'copy': if (p.editFlags.canCopy) wc.copy(); break;
        case 'paste': if (p.editFlags.canPaste) wc.paste(); break;
        case 'pastePlain': if (p.editFlags.canPaste) wc.pasteAndMatchStyle(); break;
        case 'selectAll': if (p.editFlags.canSelectAll) wc.selectAll(); break;
        case 'page.back': if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); break;
        case 'page.forward': if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); break;
        case 'page.reload': wc.reload(); break;
        case 'inspect': wc.inspectElement(p.x, p.y); break;
      }
    } catch { /* The target can disappear during an action. */ }
  }

  // ---- keyboard focus ----

  private setFocus(focus: ShellState['focus']): void {
    if (this.focus === focus) return;
    this.focus = focus;
    this.broadcast();
  }

  /** Hands the keyboard to the page in front (the active tab or the settings page). */
  focusPage(): void {
    if (this.setup) { this.welcome.webContents.focus(); return; }
    const tab = this.tabs.find((t) => t.id === this.active);
    if (tab && !tab.wc.isDestroyed()) { if (this.recoveryState) { this.recovery.webContents.focus(); return; } const home = this.homes.get(tab.id); if (home && (!tab.wc.getURL() || tab.wc.getURL() === 'about:blank')) home.webContents.focus(); else tab.wc.focus(); }
  }

  /** Where a new tab is typed into: the address, or while the chrome is hidden the page's own field, so that nothing has to unfold. */
  focusNewTab(): void {
    if (this.chromeHidden && this.visibleHome !== null) this.focusPage();
    else this.focusAddress();
  }

  focusAddress(): void {
    this.exitHtmlFullscreen();
    this.showChrome();
    this.chrome.webContents.focus();
    this.send(this.chrome, 'focusAddress');
  }

  openFind(): void {
    const tab = this.tabs.find(t => t.id === this.active && t.kind === 'web');
    if (!tab || this.visibleHome !== null || this.recoveryVisible) return;
    this.exitHtmlFullscreen();
    this.showChrome();
    this.findOpen = true;
    this.chrome.webContents.focus();
    this.send(this.chrome, 'openFind');
  }

  get isFullscreen(): boolean { return this.fullscreen; }

  get isChromeHidden(): boolean { return this.chromeHidden; }

  private get chromeMode(): ChromeMode {
    if (this.htmlFullscreenTabId !== null) return 'hidden';
    return this.chromeHidden ? 'collapsed' : 'shown';
  }

  private get wantsFullscreen(): boolean {
    // macOS delivers the native transition events asynchronously.
    return this.fullscreenTarget ?? this.win.isFullScreen();
  }

  private setWindowFullscreen(fullscreen: boolean): void {
    if (fullscreen === this.wantsFullscreen) return;
    this.fullscreenTarget = fullscreen;
    this.win.setFullScreen(fullscreen);
  }

  private fullscreenChanged(fullscreen: boolean): void {
    if (!this.alive) return;
    this.fullscreen = fullscreen;
    if (this.fullscreenTarget === fullscreen) this.fullscreenTarget = null;
    if (!fullscreen) {
      this.peek.reset();
      const tab = this.tabs.find(t => t.id === this.htmlFullscreenTabId);
      this.htmlFullscreenTabId = null;
      this.htmlFullscreenPrevWindow = false;
      tab?.exitHtmlFullscreen();
    }
    this.layout();
    this.broadcast();
  }

  toggleFullscreen(): void {
    this.setWindowFullscreen(!this.wantsFullscreen);
  }

  /** Hides the chrome, or puts it back in place. The chrome page sees the new state and moves the page there with slidePage(). */
  toggleChrome(): void {
    if (this.htmlFullscreenTabId !== null) return;
    this.chromeHidden = !this.chromeHidden;
    this.host.saveChromeCollapsed(this.chromeHidden);
    this.peek.reset();
    if (this.chromeHidden) this.hideChrome();
    this.awaitArrival();
    this.broadcast();
  }

  slidePage(room: number, open: number): void {
    if (!this.alive || this.setup || ![room, open].every((n) => typeof n === 'number' && Number.isFinite(n))) return;
    this.room = Math.max(0, Math.min(1, room));
    this.open = Math.max(0, Math.min(1, open));
    if (this.room === (this.chromeHidden ? 0 : 1) && this.open === this.openTarget) { this.arrived(); return; }
    this.awaitArrival();
    this.layout({ visibleOnly: true });
  }

  private get openTarget(): number { return this.chromeHidden && !this.peek.shown ? 0 : 1; }

  chromeAway(): void {
    if (!this.alive || this.peek.shown || !this.raised) return;
    this.raised = false;
    this.layout({ visibleOnly: true });
  }

  /** Every slide ends here, also one whose frames stopped coming because the window is covered or the screen locked. */
  private arrived(): void {
    if (this.arrive) clearTimeout(this.arrive);
    this.arrive = null;
    this.room = this.chromeHidden ? 0 : 1;
    this.open = this.openTarget;
    if (!this.peek.shown) this.raised = false;
    this.layout();
  }

  private awaitArrival(): void {
    if (this.arrive) clearTimeout(this.arrive);
    this.arrive = setTimeout(() => { if (this.alive) this.arrived(); }, 700);
  }

  /** Brings the chrome up if it is hidden, for something that needs it now. */
  private showChrome(): void { if (this.chromeMode === 'collapsed' && !this.setup) this.peek.enter(); }

  /** In fullscreen nothing of the chrome is in sight; elsewhere the tabs still are. */
  private showTabsBriefly(): void { if (this.fullscreen && this.chromeMode === 'collapsed' && !this.setup) this.peek.hint(800); }

  /** The pointer moved over the page. */
  pagePointer(): void { this.chromePressed = false; this.peek.leave(); }

  /** The free space below the icons that stay of a hidden sidebar. The icons themselves are there to be pressed: resting on one shows nothing. */
  peekChrome(on: boolean): void {
    if (this.chromeMode !== 'collapsed' || this.setup) return;
    if (on === true) this.peek.enter(PEEK_ENTER_MS * 2);
    else this.peek.cancelEnter();
  }

  /** Opens a card at its button; while the button is hidden, brings the chrome up first. */
  openAnchored(name: 'status' | 'bookmarkEdit', toggle = false): void {
    if (this.surfaces.anchor(name) || this.chromeMode === 'shown') { if (toggle) this.surfaces.toggle(name); else this.surfaces.open(name); return; }
    this.awaitingAnchor = name;
    this.showChrome();
  }

  setAnchors(anchors: Partial<Record<SurfaceName, Rect>>): void {
    this.surfaces.setAnchors(anchors);
    // Typed while the address was still on its way in.
    if (this.addressSession?.items.length && !this.surfaces.state && this.surfaces.anchor('suggestions')) this.surfaces.open('suggestions');
    const name = this.awaitingAnchor;
    if (!name || !this.surfaces.anchor(name)) return;
    this.awaitingAnchor = null;
    this.surfaces.open(name);
  }

  /** The pointer over the chrome while it is hidden or peeking. Beside the page card only the strip along the edge is left to it. */
  private chromePointer(mouse: Electron.MouseInputEvent): void {
    if (this.peek.shown) {
      if (mouse.type === 'mouseLeave') this.peek.leave();
      return;
    }
    // Fullscreen only: there the edge has nothing on it to press. Elsewhere the page says where resting counts (peekChrome).
    const over = this.fullscreen && mouse.type !== 'mouseLeave' && (this.host.tabLayout() === 'side' ? mouse.x : mouse.y) < METRICS.edge;
    if (over && mouse.type === 'mouseDown') this.peek.enter();
    else if (over && !this.chromePressed) this.peek.enter(PEEK_ENTER_MS);
    // Overshooting the screen's edge a little still counts as resting on it.
    else if (this.fullscreen && !this.pointerJustOutside()) this.peek.cancelEnter();
  }

  private pointerOverPeek(): boolean {
    const { x, y } = this.pointer();
    const { width, height } = this.win.getContentBounds();
    const r = peekBounds(this.host.tabLayout(), width, height, this.host.sidebarWidth());
    return x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
  }

  private pointerJustOutside(): boolean {
    const { x, y } = this.pointer();
    return this.host.tabLayout() === 'side' ? x >= -24 && x < METRICS.edge && y >= 0 && y < this.win.getContentBounds().height : false;
  }

  private pointer(): { x: number; y: number } {
    const at = screen.getCursorScreenPoint(), window = this.win.getContentBounds();
    return { x: at.x - window.x, y: at.y - window.y };
  }

  private peekChanged(): void {
    if (!this.alive) return;
    if (this.peek.shown) this.raised = true;
    else {
      this.awaitingAnchor = null;
      if (this.focus === 'chrome') this.focusPage();
      // Lowered by chromeAway(), or here if that never comes.
      this.awaitArrival();
    }
    this.layout({ visibleOnly: true });
    this.broadcast();
  }

  private hideChrome(): void {
    this.addressSession = null;
    this.surfaces.close(false, false);
    this.resetFind();
    this.send(this.chrome, 'cancelAddressEdit');
    this.focusPage();
  }

  enterHtmlFullscreen(tab: Tab): void {
    if (!this.alive) return;
    if (this.setup || tab.id !== this.active) { tab.exitHtmlFullscreen(); return; }
    if (this.htmlFullscreenTabId === tab.id) return;
    this.htmlFullscreenPrevWindow = this.wantsFullscreen;
    this.htmlFullscreenTabId = tab.id;
    this.peek.reset();
    this.hideChrome();
    this.layout();
    this.broadcast();
    this.setWindowFullscreen(true);
  }

  leaveHtmlFullscreen(tab: Tab): void {
    if (!this.alive || this.htmlFullscreenTabId !== tab.id) return;
    const restoreWindow = !this.htmlFullscreenPrevWindow;
    this.htmlFullscreenTabId = null;
    this.htmlFullscreenPrevWindow = false;
    this.layout();
    this.broadcast();
    if (restoreWindow) this.setWindowFullscreen(false);
  }

  private exitHtmlFullscreen(): void {
    const tab = this.tabs.find(t => t.id === this.htmlFullscreenTabId);
    if (!tab) return;
    tab.exitHtmlFullscreen();
    this.leaveHtmlFullscreen(tab);
  }

  private castShadow(card: Rect | null): void {
    if (this.shadow.isDestroyed()) return;
    if (this.setup) card = null;
    const was = this.shadowCard;
    this.shadowCard = card;
    if (!card) {
      if (!was) return;
      void this.shadow.webContents.executeJavaScript("document.body.classList.remove('in')").catch(() => undefined);
      // Keep the Windows window shown but empty after the CSS fade; reopening only
      // changes its bounds and pixels, so the OS cannot animate a new window.
      this.shadowHide = setTimeout(() => {
        this.shadowHide = null;
        if (!this.shadow.isDestroyed()) {
          if (process.platform === 'win32') this.shadow.setBounds({ width: 1, height: 1 });
          else this.shadow.hide();
        }
      }, 160);
      return;
    }
    if (this.shadowHide) { clearTimeout(this.shadowHide); this.shadowHide = null; }
    // shadow.css keeps this 64px margin; the box inside it coincides with the card.
    const content = this.win.getContentBounds();
    this.shadow.setBounds({ x: content.x + card.x - 64, y: content.y + card.y - 64, width: card.width + 128, height: card.height + 128 });
    if (was) return;
    if (process.platform !== 'win32') this.shadow.showInactive();
    void this.shadow.webContents.executeJavaScript("document.body.classList.add('in')").catch(() => undefined);
  }

  /** Shows setup or the browser. The two never share the window: the other one is detached. */
  setSetup(enabled: boolean): void {
    if (enabled === this.setup || !this.alive) return;
    if (enabled) this.exitHtmlFullscreen();
    this.setup = enabled;
    this.surfaces.close(false);
    this.addressSession = null;
    const [show, hide] = enabled ? [this.welcome, this.root] : [this.root, this.welcome];
    this.win.contentView.removeChildView(hide);
    this.win.contentView.addChildView(show);
    this.layout();
    this.focusPage();
    this.broadcast();
  }

  /** What the native side was last told: telling it again, even the same, costs a pass over the window and can blink. */
  private told = new Map<string, string>();
  private tell(what: string, value: unknown, act: () => void): void {
    const key = JSON.stringify(value);
    if (this.told.get(what) === key) return;
    this.told.set(what, key);
    act();
  }

  /** Puts every view in its place. `visibleOnly`: tabs out of sight are left for the next full pass. */
  layout({ visibleOnly = false } = {}): void {
    if (!this.alive) return;
    if (this.surfaces.state?.name === 'contextMenu') this.surfaces.close();
    const { width, height } = this.win.getContentBounds();
    const all = { x: 0, y: 0, width, height };
    const layout = this.host.tabLayout();
    this.tell('root', all, () => this.root.setBounds(all));
    if (this.setup) {
      if (mac) this.tell('buttons', 'setup', () => this.win.setWindowButtonPosition(setupTrafficLights()));
      else if (this.caption !== SETUP_CAPTION) { this.caption = SETUP_CAPTION; this.win.setTitleBarOverlay({ height: SETUP_CAPTION }); }
      this.welcome.setBounds(all);
      return;
    }
    const chromeMode = this.chromeMode;
    const caption = captionHeight(layout);
    if (mac) this.tell('buttons', [trafficLights(layout, this.open), this.fullscreen], () => this.win.setWindowButtonPosition(trafficLights(layout, this.open)));
    else if (caption !== this.caption) { this.caption = caption; this.win.setTitleBarOverlay({ height: caption }); }
    this.tell('chrome shown', chromeMode !== 'hidden', () => this.chrome.setVisible(chromeMode !== 'hidden'));
    // The chrome fills the window beneath the page. Raised, it is only as large as it looks, so the page beside it keeps its presses.
    const raised = this.raised && chromeMode !== 'hidden', order = this.root.children;
    if (raised ? order.at(-2) !== this.chrome : order[0] !== this.chrome) {
      if (raised) { this.root.addChildView(this.chrome); this.root.addChildView(this.overlay); }
      else this.root.addChildView(this.chrome, 0);
    }
    this.tell('chrome colour', [this.material, this.chromeHidden, raised, nativeTheme.shouldUseDarkColors], () => this.paintChrome());
    const chrome = raised ? peekBounds(layout, width, height, this.host.sidebarWidth()) : all;
    this.tell('chrome', chrome, () => this.chrome.setBounds(chrome));
    this.surfaces.fullBounds();
    const place = (mode: ChromeMode) => pageBounds(layout, width, height, mac && !(process.env.CAVE_TEST_HARNESS === '1' && process.env.CAVE_TEST_WINDOWS_CHROME === '1'), this.host.sidebarWidth(), this.fullscreen, mode);
    const page = chromeMode === 'hidden' ? place('hidden') : between(place('collapsed'), place('shown'), this.room);
    const card = chromeMode !== 'hidden' && !(this.fullscreen && this.room === 0);
    this.tell('rim shown', card, () => this.rim.setVisible(card));
    const rim = { x: page.x - 1, y: page.y - 1, width: page.width + 2, height: page.height + 2 };
    this.tell('rim', rim, () => this.rim.setBounds(rim));
    const inSight = new Set(this.root.children), radius = card ? METRICS.radius : 0;
    for (const v of new Set<WebContentsView>([...this.tabs.map((t) => t.view), ...this.homes.values(), this.settings, this.history, this.bookmarks, this.recovery])) {
      if (visibleOnly && !inSight.has(v)) continue;
      const last = this.placed.get(v);
      if (last?.page !== JSON.stringify(page)) v.setBounds(page);
      if (last?.radius !== radius) v.setBorderRadius(radius);
      this.placed.set(v, { page: JSON.stringify(page), radius });
    }
  }

  private placed = new WeakMap<WebContentsView, { page: string; radius: number }>();
}
