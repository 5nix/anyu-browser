// The window's geometry and frame colours, in one place. The main process places the page view
// with pageBounds() and the window buttons with trafficLights(); the chrome page turns METRICS
// into CSS variables (--strip, --bar, --rail, --tab, --toolbar, --button, --caption, --side, --gap, --lights)
// and draws around the same hole, so the two cannot drift apart.
import type { Rect, TabLayout } from './ipc.ts';

export const METRICS = {
  /** Tab strip height (top layout); on Windows/Linux the caption buttons share this band. */
  strip: 40,
  /** Title band above the page card while the chrome is hidden (macOS; elsewhere it is as high as the caption buttons). */
  bar: 36,
  /** Beside the page card while the sidebar is hidden: one icon for each tab, in the column where the sidebar has them. */
  rail: 48,
  /** Setup: the band across the top of the welcome page; dragging the window, window buttons inside it. */
  setupBand: 52,
  /** Tab height (top layout); tabs sit on the strip's bottom edge and join the toolbar below. */
  tab: 32,
  /** Toolbar height (top layout). */
  toolbar: 44,
  /** Round toolbar button (top layout). */
  button: 32,
  /** Windows/Linux caption-button band above the page card (side layout). */
  caption: 44,
  /** Navigation row height (side layout). The same as `bar`, so the window buttons do not move when the sidebar goes. */
  sideTop: 36,
  /** Sidebar width (side layout). */
  side: 256,
  /** Gap around the page card. */
  gap: 8,
  /** Corner radius of the page card. */
  radius: 10,
  /** Fullscreen with the chrome hidden: the strip along the edge that brings it back. */
  edge: 8,
  /** macOS window buttons: 14px circles at a 23px pitch (measured on macOS 27). */
  light: 14,
  lightPitch: 23,
} as const;

/** Width of the three macOS window buttons, first edge to last edge. */
export const LIGHTS_WIDTH = METRICS.light + 2 * METRICS.lightPitch;

/** Height of the Windows/Linux caption-button band in this layout. */
export const captionHeight = (layout: TabLayout): number => layout === 'top' ? METRICS.strip : METRICS.caption;

/**
 * Top-left of the macOS close button. Side layout, and the title band of either: centred in the row. Top layout: the red
 * light's centre is the back button's centre (x) and the tab's centre (y), which is lower, as tabs stand on the strip's
 * bottom edge. `open` is how much of the chrome is there: the buttons go from the one to the other with it.
 */
export function trafficLights(layout: TabLayout, open = 1): { x: number; y: number } {
  const { gap, button, strip, tab, light, bar } = METRICS, share = layout === 'top' ? open : 0;
  const row = { x: 14, y: (bar - light) / 2 }, tabs = { x: gap + button / 2 - light / 2, y: strip - tab / 2 - light / 2 };
  return { x: Math.round(row.x + (tabs.x - row.x) * share), y: Math.round(row.y + (tabs.y - row.y) * share) };
}

/** Room for the window buttons, the sidebar button and the three navigation buttons. */
export const MIN_SIDEBAR = 216;
/** Dragging the sidebar narrower than this and letting go hides it. */
export const COLLAPSE_SIDEBAR = 140;

export function sidebarWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(MIN_SIDEBAR, Math.min(420, Math.round(value))) : METRICS.side;
}

/**
 * Window background and caption-button colour per theme; style.css repeats them as --frame and --text. `tint` (#AARRGGBB) is the
 * frame laid over the system's window material, `rim` the page card's hairline: both are painted by plain native views,
 * so they stay in place while the chrome page is drawn over the web page.
 */
export const FRAME = {
  light: { frame: '#e5e6e8', symbol: '#1b1c1e', surface: '#ffffff', tint: '#ade5e6e8', rim: '#141b1c1e' },
  dark: { frame: '#121214', symbol: '#ebeced', surface: '#222325', tint: '#c7121214', rim: '#12ffffff' },
} as const;

/** Whether the page leaves room for the chrome. Peeking is not a mode: the chrome then floats, and the page cannot change size. */
export type ChromeMode = 'shown' | 'collapsed' | 'hidden';

/** Where the page (the active tab or the settings page) sits in a window of this content size. */
export function pageBounds(layout: TabLayout, width: number, height: number, mac: boolean, sidebar: number = METRICS.side, fullscreen = false, chromeMode: ChromeMode = 'shown'): Rect {
  if (chromeMode === 'hidden') return { x: 0, y: 0, width: Math.max(0, width), height: Math.max(0, height) };
  if (chromeMode === 'collapsed') {
    const { edge, gap, bar, rail, strip, caption } = METRICS, side = layout === 'side';
    const box = fullscreen
      ? { left: side ? edge : 0, top: side ? 0 : edge, inset: 0 }
      : { left: side ? rail : gap, top: mac ? bar : side ? caption : strip, inset: gap };
    return { x: box.left, y: box.top, width: Math.max(0, width - box.left - box.inset), height: Math.max(0, height - box.top - box.inset) };
  }
  const { strip, toolbar, gap, caption } = METRICS;
  // Side layout: the page is a rounded card beside the sidebar; on Windows/Linux it starts
  // below the caption-button band.
  const box = layout === 'side' ? { left: sidebarWidth(sidebar), top: mac || fullscreen ? gap : caption, inset: gap } : { left: gap, top: strip + toolbar, inset: gap };
  return { x: box.left, y: box.top, width: Math.max(0, width - box.left - box.inset), height: Math.max(0, height - box.top - box.inset) };
}

/** The page part of the way between two places. Both of its edges are rounded, so its size never flickers by a pixel. */
export function between(from: Rect, to: Rect, share: number): Rect {
  const at = (a: number, b: number) => Math.round(a + (b - a) * share);
  const x = at(from.x, to.x), y = at(from.y, to.y);
  return { x, y, width: at(from.x + from.width, to.x + to.width) - x, height: at(from.y + from.height, to.y + to.height) - y };
}

/** The hidden chrome while it peeks: where it stands when shown, over the page. */
export function peekBounds(layout: TabLayout, width: number, height: number, sidebar: number): Rect {
  return layout === 'side'
    ? { x: 0, y: 0, width: Math.min(width, sidebarWidth(sidebar)), height }
    : { x: 0, y: 0, width, height: Math.min(height, METRICS.strip + METRICS.toolbar) };
}

/** Windows/Linux caption-button band during setup; it sits inside the page's own 52px band. */
export const SETUP_CAPTION = 40;

/** Top-left of the macOS close button during setup: centred in the setup band. */
export function setupTrafficLights(): { x: number; y: number } {
  return { x: 19, y: (METRICS.setupBand - METRICS.light) / 2 };
}
