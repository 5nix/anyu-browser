import { app, nativeImage, Notification, type WebContents, type WebFrameMain } from 'electron';
import type { Profile } from '../shared/profile.ts';
import { t } from '../shared/i18n/index.ts';
import type { ShellWindow } from './shell/window.ts';
import { trustworthyPermissionOrigin } from './shell/permission-origin.ts';

interface Message { id: number; title: string; body: string; tag: string; silent: boolean }
interface Source { wc: WebContents; frame: WebFrameMain; win: ShellWindow; origin: string }
interface Delivery extends Source { id: number; tag: string; toast: Notification }

function valid(m: Message): boolean {
  return !!m && Number.isSafeInteger(m.id) && m.id > 0 && typeof m.silent === 'boolean'
    && typeof m.title === 'string' && m.title.length <= 256 && typeof m.body === 'string' && m.body.length <= 1024
    && typeof m.tag === 'string' && m.tag.length <= 256;
}

function clean(text: string): string {
  // Some Linux notification daemons interpret markup in the body.
  return text.replaceAll('<', '＜').replaceAll('>', '＞').replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim();
}

function redDot() {
  const size = 32;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const distance = Math.hypot(x - 15.5, y - 15.5);
    if (distance < 15.5) pixels.writeUInt32LE(distance < 13.5 ? 0xffeb3847 : 0xffffffff, (y * size + x) * 4);
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

// One instance per environment. Only a live top-level document can own a
// message. No URL, native option, action or system error crosses the boundary.
export class WebNotifications {
  private readonly pending = new Map<WebContents, ShellWindow>();
  private readonly deliveries = new Set<Delivery>();
  private readonly observed = new Map<WebContents, NotificationPermission>();
  private readonly muted = process.env.CAVE_E2E_BACKGROUND === '1' || process.env.CAVE_TEST_HARNESS === '1';
  private readonly options: {
    windowFor(wc: WebContents): ShellWindow | undefined;
    profile(): Profile;
    open(): boolean;
    icon: string;
  };

  constructor(options: WebNotifications['options']) { this.options = options; }

  private source(wc: WebContents, frame: WebFrameMain | null): Source | null {
    if (wc.isDestroyed() || !frame || frame !== wc.mainFrame || frame.detached) return null;
    const win = this.options.windowFor(wc);
    const url = URL.parse(frame.url);
    if (!win?.alive || !url || !trustworthyPermissionOrigin(url) || frame.origin !== url.origin || URL.parse(wc.getURL())?.origin !== url.origin) return null;
    return { wc, frame, win, origin: url.origin };
  }

  private permission(source: Source | null): NotificationPermission {
    if (!source || !this.options.profile().notifications) return 'denied';
    return source.win.notificationPermission(source.wc, source.origin);
  }

  bind(wc: WebContents): void {
    wc.ipc.on('notice:permission', e => {
      const source = this.source(wc, e.senderFrame);
      const permission = this.permission(source);
      if (source) this.observed.set(wc, permission);
      e.returnValue = permission;
    });
    wc.ipc.handle('notice:request', async e => {
      const source = this.source(wc, e.senderFrame);
      if (!source || !this.options.open()) return 'denied';
      const previous = this.permission(source);
      if (previous !== 'default') return previous;
      if (source.win.current !== wc) return 'default';
      const { frame, win } = source;
      const allowed = await new Promise<boolean>(resolve => win.requestPermission(wc, 'notifications',
        { requestingUrl: frame.url, isMainFrame: true }, resolve, this.options.profile, this.options.profile()));
      this.refresh();
      const current = this.source(wc, frame);
      if (!current || current.origin !== source.origin || !this.options.open()) return 'denied';
      return allowed ? this.permission(current) : 'denied';
    });
    wc.ipc.handle('notice:show', (e, message: Message) => {
      const source = this.source(wc, e.senderFrame);
      if (!source || !valid(message) || this.permission(source) !== 'granted') return false;
      // Only acknowledge the site's permission. Never reveal OS support,
      // delivery, Focus mode, badge state or the user's display preferences.
      if (this.options.open() && !this.muted) this.show(source, message);
      return true;
    });
    wc.ipc.on('notice:close', (e, id) => {
      for (const d of this.deliveries) if (d.wc === wc && d.frame === e.senderFrame && d.id === id) this.dismiss(d);
    });
    const forget = () => {
      this.observed.delete(wc);
      this.read(wc);
      for (const d of this.deliveries) if (d.wc === wc) this.dismiss(d);
    };
    wc.on('did-start-navigation', e => { if (e.isMainFrame) forget(); });
    wc.on('did-navigate', forget);
    wc.on('render-process-gone', forget);
    wc.once('destroyed', forget);
  }

  private show(source: Source, m: Message): void {
    const { wc, win, frame, origin } = source;
    const p = this.options.profile();
    const background = win.current !== wc || !win.win.isFocused() || win.win.isMinimized();
    if (background && !p.notificationBackground) return;
    if (background && p.notificationBadge && !this.pending.has(wc)) {
      this.pending.set(wc, win);
      this.badge(win);
    }
    if (!p.notificationDesktop) return;
    for (const d of this.deliveries) {
      if (m.tag && d.tag === m.tag && d.origin === origin) this.dismiss(d);
    }
    if (this.deliveries.size >= 64) this.dismiss(this.deliveries.values().next().value!);
    const title = p.notificationPreview ? clean(m.title) : '';
    const body = p.notificationPreview ? clean(m.body) : '';
    try {
      if (!Notification.isSupported()) return;
      const toast = new Notification({
        title: [new URL(origin).host, title].filter(Boolean).join(' · '),
        body: body || (title ? '' : t('notification_new')),
        silent: m.silent || wc.isAudioMuted(),
        ...(process.platform === 'darwin' ? {} : { icon: this.options.icon }),
      });
      const entry = { ...source, id: m.id, tag: m.tag, toast };
      this.deliveries.add(entry);
      toast.once('click', () => {
        if (!this.deliveries.has(entry)) return;
        const current = this.source(wc, frame);
        if (current?.origin === origin && this.options.open() && this.permission(current) === 'granted') {
          win.revealNotification(wc);
          if (!wc.isDestroyed() && wc.mainFrame === frame && !frame.detached) frame.send('notice:event', 'click', m.id);
        }
        this.dismiss(entry);
      });
      toast.once('failed', () => this.deliveries.delete(entry));
      toast.once('close', event => {
        // A timed-out Windows banner can still be clicked in Action Center.
        if (process.platform !== 'win32' || event.reason !== 'timedOut') this.deliveries.delete(entry);
      });
      try { toast.show(); } catch { this.dismiss(entry); }
    } catch { /* An unavailable notification service is local to the OS. */ }
  }

  private dismiss(entry: Delivery): void {
    if (!this.deliveries.delete(entry)) return;
    try { entry.toast.close(); } catch { /* Already removed by the system. */ }
  }

  private badge(win: ShellWindow): void {
    if (this.muted) return;
    try {
      if (process.platform === 'win32') {
        if (!win.alive) return;
        const unread = [...this.pending.values()].includes(win);
        win.win.setOverlayIcon(unread ? redDot() : null, unread ? t('notification_new') : '');
      } else if (!this.pending.size) app.setBadgeCount(0);
      else if (process.platform === 'darwin') app.setBadgeCount();
      else app.setBadgeCount(1);
    } catch { /* Desktop environments without badges still receive alerts. */ }
  }

  read(wc: WebContents | null): void {
    if (!wc) return;
    const win = this.pending.get(wc);
    if (win) { this.pending.delete(wc); this.badge(win); }
  }

  refresh(previousProfile?: Profile): void {
    const p = this.options.profile();
    for (const [wc, previous] of this.observed) {
      if (wc.isDestroyed()) continue;
      const value = this.permission(this.source(wc, wc.mainFrame));
      if (value !== previous) {
        this.observed.set(wc, value);
        wc.send('notice:event', 'change', 0);
      }
    }
    const granted = (wc: WebContents) => !wc.isDestroyed() && this.permission(this.source(wc, wc.mainFrame)) === 'granted';
    for (const wc of this.pending.keys()) {
      if (!p.notificationBadge || !p.notificationBackground || !granted(wc)) this.read(wc);
    }
    const hidePreviews = previousProfile?.notificationPreview && !p.notificationPreview;
    for (const d of this.deliveries) {
      if (!p.notificationDesktop || hidePreviews || !granted(d.wc)) this.dismiss(d);
    }
  }

  clear(): void {
    for (const wc of this.pending.keys()) this.read(wc);
    for (const entry of this.deliveries) this.dismiss(entry);
  }
}
