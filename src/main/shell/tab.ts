import { observeFrameGestures } from '../fingerprint.ts';
import { certificateFailure, failureKind } from './recovery.ts';
import { t } from '../../shared/i18n/index.ts';
import { isAllowedPdfViewerFrame, NavigationFailures, recordInPageVisit } from '../../shared/navigation-safety.ts';
import { GestureGate, isUntrustedNavigationInitiator, originOf, shouldBlockMainFrameNavigation, shouldBlockPopupTarget } from '../../shared/content-blocker.ts';
// One tab: a page in its own view, and what the chrome shows about it. A tab does not know
// which window it is in; the window that holds it is its host and hears what happens to it.
import { WebContentsView, type BrowserWindowConstructorOptions, type WebContents } from 'electron';
import { browserSession } from '../network.ts';
import { faviconPageKey } from '../store/favicons.ts';
import { mayAttributeRedirect } from './favicons.ts';
import { diagnosticLog, diagnosticUrl } from '../diagnostic-log.ts';
import type { CertificateDetails, TabState } from '../../shared/ipc.ts';

/** The only schemes a web tab may show; never file:, so no tab can load the shell's own pages. */
export const WEB = /^(https?|about|blob|data):/i;

/**
 * The main frame of the tab that opened a page. Recorded here because `wc.opener` is gone once
 * the site sets `popup.opener = null`, which it may do before it navigates the popup.
 */
const openerFrames = new WeakMap<WebContents, number>();

export interface TabHost {
  gateState(): string;
  favicon(url: string): string | null;
  fetchFavicon(tab: Tab, url: string, icons: string[], active: () => boolean, cache: boolean): Promise<string | null>;
  hasCertificateException(url: string): boolean;
  historyVisit(url: string, title: string, typed: boolean): void;
  historyTitle(url: string, title: string): void;
  changed(tab: Tab): void;
  closed(tab: Tab): void;
  focused(tab: Tab): void;
  outsidePress(): void;
  escapeSurface(): void;
  pagePointer(): void;
  enterHtmlFullscreen(tab: Tab): void;
  leaveHtmlFullscreen(tab: Tab): void;
  found(tab: Tab, result: Electron.Result): void;
  /** A page asked for a new window: it becomes a tab, and the page keeps its opener. */
  opened(wc: WebContents, foreground: boolean): WebContents;
  navigated(tab: Tab, sameDocument: boolean): void;
  /** A new document, or an error page, took the old one's place. */
  replaced(tab: Tab): void;
  loadStopped(tab: Tab): void;
  findNavigation(tab: Tab): void;
  committed(tab: Tab, url: string): void;
  contextMenu(tab: Tab, params: Electron.ContextMenuParams): void;
}

export class Tab {
  readonly id: number;
  pinned = false;
  saved: { url: string; title: string; started: boolean } | null = null;
  host: TabHost | null = null;
  /** The main frame's last load failed, and nothing has been loaded since. */
  private error: TabState['error'] = null;
  private crashed = false;
  private favicon: string | null = null;
  private certificate: { url: string; details: CertificateDetails } | null = null;
  get certificateDetails(): CertificateDetails | null { return !this.error && this.certificate?.url === this.wc.getURL() ? this.certificate.details : null; }
  private insecure = false;
  private certificateAccepted = false;
  private generation = 0;
  private target = '';
  /** A main-frame load not committed yet, shown in the address bar meanwhile. Only when the browser started it or no web page is on screen, so a page cannot put another site's address over its own content. */
  private pendingUrl = '';
  /** What the address bar last asked for; the visit that comes of it counts as typed. */
  typedTarget = '';
  retryPending = false;
  private challenge: { generation: number; url: string; host: string; fingerprint: string } | null = null;

  recordCertificate(url: string, host: string, fingerprint: string): boolean {
    if (this.kind !== 'web' || this.wc.isDestroyed() || this.target !== url || this.error || this.crashed) return false;
    this.challenge = { generation: this.generation, url, host, fingerprint };
    return true;
  }

  takeCertificate(generation: number): { host: string; fingerprint: string } | null {
    const c = this.challenge;
    if (!c || c.generation !== generation || this.generation !== generation || this.error?.kind !== 'certificate' || this.error.url !== c.url) return null;
    this.challenge = null;
    return c;
  }

  invalidateCertificate(host?: string): void { if (!host || this.challenge?.host === host) this.challenge = null; }

  markCertificateAccepted(): void { this.certificateAccepted = true; }

  get canContinueCertificate(): boolean { return !!this.challenge && this.challenge.generation === this.generation && this.error?.url === this.challenge.url; }

  get recoveryTarget(): string { return this.error?.url || this.target; }
  get recoveryGeneration(): number { return this.generation; }

  invalidateRecovery(): void {
    if (!this.error && !this.crashed) return;
    this.generation++;
    this.challenge = null;
    if (this.error) this.error = { ...this.error, generation: this.generation };
  }

  private gesture = new GestureGate();

  readonly wc: WebContents;

  private constructor(readonly kind: TabState['kind'], readonly view: WebContentsView) {
    // Keep the wrapper itself: destroyed callbacks must not re-enter the native view getter.
    this.wc = view.webContents;
    this.id = this.wc.id;
    view.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown') {
        if (input.key === 'Escape') this.host?.escapeSurface();
        else if (!['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(input.key)) this.gesture.mark();
      }
    });
    view.webContents.on('focus', () => this.host?.focused(this));
    view.webContents.on('context-menu', (_e, p) => this.host?.contextMenu(this, p));
    view.webContents.on('before-mouse-event', (_event, mouse) => {
      if (mouse.type === 'mouseMove' || mouse.type === 'mouseEnter') this.host?.pagePointer();
      if (mouse.type !== 'mouseDown') return;
      this.gesture.mark();
      if (this.kind === 'web') diagnosticLog.record('before-mouse-event', { tabId: this.id, type: mouse.type, url: diagnosticUrl(this.wc.getURL()) });
      this.host?.outsidePress();
      this.host?.focused(this);
    });
  }

  /** A web tab in the isolated browsing session; `adopt` is the page a window.open() already made. */
  static web(prepare: (wc: WebContents) => void, adopt?: WebContents): Tab {
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        plugins: true,
        spellcheck: false,
        // A page that loads something does not take the keyboard: the user may be typing in the address bar.
        focusOnNavigation: false,
        // ShellWindow owns the native transition so it can restore the previous mode.
        disableHtmlFullscreenWindowResize: true,
      },
      ...(adopt && { webContents: adopt }),
    });
    view.webContents.setZoomMode('isolated');
    prepare(view.webContents);
    const tab = new Tab('web', view);
    observeFrameGestures(view.webContents, () => tab.gesture.mark());
    tab.wire();
    // A webContents that never navigated has no history entry; give every new tab one.
    if (!adopt) void view.webContents.loadURL('about:blank').catch(() => undefined);
    return tab;
  }

  /** The settings page shown as a tab; its view belongs to the window and outlives the tab. */
  static settings(view: WebContentsView): Tab {
    return new Tab('settings', view);
  }

  static bookmarks(view: WebContentsView): Tab { return new Tab('bookmarks', view); }

  static history(view: WebContentsView): Tab { return new Tab('history', view); }

  get state(): TabState {
    const { id, kind, wc } = this;
    const none = { favicon: null, muted: false, pinned: this.pinned, loading: false, canBack: false, canForward: false, audible: false, crashed: false, insecure: false, error: null };
    if (kind === 'bookmarks') return { id, kind, title: t('command_bookmarks_open'), url: '', ...none };
    if (kind === 'history') return { id, kind, title: t('command_history_open'), url: '', ...none };
    if (kind === 'settings') return { id, kind, title: t('settings'), url: '', ...none };
    const url = (this.error || this.crashed) ? this.recoveryTarget : this.saved?.url || wc.getURL();
    const shown = !this.error && !this.crashed && this.pendingUrl && wc.isLoading() ? this.pendingUrl : url;
    return {
      id,
      kind,
      title: !url || url === 'about:blank' ? t('newTab') : (this.saved?.title || (this.error || this.crashed ? url : wc.getTitle() || url)),
      url: shown === 'about:blank' ? '' : shown,
      favicon: this.error || this.crashed ? null : this.favicon,
      loading: wc.isLoading(),
      canBack: wc.navigationHistory.canGoBack(),
      canForward: wc.navigationHistory.canGoForward(),
      audible: wc.isCurrentlyAudible(),
      pinned: this.pinned,
      muted: wc.isAudioMuted(),
      crashed: this.crashed,
      insecure: this.insecure,
      error: this.error,
    };
  }

  clearFavicon(origin?: string): void { if (!origin || originOf(this.wc.getURL()) === origin) this.favicon = null; }

  close(): void {
    if (!this.wc.isDestroyed()) this.wc.close(); // 'destroyed' then tells the host
  }

  exitHtmlFullscreen(): void {
    if (this.wc.isDestroyed() || this.wc.isCrashed()) return;
    // The top document also holds the fullscreen element when a child frame entered.
    void this.wc.executeJavaScriptInIsolatedWorld(999, [{ code: 'document.fullscreenElement && document.exitFullscreen()' }]).catch(() => undefined);
  }

  private wire(): void {
    const wc = this.wc;
    wc.on('enter-html-full-screen', () => this.host?.enterHtmlFullscreen(this));
    wc.on('leave-html-full-screen', () => { if (!wc.isDestroyed()) this.host?.leaveHtmlFullscreen(this); });
    const changed = () => this.host?.changed(this);
    const failures = new NavigationFailures();
    // Chromium supplies the TLS metadata with the document response; this observes existing
    // traffic on the already attached debugger and never creates a request.
    let mainFrame = '';
    let pending: { frameId: string; url: string; details: CertificateDetails | null } | null = null;
    let faviconGeneration = -1;
    let faviconRequest = 0;
    let cacheFavicon = true;
    let faviconPage: string | null = null;
    let documentPending = false;
    // What a load that never commits leaves on screen.
    let standing = { error: this.error, crashed: this.crashed, target: this.target };
    /** The document on screen; wc.getURL() already names a typed address before it commits. */
    let pageUrl = '';
    let visitedUrl = '';
    let visitTimer: ReturnType<typeof setTimeout> | undefined;
    let typed = false;
    const visit = (url: string, typed: boolean) => {
      visitedUrl = url;
      if (/^https?:/i.test(url)) this.host?.historyVisit(url, wc.getTitle(), typed);
    };
    // Only a committed document's certificate: a load may end in a download or a 204 and leave the page as it was.
    const accept = () => {
      if (!documentPending && pending && pending.frameId === mainFrame && pending.url === wc.getURL()) this.certificate = pending.details ? { url: pending.url, details: pending.details } : null;
    };
    wc.debugger.on('message', (_event, method, params: any, sessionId) => {
      if (sessionId) return;
      if (method === 'Page.frameNavigated' && !params.frame.parentId) { mainFrame = params.frame.id; accept(); }
      if (method !== 'Network.responseReceived' || params.type !== 'Document' || params.response.url !== this.target) return;
      const d = params.response.securityDetails;
      pending = { frameId: params.frameId, url: params.response.url, details: d ? { subject: d.subjectName, issuer: d.issuer, validFrom: new Date(d.validFrom * 1000).toISOString(), validTo: new Date(d.validTo * 1000).toISOString() } : null };
      accept();
    });
    void wc.debugger.sendCommand('Page.enable').catch(() => undefined);
    void wc.debugger.sendCommand('Network.enable').catch(() => undefined);
    for (const e of ['page-title-updated', 'did-start-loading', 'did-stop-loading', 'audio-state-changed'] as const) wc.on(e as any, changed);
    const loadFavicon = (icons: string[]) => {
      const url = wc.getURL(), generation = this.generation;
      faviconGeneration = generation;
      const request = ++faviconRequest;
      const active = () => request === faviconRequest && generation === this.generation
        && !wc.isDestroyed() && faviconPageKey(wc.getURL()) === faviconPageKey(url);
      void this.host?.fetchFavicon(this, url, icons, active, cacheFavicon).then(icon => {
        if (icon && active()) {
          this.favicon = icon;
          changed();
        }
      }).catch(() => undefined);
    };
    wc.on('page-favicon-updated', (_event, urls) => {
      if (!documentPending) loadFavicon(urls);
    });
    wc.on('did-finish-load', () => {
      const url = wc.getURL();
      this.host?.committed(this, url);
      if (!documentPending && faviconGeneration !== this.generation) loadFavicon([]);
    });
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) {
        pageUrl = url;
        clearTimeout(visitTimer);
        // Maps and search boxes rewrite the address many times a second: only one that stays is a visit.
        if (recordInPageVisit(visitedUrl, url)) visitTimer = setTimeout(() => visit(url, false), 1000);
      }
      const page = faviconPageKey(url);
      if (isMainFrame && !documentPending && page !== faviconPage) {
        faviconPage = page;
        this.favicon = this.host?.favicon(url) ?? null;
      }
      changed();
    });
    wc.on('did-stop-loading', () => {
      this.pendingUrl = '';
      this.host?.loadStopped(this);
      if (!documentPending || this.error) return;
      // The load ended in a download or a 204, or was stopped: the page before it is still there, error page or not.
      documentPending = false;
      this.error = standing.error;
      this.crashed ||= standing.crashed;
      this.target = standing.target;
      changed();
    });
    // A gesture ends with the page it was made on. Not at navigation start: will-navigate runs after did-start-navigation and still needs it.
    wc.on('did-navigate', (_event, url) => {
      documentPending = false;
      pageUrl = url;
      clearTimeout(visitTimer);
      faviconPage = faviconPageKey(url);
      this.favicon = this.host?.favicon(url) ?? null;
      this.certificate = null;
      accept();
      this.gesture.reset();
      this.host?.replaced(this);
      this.pendingUrl = '';
      this.insecure = this.certificateAccepted || (this.host?.hasCertificateException(url) ?? false);
      changed();
      this.host?.committed(this, url);
      visit(url, typed);
    });
    wc.on('page-title-updated', (_event, title) => { if (/^https?:/i.test(pageUrl)) this.host?.historyTitle(pageUrl, title); });
    wc.on('did-start-navigation', (e) => {
      if (e.isMainFrame) {
        diagnosticLog.record('did-start-navigation', { tabId: this.id, url: diagnosticUrl(e.url), isSameDocument: e.isSameDocument });
        this.host?.navigated(this, e.isSameDocument);
      }
      // Chromium's own error document is the failure being shown, not a new attempt.
      if (!e.isMainFrame || e.isSameDocument || e.url.startsWith('chrome-error:')) return;
      this.host?.findNavigation(this);
      this.retryPending = false;
      failures.start(e.url);
      // Only a match is consumed: a new tab's about:blank may start after the address was set.
      typed = !e.initiator && e.url === URL.parse(this.typedTarget)?.href;
      if (typed) this.typedTarget = '';
      cacheFavicon = true;
      if (!documentPending || this.error || this.crashed) standing = { error: this.error, crashed: this.crashed, target: this.target };
      documentPending = true;
      if (/^https?:/i.test(e.url)) this.saved = null;
      this.target = e.url;
      this.pendingUrl = !e.initiator || !/^https?:/i.test(wc.getURL()) ? e.url : '';
      pending = null;
      this.certificateAccepted = false;
      this.challenge = null;
      this.generation++;
      this.error = null;
      this.crashed = false;
      changed();
    });
    wc.on('did-redirect-navigation', (e) => {
      if (!e.isMainFrame) return;
      this.host?.navigated(this, e.isSameDocument);
      if (e.isSameDocument) return;
      failures.redirect(e.url);
      cacheFavicon &&= mayAttributeRedirect(this.target, e.url);
      this.target = e.url;
      if (this.pendingUrl) this.pendingUrl = e.url;
      this.certificateAccepted = false;
      this.challenge = null;
      changed();
    });
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (isMainFrame) diagnosticLog.record('did-fail-load', { tabId: this.id, url: diagnosticUrl(url), code, description });
      if (!isMainFrame || code === -3 || !failures.accepts(url)) return; // -3: aborted, by the user or by another navigation
      this.retryPending = false;
      pageUrl = visitedUrl = '';
      clearTimeout(visitTimer);
      this.favicon = this.certificate = null;
      this.insecure = false;
      this.error = { code, url, kind: certificateFailure(code) ? 'certificate' : failureKind(this.host?.gateState() ?? 'closed'), generation: this.generation };
      this.host?.replaced(this);
      changed();
    });
    wc.on('render-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit') return;
      this.crashed = true;
      this.generation++;
      changed();
    });
    wc.on('found-in-page', (_e, r) => this.host?.found(this, r));
    wc.setWindowOpenHandler(({ disposition, url }) => {
      let reason = null;
      if (!this.host) reason = 'no-host';
      else if (!WEB.test(url)) reason = 'not-web';
      else if (shouldBlockPopupTarget(url, wc.getURL())) reason = 'blocked-target';
      else if (!this.gesture.consumePopup()) reason = 'no-gesture';
      diagnosticLog.record('setWindowOpenHandler', { tabId: this.id, url: diagnosticUrl(url), disposition, decision: reason ? 'deny' : 'allow', reason });
      if (reason) return { action: 'deny' };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { webPreferences: { focusOnNavigation: false, disableHtmlFullscreenWindowResize: true } },
        createWindow: (options: BrowserWindowConstructorOptions & { webContents?: WebContents }) => {
          openerFrames.set(options.webContents!, wc.mainFrame.frameTreeNodeId);
          return this.host!.opened(options.webContents!, disposition !== 'background-tab');
        },
      };
    });
    wc.on('will-navigate', (e) => {
      const { url, isMainFrame } = e;
      const web = WEB.test(url);
      if (isMainFrame && !web) e.preventDefault();
      const initiator = e.initiator;
      const isChildFrame = isUntrustedNavigationInitiator(initiator, wc.mainFrame.frameTreeNodeId, openerFrames.get(wc));
      const hasGesture = this.gesture.hasRecent();
      const blockedWeb = isMainFrame && web && shouldBlockMainFrameNavigation({ url, currentUrl: wc.getURL(), isChildFrame, hasGesture });
      if (blockedWeb) e.preventDefault();
      diagnosticLog.record('will-navigate', { tabId: this.id, url: diagnosticUrl(url), isMainFrame, initiatorUrl: diagnosticUrl(initiator?.url), isChildFrame, hasGesture, blocked: isMainFrame && (!web || blockedWeb) });
    });
    wc.on('will-redirect', (e) => {
      if (!e.isMainFrame) return;
      if (!WEB.test(e.url) || shouldBlockMainFrameNavigation({
        url: e.url,
        currentUrl: wc.getURL(),
        isChildFrame: false,
        hasGesture: this.gesture.hasRecent(),
      })) {
        e.preventDefault();
        diagnosticLog.record('will-redirect', { tabId: this.id, url: diagnosticUrl(e.url), isMainFrame: e.isMainFrame, blocked: true });
      }
    });
    wc.on('will-frame-navigate', (e) => {
      if (!WEB.test(e.url) && !isAllowedPdfViewerFrame(e.url, e.isMainFrame, e.initiator?.origin, e.frame?.parent?.origin)) {
        e.preventDefault();
        diagnosticLog.record('will-frame-navigate', { tabId: this.id, url: diagnosticUrl(e.url), isMainFrame: e.isMainFrame, blocked: true });
      }
    });
    wc.on('destroyed', () => { clearTimeout(visitTimer); this.host?.closed(this); });
  }
}
