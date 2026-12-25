import { gateReason } from '../shared/gate-conditions.ts';
import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Rect, ShellState, SurfaceName, TabState } from '../shared/ipc.ts';
import { formatTime, setLocale, t } from '../shared/i18n/index.ts';
import { COLLAPSE_SIDEBAR, LIGHTS_WIDTH, METRICS, sidebarWidth } from '../shared/layout.ts';
import { canBookmarkTab } from '../shared/url.ts';
import { chromeLabel } from '../shared/commands.ts';
import { cave, platformClass } from './bridge.ts';
import { STATUS_TITLE, status } from './gate.ts';
import { Spring } from './spring.ts';
import { Icon } from './ui/index.tsx';
import { addressDisplay } from '../shared/address-display.ts';
import { addressSecurity } from './address-display.ts';
import { completion } from './address-completion.ts';
import { useMinute } from './clock.ts';
import { Avatar } from './avatar.tsx';
import { internalPage } from './internal-pages.ts';

for (const [name, px] of Object.entries({ strip: METRICS.strip, bar: METRICS.bar, rail: METRICS.rail, tab: METRICS.tab, toolbar: METRICS.toolbar, button: METRICS.button, caption: METRICS.caption, side: METRICS.side, gap: METRICS.gap, lights: LIGHTS_WIDTH }))
  document.documentElement.style.setProperty(`--${name}`, `${px}px`);

const STATUS_MARK: Record<string, string | undefined> = { open: 'check', closed: 'x', paused: 'pause' };
/**
 * Showing, hiding and unfolding the chrome. `open` is how much of the chrome is there, `room` how much of its place the page
 * leaves to it; unfolded over the page, the one is without the other. Both are springs stepped in one frame callback: this
 * page draws itself from them while the main process puts the page card where `room` says, so the two cannot drift apart.
 */
const slide = {
  open: new Spring(1), room: new Spring(1), frame: 0, last: 0,
  get moving() { return slide.open.moving || slide.room.moving; },
  to(open: number, room: number, atOnce: boolean) {
    if (slide.open.target === open && slide.room.target === room && !(atOnce && slide.moving)) return;
    if (!slide.moving) slide.measure();
    slide.open.target = open; slide.room.target = room;
    if (atOnce) { cancelAnimationFrame(slide.frame); slide.frame = 0; slide.open.jump(open); slide.room.jump(room); void cave.slidePage(room, open); }
    slide.draw();
    if (slide.moving && !slide.frame) { slide.last = 0; slide.frame = requestAnimationFrame(slide.step); }
    reportAnchors();
  },
  step(now: number) {
    // The first frame moves too: waiting for a second time stamp would look like hesitation. A late frame is not made up for in one leap.
    const seconds = slide.last ? Math.min(.034, (now - slide.last) / 1000) : 1 / 120;
    slide.last = now;
    slide.open.step(seconds); slide.room.step(seconds);
    void cave.slidePage(slide.room.value, slide.open.value);
    slide.frame = slide.moving ? requestAnimationFrame(slide.step) : 0;
    slide.draw();
    if (!slide.moving) fitAddress();
  },
  draw() {
    const { style } = document.documentElement, { classList } = document.body, { open, room } = slide;
    style.setProperty('--open', open.value.toFixed(4)); style.setProperty('--room', room.value.toFixed(4));
    classList.toggle('sliding', slide.moving);
    classList.toggle('over', open.value > room.value || open.target > room.target);
    // Over as soon as it starts to unfold, not a frame later: the address may be asked to take the keyboard at once.
    classList.toggle('folded', open.value === 0 && !open.moving);
  },
  /** How far the icons beside the page are from where the sidebar has them. */
  measure() {
    const tabs = document.getElementById('tablist'), icons = document.getElementById('rail-list');
    if (!tabs || !icons) return;
    icons.scrollTop = tabs.scrollTop;
    const from = tabs.querySelector<HTMLElement>('.tab'), to = icons.querySelector<HTMLElement>('.rail-tab');
    if (from && to) document.documentElement.style.setProperty('--rise', `${from.getBoundingClientRect().top - to.getBoundingClientRect().top}px`);
  },
};

/** Marks the parts of the address that do not fit, so that only those fade out at the cut. */
function fitAddress() {
  if (slide.open.target === 0) return;
  for (const id of ['address-sub', 'address-rest']) {
    const el = document.getElementById(id);
    el?.classList.toggle('cut', el.scrollWidth > el.clientWidth || (el.firstElementChild?.getBoundingClientRect().width ?? 0) > el.clientWidth + .5);
  }
}

let reported = '';
function reportAnchors() {
  // Each button is reported where it is going to be: unfolding, the chrome is still on its way in from the window's edge.
  const { classList } = document.body, away = 1 - slide.open.value, hidden = slide.open.target === 0;
  const dx = classList.contains('over') && classList.contains('side') ? away * document.getElementById('ground')!.offsetWidth : 0;
  const dy = classList.contains('over') && classList.contains('top') ? away * document.getElementById('ground')!.offsetHeight : 0;
  const anchors: Partial<Record<SurfaceName, Rect>> = {};
  for (const el of document.querySelectorAll<HTMLElement>('[data-anchor]')) {
    // What stands in for hidden buttons (data-when) counts only while they are, except where it stays for the unfolded sidebar.
    const when = el.closest('[data-when]')?.getAttribute('data-when');
    if (when === 'hidden' ? !hidden : when === 'collapsed' ? !classList.contains('collapsed') : hidden) continue;
    if (!when && el.closest('#tools') && classList.contains('collapsed') && classList.contains('side')) continue;
    const r = el.getBoundingClientRect(), moved = when ? [0, 0] : [dx, dy];
    if (r.width && r.height) anchors[el.dataset.anchor as SurfaceName] = { x: Math.round(r.x + moved[0]), y: Math.round(r.y + moved[1]), width: Math.round(r.width), height: Math.round(r.height) };
  }
  const report = JSON.stringify(anchors);
  if (report === reported) return;
  reported = report;
  void cave.setAnchors(anchors);
}

type DisplayTab = { tab: TabState; leaving: boolean };
type TabDrag = {
  id: number;
  pointer: number;
  from: number;
  destination: number;
  start: number;
  position: number;
  initialScroll: number;
  horizontal: boolean;
  gap: number;
  moved: boolean;
  frame: number;
  nodes: HTMLElement[];
  node: HTMLElement;
  tabs: TabState[];
};
type TabSettle = { drag: TabDrag; releaseRects: Map<HTMLElement, DOMRect> | null };
type PendingMove = { order: TabState[]; previous: TabState[] };

function sameSlots(a: TabState[], b: TabState[]) {
  return a.length === b.length && a.every((tab, i) => tab.id === b[i].id && tab.pinned === b[i].pinned);
}

function translate(horizontal: boolean, distance: number) {
  return `translate${horizontal ? 'X' : 'Y'}(${distance}px)`;
}

function transformTransitions(node: HTMLElement) {
  return node.getAnimations().filter(animation =>
    animation instanceof CSSTransition && animation.transitionProperty === 'transform');
}

/** One stop for Tab in a list of tabs; the arrows go through them without loading them, as reading a list should. */
function tabKeys(e: KeyboardEvent) {
  const list = e.currentTarget as HTMLElement, tabs = [...list.querySelectorAll<HTMLElement>('[role=tab]:not(.leaving)')];
  const at = tabs.indexOf(e.target as HTMLElement);
  if (at < 0 || e.metaKey || e.ctrlKey || e.altKey) return;
  const [back, on] = list.ariaOrientation === 'horizontal' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
  const to = e.key === back ? at - 1 : e.key === on ? at + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
  if (e.key === 'Delete') { e.preventDefault(); tabs[at + 1 < tabs.length ? at + 1 : at - 1]?.focus(); void cave.closeTab(Number(tabs[at].dataset.tabId)); }
  else if (tabs[to]) { e.preventDefault(); tabs[to].focus(); tabs[to].scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
}

function Tabs({ state }: { state: ShellState }) {
  const list = useRef<DisplayTab[]>([]);
  const [, update] = useState(0);
  const tablist = useRef<HTMLDivElement>(null);
  const suppressClick = useRef(false);
  const [pending, setPending] = useState<PendingMove | null>(null);
  const drag = useRef<TabDrag | null>(null);
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const [settle, setSettle] = useState<TabSettle | null>(null);

  const releaseDrag = (d: TabDrag, el: HTMLDivElement) => {
    drag.current = null;
    cancelAnimationFrame(d.frame);
    if (el.hasPointerCapture(d.pointer)) el.releasePointerCapture(d.pointer);
  };

  const finish = (commit: boolean, animate = true) => {
    const d = drag.current, el = tablist.current;
    if (!d || !el) return;
    if (d.moved) paint(false);
    releaseDrag(d, el);
    if (!d.moved) return;

    suppressClick.current = true;
    setTimeout(() => { suppressClick.current = false; }, 0);
    setDraggingId(null);
    if (!animate) {
      d.nodes.forEach(node => { node.style.transform = ''; });
      for (const node of d.nodes) transformTransitions(node).forEach(animation => animation.cancel());
      return;
    }

    const moved = commit && d.destination !== d.from;
    const releaseRects = moved ? new Map(d.nodes.map(node => [node, node.getBoundingClientRect()] as const)) : null;
    setSettle({ drag: d, releaseRects });
    if (moved) {
      const order = [...d.tabs];
      order.splice(d.destination, 0, order.splice(d.from, 1)[0]);
      const move = { order, previous: state.tabs };
      setPending(move);
      void cave.moveTab(d.id, d.destination).catch(() => {
        setPending(current => current === move ? null : current);
      });
    }
  };

  const paint = (scroll: boolean) => {
    const d = drag.current, el = tablist.current;
    if (!d || !el || !d.moved) return;
    const bounds = el.getBoundingClientRect();
    const currentScroll = d.horizontal ? el.scrollLeft : el.scrollTop;
    const start = d.horizontal ? bounds.left : bounds.top;
    const end = d.horizontal ? bounds.right : bounds.bottom;
    const speed = d.position < start + 28 ? -8 : d.position > end - 28 ? 8 : 0;
    const maxScroll = d.horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    const nextScroll = scroll ? Math.max(0, Math.min(maxScroll, currentScroll + speed)) : currentScroll;

    // Offsets describe the current flex slots even while their transforms are animating.
    const slots = d.nodes.map((node, i) => ({
      i,
      start: d.horizontal ? node.offsetLeft : node.offsetTop,
      size: d.horizontal ? node.offsetWidth : node.offsetHeight,
    }));
    const source = slots[d.from];
    const shift = d.position - d.start + nextScroll - d.initialScroll;
    const candidates = slots.filter(slot => d.tabs[slot.i].pinned === d.tabs[d.from].pinned);
    const first = candidates[0], last = candidates[candidates.length - 1];
    const offset = Math.max(first.start - source.start, Math.min(last.start + last.size - source.size - source.start, shift));
    const dragStart = source.start + offset;
    const dragEnd = dragStart + source.size;

    // Chrome-style swap: trigger as soon as the dragged tab's leading edge crosses a neighbor's midpoint (50%).
    d.destination = d.from;
    for (const slot of candidates) {
      const midpoint = slot.start + slot.size / 2;
      if (slot.i > d.from && dragEnd >= midpoint) d.destination = slot.i;
      if (slot.i < d.from && dragStart <= midpoint) {
        d.destination = slot.i;
        break;
      }
    }
    const span = source.size + d.gap;
    if (nextScroll !== currentScroll) {
      if (d.horizontal) el.scrollLeft = nextScroll;
      else el.scrollTop = nextScroll;
    }
    d.nodes.forEach((node, i) => {
      const distance = i === d.from ? offset
        : d.from < i && i <= d.destination ? -span
        : d.destination <= i && i < d.from ? span
        : 0;
      node.style.transform = distance ? translate(d.horizontal, distance) : '';
    });
  };

  const startDrag = (e: PointerEvent) => {
    const target = e.target as HTMLElement, node = target.closest<HTMLElement>('.tab'), el = tablist.current;
    if (drag.current || e.button !== 0 || !node || !el || target.closest('button') || node.classList.contains('leaving')) return;
    if (settle) {
      for (const tab of settle.drag.nodes) transformTransitions(tab).forEach(animation => animation.cancel());
      setSettle(null);
    }
    const nodes = [...el.querySelectorAll<HTMLElement>('.tab:not(.leaving)')];
    const from = nodes.indexOf(node), tab = ordered[from];
    if (!tab) return;
    const horizontal = state.tabLayout === 'top', start = horizontal ? e.clientX : e.clientY;
    const style = getComputedStyle(el);
    const gap = parseFloat(horizontal ? style.columnGap : style.rowGap) || 0;
    drag.current = {
      id: tab.id, pointer: e.pointerId, from, destination: from, start, position: start,
      initialScroll: horizontal ? el.scrollLeft : el.scrollTop, horizontal, gap,
      moved: false, frame: 0, nodes, node, tabs: ordered,
    };
    el.setPointerCapture(e.pointerId);
    void cave.activate(tab.id);
  };

  const moveDrag = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    d.position = d.horizontal ? e.clientX : e.clientY;
    if (d.moved || Math.abs(d.position - d.start) < 4) return;

    d.moved = true;
    setDraggingId(d.id);
    const tick = () => {
      if (drag.current !== d) return;
      paint(true);
      d.frame = requestAnimationFrame(tick);
    };
    d.frame = requestAnimationFrame(tick);
  };

  useLayoutEffect(() => {
    const el = tablist.current;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && drag.current) { e.preventDefault(); finish(false); } };
    // Activating a tab can blur the shell. Pointer cancellation handles a press that ends elsewhere.
    addEventListener('keydown', key);
    return () => {
      if (drag.current && el) releaseDrag(drag.current, el);
      removeEventListener('keydown', key);
    };
  }, []);

  const usePendingOrder = pending !== null && sameSlots(pending.previous, state.tabs);
  useLayoutEffect(() => {
    if (!pending) return;
    const clear = () => setPending(current => current === pending ? null : current);
    if (!usePendingOrder) {
      clear();
      return;
    }
    const timer = setTimeout(clear, 400);
    return () => clearTimeout(timer);
  }, [pending, usePendingOrder]);

  useLayoutEffect(() => {
    if (!settle) return;
    const { drag: { nodes, node, horizontal }, releaseRects } = settle;
    const clear = () => setSettle(current => current === settle ? null : current);
    if (releaseRects) {
      // The reordered DOM now occupies the destination slots. Invert every tab that still needs to glide.
      nodes.forEach(tab => { tab.style.transition = 'none'; tab.style.transform = ''; });
      let inverted = false;
      for (const tab of nodes) {
        const before = releaseRects.get(tab);
        if (!before) continue;
        const after = tab.getBoundingClientRect();
        const delta = horizontal ? before.left - after.left : before.top - after.top;
        if (Math.abs(delta) > 0.5) {
          tab.style.transform = translate(horizontal, delta);
          inverted = true;
        }
      }
      if (inverted) void node.getBoundingClientRect();
      nodes.forEach(tab => { tab.style.transition = ''; });
    } else {
      // Flush the settling class before clearing the drag transforms.
      void node.getBoundingClientRect();
    }
    nodes.forEach(tab => { tab.style.transform = ''; });

    const moving = new Set(nodes.filter(tab => transformTransitions(tab).length > 0));
    if (moving.size === 0) {
      clear();
      return;
    }
    const end = (event: TransitionEvent) => {
      if (event.propertyName === 'transform' && moving.delete(event.currentTarget as HTMLElement) && moving.size === 0) clear();
    };
    for (const tab of moving) tab.addEventListener('transitionend', end);
    const timer = setTimeout(clear, 220);
    return () => {
      clearTimeout(timer);
      for (const tab of nodes) tab.removeEventListener('transitionend', end);
    };
  }, [settle]);
  useLayoutEffect(() => {
    const el = tablist.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => { if (state.tabLayout === 'top' && el.scrollWidth > el.clientWidth) { el.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY; e.preventDefault(); } };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [state.tabLayout]);
  const ordered = usePendingOrder
    ? pending.order.map(tab => state.tabs.find(current => current.id === tab.id)!)
    : state.tabs;
  useLayoutEffect(() => {
    const d = drag.current;
    if (!d) return;
    if (d.horizontal !== (state.tabLayout === 'top') || !sameSlots(d.tabs, ordered)) finish(false, false);
    else paint(false);
  });
  useLayoutEffect(() => {
    if (!drag.current && !settle) tablist.current?.querySelector<HTMLElement>('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [state.active, state.tabLayout]);
  const open = new Set(state.tabs.map((t) => t.id));
  const leaving = list.current.filter((item) => !open.has(item.tab.id)).map((item) => ({ ...item, leaving: true }));
  // Keep departing nodes at their previous positions while their exit animation runs.
  const next: DisplayTab[] = ordered.map((tab) => ({ tab, leaving: false }));
  for (const item of leaving) {
    const index = list.current.findIndex((old) => old.tab.id === item.tab.id);
    next.splice(Math.min(index, next.length), 0, item);
  }
  list.current = next;
  const lastPinned = ordered.filter((tab) => tab.pinned).at(-1)?.id;
  return <div id="tabs" onContextMenu={e => { if ((e.target as HTMLElement).closest('.tab, button')) return; e.preventDefault(); void cave.openTabStripMenu({ x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}>
    <div id="tablist" ref={tablist} role="tablist" aria-label={t('tabs')} aria-orientation={state.tabLayout === 'top' ? 'horizontal' : 'vertical'} onKeyDown={tabKeys} class={settle ? 'settling' : draggingId !== null ? 'reordering' : ''}
      onPointerDown={startDrag} onPointerMove={moveDrag}
      onPointerUp={e => {
        if (drag.current?.pointer !== e.pointerId) return;
        moveDrag(e);
        paint(false);
        finish(true);
      }}
      onPointerCancel={e => { if (drag.current?.pointer === e.pointerId) finish(false); }}
      onLostPointerCapture={e => { if (drag.current?.pointer === e.pointerId) finish(false); }}
      onClickCapture={e => { if (suppressClick.current) { e.preventDefault(); e.stopPropagation(); } }}
      onContextMenuCapture={e => { if (suppressClick.current) { e.preventDefault(); e.stopPropagation(); } }}>
      {next.map(({ tab, leaving }) => <Tab key={tab.id} tab={tab} active={tab.id === state.active} lastPinned={tab.id === lastPinned && ordered.length > 1} leaving={leaving}
        dragging={tab.id === draggingId} settling={tab.id === settle?.drag.id} canScroll={() => !drag.current && !settle}
        remove={() => {
          list.current = list.current.filter((item) => item.tab.id !== tab.id);
          update((n) => n + 1);
        }} />)}
    </div>
    <button id="new-tab" class="icon-btn" title={t('newTabTooltip', { shortcut: platformClass === 'mac' ? '⌘T' : 'Ctrl+T' })} onClick={() => cave.run('tab.new')}><Icon name="plus" /><span class="label">{t('newTab')}</span></button>
  </div>;
}
const Favicon = ({ tab }: { tab: TabState }) => <span class="fav">{tab.kind === 'web' && tab.favicon ? <img src={tab.favicon} alt="" /> : <Icon name={internalPage(tab.kind)?.icon ?? 'globe'} />}{tab.kind === 'web' && tab.loading && <Icon name="loader-circle" className="spin" />}</span>;
function Tab({ tab, active, lastPinned, leaving, dragging, settling, canScroll, remove }: { tab: TabState; active: boolean; lastPinned: boolean; leaving: boolean; dragging: boolean; settling: boolean; canScroll: () => boolean; remove: () => void }) {
  const [entering, setEntering] = useState(true);
  return <div data-tab-id={tab.id} class={`tab${tab.pinned ? ' pinned' : ''}${lastPinned ? ' last-pinned' : ''}${entering ? ' entering' : ''}${active ? ' active' : ''}${leaving ? ' leaving' : ''}${dragging ? ' dragging' : ''}${settling ? ' settling' : ''}`} role="tab" tabIndex={active ? 0 : -1} aria-selected={active} title={tab.title} aria-label={[tab.title, tab.pinned && t('tab_pinned'), tab.muted && t('tab_muted')].filter(Boolean).join(', ')}
    onContextMenu={(e) => { e.preventDefault(); if (!leaving) void cave.openTabMenu(tab.id, { x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}
    onKeyDown={(e) => { if (!leaving && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); const x = Math.max(0, r.x), y = Math.max(0, r.y); void cave.openTabMenu(tab.id, { x, y, width: Math.max(0, Math.min(innerWidth, r.right) - x), height: Math.max(0, Math.min(innerHeight, r.bottom) - y) }); }
      else if (!leaving && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); cave.activate(tab.id); } }}
    onAnimationEnd={(e) => { if (e.target !== e.currentTarget) return; if (leaving) remove(); else { setEntering(false); if (active && canScroll()) e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } }}
    onClick={() => cave.activate(tab.id)} onAuxClick={(e) => { if (e.button === 1) cave.closeTab(tab.id); }}>
    <Favicon tab={tab} />
    <span class="title">{tab.title}</span>{(tab.audible || tab.muted) && <button class="audio" tabIndex={-1} title={t(tab.muted ? 'tab_unmute' : 'tab_mute')} aria-label={t(tab.muted ? 'tab_unmute' : 'tab_mute')} onClick={(e) => { e.stopPropagation(); void cave.setTabMuted(tab.id, !tab.muted); }}><Icon name={tab.muted ? 'volume-x' : 'volume-2'} /></button>}{tab.pinned && <button class="unpin" tabIndex={-1} title={t('tab_unpin')} aria-label={t('tab_unpin')} onClick={(e) => { e.stopPropagation(); void cave.pinTab(tab.id, false); }}><Icon name="pin" /></button>}<button class="close" tabIndex={-1} title={t('command_tab_close')} aria-label={t('command_tab_close')} onClick={(e) => { e.stopPropagation(); cave.closeTab(tab.id); }}><Icon name="x" /></button>
  </div>;
}
/** What stays of a hidden sidebar: each tab's icon in the column the sidebar has it in, and a plus. The icon of the tab in front unfolds the sidebar. */
function Rail({ state, inert }: { state: ShellState; inert: boolean }) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { list.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' }); }, [state.active, inert]);
  return <div id="rail" inert={inert}>
    <div id="rail-list" ref={list} role="tablist" aria-label={t('tabs')} aria-orientation="vertical" onKeyDown={tabKeys}>{state.tabs.map((tab) => <button key={tab.id} data-tab-id={tab.id} type="button" role="tab" tabIndex={tab.id === state.active ? 0 : -1} aria-selected={tab.id === state.active} title={tab.title} aria-label={tab.title}
      class={`rail-tab${tab.id === state.active ? ' active' : ''}`} onClick={() => { if (tab.id === state.active) void cave.run('address.focus'); else void cave.activate(tab.id); }} onAuxClick={(e) => { if (e.button === 1) void cave.closeTab(tab.id); }}
      onContextMenu={(e) => { e.preventDefault(); void cave.openTabMenu(tab.id, { x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}><Favicon tab={tab} />{(tab.audible || tab.muted) && <span class="rail-audio"><Icon name={tab.muted ? 'volume-x' : 'volume-2'} /></span>}</button>)}</div>
    <button type="button" class="rail-tab" title={t('newTabTooltip', { shortcut: platformClass === 'mac' ? '⌘T' : 'Ctrl+T' })} aria-label={t('newTab')} onClick={() => cave.run('tab.new')}><Icon name="plus" /></button>
  </div>;
}
/** The sidebar's edge. The drag follows the pointer exactly and is saved once, at its end; let go far to the left it hides the sidebar. */
function SideResize({ width, preview }: { width: number; preview: (width: number | null) => void }) {
  const drag = useRef<{ offset: number; x: number; frame: number } | null>(null);
  const release = () => {
    const d = drag.current;
    drag.current = null;
    if (d) { cancelAnimationFrame(d.frame); document.body.classList.remove('letting-go'); }
    return d;
  };
  // The layout can change under a drag, from another window: the edge is gone then, and no release will come.
  useEffect(() => () => { if (release()) { preview(null); void cave.setSidebarWidth(null, false); } }, []);
  const end = (e: PointerEvent, commit: boolean) => {
    const d = release();
    if (!d) return;
    const to = e.clientX - d.offset, hide = commit && to < COLLAPSE_SIDEBAR;
    void Promise.resolve(cave.setSidebarWidth(!commit || hide ? null : to, commit)).then(() => preview(null));
    if (hide && !document.body.classList.contains('collapsed')) void cave.run('window.hideChrome');
  };
  return <div id="side-resize"
    onPointerDown={e => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current = { offset: e.clientX - width, x: e.clientX, frame: 0 }; }}
    onPointerMove={e => {
      const d = drag.current;
      if (!d) return;
      d.x = e.clientX;
      d.frame ||= requestAnimationFrame(() => {
        d.frame = 0;
        const to = d.x - d.offset;
        document.body.classList.toggle('letting-go', to < COLLAPSE_SIDEBAR);
        preview(to);
        void cave.setSidebarWidth(to, false);
      });
    }}
    onPointerUp={e => end(e, true)} onPointerCancel={e => end(e, false)} onLostPointerCapture={e => end(e, false)}
    onDblClick={() => cave.setSidebarWidth(METRICS.side, true)} />;
}
function App() {
  const [state, setState] = useState<ShellState | null>(null);
  const previous = useRef<ShellState | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const address = useRef<HTMLInputElement>(null);
  const findBox = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const findCount = useRef<HTMLSpanElement>(null);
  const [findText, setFindText] = useState('');
  const editing = useRef(false);
  const session = useRef<string | null>(null);
  const sequence = useRef(0);
  const queryVersion = useRef(0);
  const results = useRef<import('../shared/ipc.ts').AddressSuggestion[]>([]);
  const selected = useRef(-1);
  const composing = useRef(false);
  const addressMenuOpen = useRef(false);
  const mayComplete = useRef(false);
  const query = async (text: string) => {
    const version = ++queryVersion.current;
    const token = session.current;
    if (!token) return;
    const n = ++sequence.current; results.current = []; selected.current = -1;
    const result = await cave.suggestAddress(token, n, text);
    if (version !== queryVersion.current || token !== session.current || composing.current || address.current?.value !== text) return;
    results.current = result.items; selected.current = -1;
    const el = address.current;
    if (mayComplete.current && el && el.selectionStart === text.length && el.selectionEnd === text.length) {
      const completed = completion(text, result.items);
      if (completed) { el.value = completed; el.setSelectionRange(text.length, completed.length); }
    }
  };
  const [, refreshAddress] = useState(0);
  useLayoutEffect(() => {
    const receive = (s: ShellState) => {
      setLocale(s.locale); document.documentElement.lang = s.locale === 'zh' ? 'zh-CN' : 'en';
      if (!editing.current && s.focus === 'page' && previous.current?.focus !== 'page') (document.activeElement as HTMLElement | null)?.blur();
      if (addressMenuOpen.current && previous.current?.surface?.name === 'contextMenu' && s.surface?.name !== 'contextMenu' && s.focus !== 'chrome') { addressMenuOpen.current = false; editing.current = false; }
      document.body.classList.toggle('fullscreen', s.fullscreen);
      const body = document.body.classList, before = previous.current;
      const collapsed = s.chromeHidden && s.setup.step === 'normal';
      body.toggle('collapsed', collapsed);
      body.toggle('inactive', !s.windowFocused);
      if (s.material) document.body.dataset.material = ''; else delete document.body.dataset.material;
      // Only the user's own showing and hiding travels; a new window, the end of setup, another layout and fullscreen are simply there.
      const still = !before || before.setup.step !== s.setup.step || before.tabLayout !== s.tabLayout || before.fullscreen !== s.fullscreen || matchMedia('(prefers-reduced-motion: reduce)').matches;
      slide.to(collapsed && !s.unfolded ? 0 : 1, collapsed ? 0 : 1, still);
      previous.current = s;
      setState(s);
    };
    cave.on('state', receive);
    cave.on('addressResults', r => { if (r.session === session.current && r.sequence === sequence.current) { selected.current = r.active; refreshAddress(n => n + 1); } });
    cave.on('focusAddress', () => { address.current?.focus(); });
    cave.on('cancelAddressEdit', () => { addressMenuOpen.current = false; if (editing.current) address.current?.blur(); });
    cave.on('openFind', () => { if (findBox.current && findInput.current) { findBox.current.hidden = false; findInput.current.focus(); findInput.current.select(); } });
    cave.on('resetFind', ({ keepText }) => {
      if (findBox.current) findBox.current.hidden = true;
      if (findCount.current) findCount.current.textContent = '';
      if (!keepText) {
        if (findInput.current) findInput.current.value = '';
        setFindText('');
      }
    });
    cave.on('found', (r) => { if (r.tabId === previous.current?.active && findCount.current && findInput.current?.value === r.query && !findBox.current?.hidden) findCount.current.textContent = t('findCount', { active: r.active, total: r.total }); });
    void cave.getState().then(receive);
    const pointer = (e: PointerEvent) => { if (editing.current && !(e.target as Element).closest('#address-form')) address.current?.blur(); };
    document.addEventListener('pointerdown', pointer, true);
    // Unfolded, the chrome lies over the whole page. A press or a turn of the wheel beside it is meant for the page and folds it up.
    const beside = (e: MouseEvent) => {
      const ground = document.getElementById('ground')!.getBoundingClientRect();
      if (previous.current?.unfolded && !(e.target as Element).closest('button, #side-resize') && (e.clientX >= ground.right || e.clientY >= ground.bottom)) void cave.foldChrome();
    };
    document.addEventListener('pointerdown', beside); document.addEventListener('wheel', beside, { passive: true });
    const observer = new ResizeObserver(() => { if (slide.moving) return; fitAddress(); reportAnchors(); }); observer.observe(document.body); observer.observe(document.getElementById('address-form')!);
    addEventListener('resize', reportAnchors);
    return () => { document.removeEventListener('pointerdown', pointer, true); document.removeEventListener('pointerdown', beside); document.removeEventListener('wheel', beside); observer.disconnect(); removeEventListener('resize', reportAnchors); };
  }, []);
  const now = useMinute();
  const active = state?.tabs.find((t) => t.id === state.active);
  const internal = internalPage(active?.kind);
  // The star answers the act of adding a bookmark, not the arrival at a page that has one.
  const starred = useRef({ url: '', bookmarked: false });
  const added = !!state && starred.current.url === active?.url && !starred.current.bookmarked && state.bookmarked;
  useLayoutEffect(() => { starred.current = { url: active?.url ?? '', bookmarked: !!state?.bookmarked }; }, [active?.url, state?.bookmarked]);
  useLayoutEffect(() => {
    if (!state) return;
    document.documentElement.style.setProperty('--side', `${sidebarWidth(dragWidth ?? state.sidebarWidth)}px`);
    document.body.classList.toggle('top', state.tabLayout === 'top');
    document.body.classList.toggle('side', state.tabLayout === 'side');
    document.body.classList.toggle('covered', !!state.surface);
    document.documentElement.style.setProperty('--traffic-light-x', `${state.trafficLightPosition?.x ?? 0}px`);
    if (!editing.current && address.current) address.current.value = internal ? '' : addressDisplay(active?.url ?? '').full;
    fitAddress();
    reportAnchors();
  });
  const stepFind = (forward: boolean) => {
    if (!findInput.current?.value) return;
    if (findCount.current) findCount.current.textContent = '';
    void cave.find(findInput.current.value, forward);
  };
  const value = active?.url ?? '';
  const display = addressDisplay(value);
  const collapsed = !!state && state.chromeHidden;
  const bandTitle = active?.title || display.domain || t('newTab');
  const toggleLabel = chromeLabel(collapsed, state?.tabLayout ?? 'top');
  const security = addressSecurity(active);
  const indicator = { https: ['globe', 'addressHttps'], http: ['triangle-alert', 'addressInsecure'], exception: ['shield-alert', 'addressException'], internal: ['settings', 'addressInternal'], unknown: ['info', 'addressUnknown'] } as const;
  const [indicatorIcon, indicatorLabel] = indicator[security];
  const st = state && status(state.gate);
  const unchecked = st === 'closed' && !['checkFailed', 'mismatch'].includes(gateReason(state!.gate));
  const label = state && st ? [state.currentProfile.name, STATUS_TITLE[st], state.gate.egress?.node].filter(Boolean).join(' · ') : undefined;
  const running = state?.downloads.filter((d) => d.state === 'progressing').length ?? 0;
  /** Downloads, environment and menu: in the toolbar or the sidebar's foot, and in the title band while those are hidden. */
  const tools = (band: boolean) => <>
    <button id={band ? undefined : 'downloads'} class="icon-btn downloads" title={t('downloads')} aria-label={t('downloads')} aria-expanded={state?.surface?.name === 'downloads'} data-anchor="downloads" hidden={!state?.downloads.length} onClick={() => cave.toggleSurface('downloads')}><Icon name="download" /><span class="download-count">{running || ''}</span></button>
    <button id={band ? 'band-status' : 'status'} class={`icon-btn status${st ? ` ${st}` : ''}${unchecked ? ' unchecked' : ''}${state?.surface?.name === 'status' ? ' on' : ''}`} title={label} aria-label={label} aria-expanded={state?.surface?.name === 'status'} data-anchor="status" onClick={() => cave.toggleSurface('status')}>
      <span class="status-mark"><Avatar name={state?.currentProfile.name ?? ''} accent={state?.currentProfile.accent} /><span class="dot">{st && STATUS_MARK[st] && !unchecked && <Icon name={STATUS_MARK[st]} />}</span></span>
      {band && st === 'closed' && <span class="status-word">{STATUS_TITLE.closed}</span>}
      {state?.showTime && <span class="status-time">{formatTime(now, state.timezone || undefined, state.clock24Hour)}</span>}
    </button>
    <button id={band ? 'band-menu' : 'menu-button'} class="icon-btn menu-button" title={t('menu')} aria-label={t('menu')} aria-haspopup="menu" aria-expanded={state?.surface?.name === 'menu'} data-anchor="menu" data-update-unseen={state?.updateMenuUnseen ? '' : undefined} onClick={() => cave.toggleSurface('menu')}><Icon name="ellipsis" /></button>
  </>;
  return <>
    <div id="drag-bar" class="drag" /><div id="drag-side" class="drag" /><div id="sheet" /><div id="ground" />
    {cave.platform === 'win32' && state?.tabLayout === 'side' && !state.fullscreen && <div id="app-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3.5C9.3 8 7.5 10.8 3.6 10.6C2.5 10.5 2.4 11.9 3.5 12C7 12.4 9.8 10.5 12 8.8C14.2 10.5 17 12.4 20.5 12C21.6 11.9 21.5 10.5 20.4 10.6C16.5 10.8 14.7 8 12 3.5Z" /><circle cx="12" cy="16" r="2.2" /></svg></div>}
    {state?.tabLayout === 'side' && <SideResize width={state.sidebarWidth} preview={setDragWidth} />}
    <nav id="nav">
      <button id="back" class="icon-btn" title={t('command_page_back')} disabled={!active?.canBack} onClick={() => cave.run('page.back')}><Icon name="arrow-left" /></button>
      <button id="forward" class="icon-btn" title={t('command_page_forward')} disabled={!active?.canForward} onClick={() => cave.run('page.forward')}><Icon name="arrow-right" /></button>
      <button id="reload" class="icon-btn" title={active?.loading ? t('stop') : t('command_page_reload')} disabled={active?.kind !== 'web'} onClick={() => cave.run(active?.loading ? 'page.stop' : 'page.reload')}><Icon name={active?.loading ? 'x' : 'rotate-cw'} /></button>
    </nav>
    <form id="address-form" data-anchor="suggestions" onSubmit={(e) => { e.preventDefault(); if (composing.current) return; if (!session.current) { const input = address.current!.value; editing.current = false; if (input.trim()) void cave.navigate(input); else void cave.focusPage(); address.current!.blur(); return; } const token = session.current; session.current = null; editing.current = false; if (selected.current >= 0 && results.current[selected.current]) void cave.chooseAddress(token, sequence.current, results.current[selected.current].id); else void cave.submitAddress(token, address.current!.value); address.current!.blur(); }}>
      <button type="button" id="site-icon" data-anchor="siteInfo" aria-label={t('siteInfo_title')} title={internal?.title() ?? t(indicatorLabel)} aria-expanded={state?.surface?.name === 'siteInfo'} onClick={() => cave.toggleSurface('siteInfo')}>{!editing.current && active?.kind === 'web' && !active.loading && active.favicon ? <img src={active.favicon} alt="" /> : <Icon name={internal?.icon ?? indicatorIcon} />}</button>
      <input ref={address} id="address" spellcheck={false} autocomplete="off" placeholder={t('addressPlaceholder')} class={!editing.current && (internal || value) ? 'viewing' : ''}
        role="combobox" aria-expanded={state?.surface?.name === 'suggestions'} aria-autocomplete="list"
        onContextMenu={e => { e.preventDefault(); addressMenuOpen.current = true; const { selectionStart, selectionEnd, value: text } = e.currentTarget; void cave.openAddressMenu({ x: e.clientX, y: e.clientY, width: 0, height: 0 }, { selection: selectionStart !== selectionEnd, text: text !== '' }); }}
        onFocus={() => { const returningFromMenu = addressMenuOpen.current; addressMenuOpen.current = false; editing.current = true; refreshAddress(n => n + 1); if (!returningFromMenu) address.current?.select(); const el = address.current; void cave.beginAddress().then(start => { if (!editing.current || address.current !== el) { void cave.cancelAddress(start.session, 'none'); return; } session.current = start.session; sequence.current = 0; results.current = []; selected.current = -1; if (el && el.value !== start.initial) void query(el.value); }); }}
        onBlur={e => { if (addressMenuOpen.current) return; e.currentTarget.setSelectionRange(0, 0); editing.current = false; refreshAddress(n => n + 1); const token = session.current; session.current = null; if (token) void cave.cancelAddress(token, 'none'); }}
        onBeforeInput={e => { const input = e.currentTarget; const event = e as InputEvent; mayComplete.current = !composing.current && event.inputType === 'insertText' && input.selectionStart === input.value.length && input.selectionEnd === input.value.length; }}
        onInput={e => { if (!composing.current) void query(e.currentTarget.value); }}
        onCompositionStart={() => { composing.current = true; mayComplete.current = false; queryVersion.current++; }}
        onCompositionEnd={e => { composing.current = false; void query(e.currentTarget.value); }}
        onKeyDown={e => {
          if (composing.current || e.isComposing) return;
          if (e.key === 'Backspace' || e.key === 'Delete') { mayComplete.current = false; queryVersion.current++; }
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && results.current.length) {
            e.preventDefault(); const count = results.current.length;
            selected.current = e.key === 'ArrowDown' ? (selected.current + 2) % (count + 1) - 1 : (selected.current + count + 1) % (count + 1) - 1;
            refreshAddress(n => n + 1);
            if (session.current) void cave.selectAddress(session.current, sequence.current, selected.current);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.currentTarget.value = internal ? '' : addressDisplay(active?.url ?? '').full; const token = session.current; session.current = null; editing.current = false; if (token) void cave.cancelAddress(token, 'page'); else void cave.focusPage(); e.currentTarget.blur();
          }
        }} />
      <span aria-live="polite" style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)">{selected.current >= 0 ? results.current[selected.current]?.title : ''}</span>
      <span id="address-view" aria-hidden="true">{!internal && display.sub && <span id="address-sub"><span class="address-sub-inner">{display.sub}</span></span>}<b id="address-domain">{internal ? internal.title() : display.domain}</b><span id="address-rest">{display.rest}</span></span>
      {state && state.zoom !== 100 && <button id="zoom-reset" type="button" title={t('zoomReset', { percent: state.zoom })} aria-label={t('zoomReset', { percent: state.zoom })} onClick={() => cave.run('zoom.reset')}>{state.zoom}%</button>}
      {canBookmarkTab(active) && <button id="bookmark" type="button" class={`icon-btn${state?.bookmarked ? ' bookmarked' : ''}${added ? ' added' : ''}`} title={t('command_bookmark_toggle')} aria-label={t('command_bookmark_toggle')} data-anchor="bookmarkEdit" onClick={() => cave.run('bookmark.toggle')}><Icon name="star" /></button>}
      {(state?.addressTooLong || state?.zoomError) && <span id="zoom-error" role="status">{t(state.addressTooLong ? 'addressTooLong' : 'zoomSaveFailed')}</span>}
    </form>
    <div id="tools">{tools(false)}</div>
    {state && <Tabs state={state} />}
    {state && <div id="band" class="drag" data-when={state.tabLayout === 'side' ? 'collapsed' : 'hidden'} inert={!collapsed || (state.unfolded && state.tabLayout === 'top')} onContextMenu={e => { if ((e.target as HTMLElement).closest('button')) return; e.preventDefault(); void cave.openTabStripMenu({ x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}>
      <div id="band-free"><button id="band-title" type="button" title={t('command_address_focus')} data-when="hidden" data-anchor="bookmarkEdit" onClick={() => cave.run('address.focus')}>{bandTitle}</button></div>{tools(true)}
    </div>}
    {/* After the band, by which it is placed while the chrome is hidden. */}
    <div id="find" ref={findBox} hidden onKeyDown={e => { if (e.key === 'Escape') void cave.closeFind(); }}><input id="find-input" ref={findInput} placeholder={t('findPlaceholder')} spellcheck={false}
      onKeyDown={(e) => { if (e.key === 'Enter') stepFind(!e.shiftKey); }}
      maxLength={4096} onInput={(e) => { setFindText(e.currentTarget.value); if (findCount.current) findCount.current.textContent = ''; if (e.currentTarget.value) cave.find(e.currentTarget.value, true); else cave.stopFind(); }} /><span id="find-count" ref={findCount} />
      <button id="find-previous" class="icon-btn" title={t('findPrevious')} aria-label={t('findPrevious')} disabled={!findText} onClick={() => stepFind(false)}><Icon name="chevron-up" /></button>
      <button id="find-next" class="icon-btn" title={t('findNext')} aria-label={t('findNext')} disabled={!findText} onClick={() => stepFind(true)}><Icon name="chevron-down" /></button>
      <button id="find-close" class="icon-btn" title={t('closeFind')} onClick={() => cave.closeFind()}><Icon name="x" /></button></div>
    {state?.tabLayout === 'side' && <Rail state={state} inert={!collapsed || state.unfolded} />}
    {/* Last, and so above everything: it is in the same place whatever is shown. */}
    {state && <button id="chrome-toggle" type="button" class="icon-btn" title={toggleLabel} aria-label={toggleLabel} aria-expanded={!collapsed}
      onClick={() => cave.run('window.hideChrome')}><Icon name={state.tabLayout === 'side' ? 'panel-left' : 'panel-top'} /></button>}
  </>;
}
render(<App />, document.body);
