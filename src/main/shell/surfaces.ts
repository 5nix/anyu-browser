// What floats above the page. Every surface is an element of the window's overlay page. A card
// with a measured size bounds the view to itself; the prompt cards cover the window.
import type { View, WebContents, WebContentsView } from 'electron';
import type { Rect, ShellState, SurfaceName } from '../../shared/ipc.ts';

/** Questions that cover the window and wait for an answer; everything else is a card or a menu. */
const isPrompt = (name: SurfaceName): boolean => name === 'permission' || name === 'httpAuth' || name === 'restoreSession';

export class Surfaces {
  private open_: SurfaceName | null = null;
  private generation = 0;
  /** Where each surface's anchor is, as the chrome page last reported it. */
  private anchors: Partial<Record<SurfaceName, Rect>> = {};
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  /** The page that had the keyboard before a surface took it. */
  private focusBefore: WebContents | null = null;
  private disposed = false;

  constructor(
    private content: View,
    private overlay: WebContentsView,
    private focusedPage: () => WebContents | null,
    private changed: () => void,
    private closed: () => void = () => {},
    private fallbackFocus: () => void = () => {},
    private windowSize: () => { width: number; height: number } = () => this.content.getBounds(),
    /** Draws the open card's shadow around the given rectangle, outside the overlay view; null removes it. */
    private shadow: (card: Rect | null) => void = () => {},
  ) { this.park(); }

  /** Cancel deferred layout before the owning native window is destroyed. */
  dispose(): void {
    this.disposed = true;
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    this.open_ = null;
    this.focusBefore = null;
    this.shadow(null);
  }

  get state(): ShellState['surface'] {
    return this.open_ && { name: this.open_, generation: this.generation, anchor: this.anchorOf(this.open_), viewport: this.windowSize() };
  }

  /** What the card is placed against. The small buttons inside the address field lend it their x; its y is the whole field's, so every card there hangs at the same height. */
  private anchorOf(name: SurfaceName): Rect {
    const own = this.anchors[name] ?? { x: 0, y: 0, width: 0, height: 0 }, field = this.anchors.suggestions;
    return field && (name === 'siteInfo' || name === 'bookmarkEdit') ? { ...own, y: field.y, height: field.height } : own;
  }

  anchor(name: SurfaceName): Rect | undefined { return this.anchors[name]; }

  toggle(name: SurfaceName): void {
    if (this.disposed) return;
    if (this.open_ === name) this.close();
    else this.open(name);
  }

  open(name: SurfaceName, anchor?: Rect): void {
    if (this.disposed) return;
    if (this.open_ === name) { if (anchor) this.anchors[name] = anchor; this.changed(); return; }
    if (this.open_) this.closed();
    if (anchor) this.anchors[name] = anchor;
    if (!isPrompt(name)) this.park();
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
    if (!this.open_) this.focusBefore = this.focusedPage();
    this.generation++;
    this.open_ = name;
    if (isPrompt(name)) this.fullBounds();
    // The address field keeps the keyboard while it suggests; everything else is worked from the keyboard itself.
    if (name !== 'suggestions') this.overlay.webContents.focus();
    this.changed();
  }

  close(restore = true, animate = true): void {
    if (this.disposed) return;
    if (!animate) {
      if (this.hideTimer) clearTimeout(this.hideTimer);
      this.hideTimer = null;
      this.park();
    }
    if (!this.open_) return;
    this.open_ = null;
    this.shadow(null);
    this.closed();
    this.changed();
    if (animate) this.schedulePark(160);
    if (restore && this.overlay.webContents.isFocused()) {
      if (this.focusBefore && !this.focusBefore.isDestroyed()) this.focusBefore.focus();
      else this.fallbackFocus();
    }
    this.focusBefore = null;
  }

  outsidePress(x?: number, y?: number): void {
    if (this.disposed) return;
    if (!this.open_ || isPrompt(this.open_)) return;
    // The button itself, not what the card is placed against: only the button closes its card by its own click.
    const a = this.anchors[this.open_];
    if (a && x !== undefined && y !== undefined && x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.height) return;
    this.close(false);
  }

  escape(): void {
    if (this.disposed) return;
    if (this.open_ && !isPrompt(this.open_) && this.open_ !== 'suggestions') this.close();
  }

  private park(): void {
    if (this.disposed) return;
    const { width, height } = this.windowSize();
    this.shadow(null);
    this.overlay.setBounds({ x: width, y: height, width: 1, height: 1 });
  }

  private schedulePark(delay: number): void {
    if (this.disposed) return;
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (!this.disposed && !this.open_) this.park();
    }, delay);
  }

  fullBounds(): void {
    if (this.disposed) return;
    if ((this.open_ && !isPrompt(this.open_)) || (!this.open_ && this.hideTimer)) return;
    if (!this.open_) { this.park(); return; }
    const { width, height } = this.windowSize();
    this.overlay.setBounds({ x: 0, y: 0, width, height });
  }

  setBounds(r: Rect, name: SurfaceName, generation: number): boolean {
    if (this.disposed || this.open_ !== name || this.generation !== generation || !r || ![r.x, r.y, r.width, r.height].every(Number.isFinite)) return false;
    const { width, height } = this.windowSize();
    const anchor = name === 'suggestions' ? this.anchors.suggestions : undefined;
    const x = Math.max(0, Math.min(width, Math.floor(r.x)));
    let y = Math.max(0, Math.min(height, Math.floor(r.y)));
    if (anchor && y + r.height > height && anchor.y > height - y) y = Math.max(0, Math.floor(anchor.y - r.height - 4));
    const w = Math.min(width - x, Math.ceil(r.width)), h = Math.min(height - y, Math.ceil(r.height));
    if (w > 0 && h > 0) {
      // The view is the card and nothing more, so every press beside it reaches what lies beneath.
      this.overlay.setBounds({ x, y, width: w, height: h });
      if (name !== 'suggestions') this.shadow({ x, y, width: w, height: h });
      return true;
    }
    return false;
  }

  setAnchors(anchors: Partial<Record<SurfaceName, Rect>>): void {
    if (this.disposed || !anchors || typeof anchors !== 'object') return;
    const safe: Partial<Record<SurfaceName, Rect>> = { contextMenu: this.anchors.contextMenu };
    for (const name of ['siteInfo', 'status', 'menu', 'suggestions', 'downloads', 'bookmarkEdit'] as const) {
      const r = anchors[name];
      if (r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0) safe[name] = r;
    }
    this.anchors = safe;
    if (this.open_ === 'suggestions' && !safe.suggestions) this.close(false);
    else if (this.open_) this.changed();
  }
}
