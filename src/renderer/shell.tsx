import { gateReason } from '../shared/gate-conditions.ts';
import { render } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Rect, ShellState, SurfaceName, TabState } from '../shared/ipc.ts';
import { formatTime, setLocale, t } from '../shared/i18n/index.ts';
import { LIGHTS_WIDTH, METRICS } from '../shared/layout.ts';
import { canBookmarkTab } from '../shared/url.ts';
import { cave } from './bridge.ts';
import { STATUS_TITLE, status } from './gate.ts';
import { Icon } from './ui/index.tsx';
import { addressDisplay } from '../shared/address-display.ts';
import { addressSecurity } from './address-display.ts';
import { completion } from './address-completion.ts';
import { useMinute } from './clock.ts';
import { Avatar } from './avatar.tsx';

document.body.classList.add(cave.platform === 'darwin' ? 'mac' : 'win');
for (const [name, px] of Object.entries({ strip: METRICS.strip, 'compact-bar': METRICS.compactBar, tab: METRICS.tab, toolbar: METRICS.toolbar, button: METRICS.button, caption: METRICS.caption, 'side-top': METRICS.sideTop, side: METRICS.side, gap: METRICS.gap, lights: LIGHTS_WIDTH }))
  document.documentElement.style.setProperty(`--${name}`, `${px}px`);

const STATUS_MARK: Record<string, string | undefined> = { open: 'check', closed: 'x', paused: 'pause' };
let reported = '';
function reportAnchors() {
  const anchors: Partial<Record<SurfaceName, Rect>> = {};
  const { classList } = document.body;
  const selector = classList.contains('chrome-compact') ? '#compact-bar [data-anchor]' : '[data-anchor]';
  const visible = classList.contains('chrome-edge') ? [] : document.querySelectorAll<HTMLElement>(selector);
  for (const el of visible) {
    const r = el.getBoundingClientRect();
    anchors[el.dataset.anchor as SurfaceName] = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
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
    const sync = () => {
      const top = state.tabLayout === 'top';
      el.parentElement?.classList.toggle('overflowing', top ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight);
      el.classList.toggle('more-above', top ? el.scrollLeft > 0 : el.scrollTop > 0);
      el.classList.toggle('more-below', top ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    };
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    const wheel = (e: WheelEvent) => { if (state.tabLayout === 'top' && el.scrollWidth > el.clientWidth) { el.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY; e.preventDefault(); } };
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('scroll', sync);
    sync();
    return () => { observer.disconnect(); el.removeEventListener('scroll', sync); el.removeEventListener('wheel', wheel); };
  });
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
  return <div id="tabs" onContextMenu={e => { if ((e.target as HTMLElement).closest('.tab, button')) return; e.preventDefault(); void cave.openTabStripMenu({ x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}>
    <div id="tablist" ref={tablist} role="tablist" class={settle ? 'settling' : draggingId !== null ? 'reordering' : ''}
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
      {next.map(({ tab, leaving }) => <Tab key={tab.id} tab={tab} active={tab.id === state.active} leaving={leaving}
        dragging={tab.id === draggingId} settling={tab.id === settle?.drag.id} canScroll={() => !drag.current && !settle}
        remove={() => {
          list.current = list.current.filter((item) => item.tab.id !== tab.id);
          update((n) => n + 1);
        }} />)}
    </div>
    <button id="new-tab" class="icon-btn" title={t('newTabTooltip')} onClick={() => cave.run('tab.new')}><Icon name="plus" /><span class="label">{t('newTab')}</span></button>
  </div>;
}
function Tab({ tab, active, leaving, dragging, settling, canScroll, remove }: { tab: TabState; active: boolean; leaving: boolean; dragging: boolean; settling: boolean; canScroll: () => boolean; remove: () => void }) {
  const [entering, setEntering] = useState(true);
  return <div data-tab-id={tab.id} class={`tab${tab.pinned ? ' pinned' : ''}${entering ? ' entering' : ''}${active ? ' active' : ''}${leaving ? ' leaving' : ''}${dragging ? ' dragging' : ''}${settling ? ' settling' : ''}`} role="tab" tabIndex={0} aria-selected={active} title={tab.title}
    onContextMenu={(e) => { e.preventDefault(); if (!leaving) void cave.openTabMenu(tab.id, { x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}
    onKeyDown={(e) => { if (!leaving && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); const x = Math.max(0, r.x), y = Math.max(0, r.y); void cave.openTabMenu(tab.id, { x, y, width: Math.max(0, Math.min(innerWidth, r.right) - x), height: Math.max(0, Math.min(innerHeight, r.bottom) - y) }); }
      else if (!leaving && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); cave.activate(tab.id); } }}
    onAnimationEnd={(e) => { if (e.target !== e.currentTarget) return; if (leaving) remove(); else { setEntering(false); if (active && canScroll()) e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } }}
    onClick={() => cave.activate(tab.id)} onAuxClick={(e) => { if (e.button === 1) cave.closeTab(tab.id); }}>
    <span class="fav">{tab.kind === 'web' && tab.loading ? <Icon name="loader-circle" className="spin" /> : tab.kind === 'web' && tab.favicon ? <img src={tab.favicon} alt="" /> : <Icon name={tab.kind === 'settings' ? 'settings' : tab.kind === 'history' ? 'history' : tab.kind === 'bookmarks' ? 'bookmark' : 'globe'} />}</span>
    <span class="title">{tab.title}</span>{(tab.audible || tab.muted) && <button class="audio" title={t(tab.muted ? 'tab_unmute' : 'tab_mute')} aria-label={t(tab.muted ? 'tab_unmute' : 'tab_mute')} onClick={(e) => { e.stopPropagation(); void cave.setTabMuted(tab.id, !tab.muted); }}><Icon name={tab.muted ? 'volume-x' : 'volume-2'} /></button>}<button class="close" title={t('command_tab_close')} onClick={(e) => { e.stopPropagation(); cave.closeTab(tab.id); }}><Icon name="x" /></button>
  </div>;
}
function App() {
  const [state, setState] = useState<ShellState | null>(null);
  const previous = useRef<ShellState | null>(null);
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
      document.body.classList.toggle('chrome-edge', s.fullscreen && s.chromeHidden && !s.chromeRevealed);
      document.body.classList.toggle('chrome-compact', !s.fullscreen && s.chromeHidden && !s.chromeRevealed);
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
    const observer = new ResizeObserver(reportAnchors); observer.observe(document.body);
    addEventListener('resize', reportAnchors);
    return () => { document.removeEventListener('pointerdown', pointer, true); observer.disconnect(); removeEventListener('resize', reportAnchors); };
  }, []);
  const now = useMinute();
  const active = state?.tabs.find((t) => t.id === state.active);
  useLayoutEffect(() => {
    if (!state) return;
    document.documentElement.style.setProperty('--side', `${state.sidebarWidth}px`);
    document.body.classList.toggle('top', state.tabLayout === 'top');
    document.body.classList.toggle('side', state.tabLayout === 'side');
    document.body.classList.toggle('covered', !!state.surface);
    document.documentElement.style.setProperty('--traffic-light-x', `${state.trafficLightPosition?.x ?? 0}px`);
    if (!editing.current && address.current) address.current.value = active?.kind === 'settings' ? '' : addressDisplay(active?.url ?? '').full;
    reportAnchors();
  });
  const stepFind = (forward: boolean) => {
    if (!findInput.current?.value) return;
    if (findCount.current) findCount.current.textContent = '';
    void cave.find(findInput.current.value, forward);
  };
  const value = active?.url ?? '';
  const display = addressDisplay(value);
  const settings = active?.kind === 'settings';
  const compact = !!state && !state.fullscreen && state.chromeHidden && !state.chromeRevealed;
  const compactTitle = settings ? t('caveSettings') : active?.title || display.domain || t('newTab');
  const security = addressSecurity(active);
  const indicator = { https: ['globe', 'addressHttps'], http: ['triangle-alert', 'addressInsecure'], exception: ['shield-alert', 'addressException'], internal: ['settings', 'addressInternal'], unknown: ['info', 'addressUnknown'] } as const;
  const [indicatorIcon, indicatorLabel] = indicator[security];
  const st = state && status(state.gate);
  const unchecked = st === 'closed' && !['checkFailed', 'mismatch'].includes(gateReason(state!.gate));
  const label = state && st ? [state.currentProfile.name, STATUS_TITLE[st], state.gate.egress?.node].filter(Boolean).join(' · ') : undefined;
  const running = state?.downloads.filter((d) => d.state === 'progressing').length ?? 0;
  return <>
    <div id="drag-bar" class="drag" /><div id="drag-side" class="drag" /><div id="sheet" />
    {cave.platform === 'win32' && state?.tabLayout === 'side' && !state.fullscreen && <div id="app-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3.5C9.3 8 7.5 10.8 3.6 10.6C2.5 10.5 2.4 11.9 3.5 12C7 12.4 9.8 10.5 12 8.8C14.2 10.5 17 12.4 20.5 12C21.6 11.9 21.5 10.5 20.4 10.6C16.5 10.8 14.7 8 12 3.5Z" /><circle cx="12" cy="16" r="2.2" /></svg></div>}
    {state?.tabLayout === 'side' && <div id="side-resize" onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); }} onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) void cave.setSidebarWidth(e.clientX); }} onDblClick={() => cave.setSidebarWidth(METRICS.side)} />}
    <nav id="nav">
      <button id="back" class="icon-btn" title={t('command_page_back')} disabled={!active?.canBack} onClick={() => cave.run('page.back')}><Icon name="arrow-left" /></button>
      <button id="forward" class="icon-btn" title={t('command_page_forward')} disabled={!active?.canForward} onClick={() => cave.run('page.forward')}><Icon name="arrow-right" /></button>
      <button id="reload" class="icon-btn" title={active?.loading ? t('stop') : t('command_page_reload')} disabled={active?.kind !== 'web'} onClick={() => cave.run(active?.loading ? 'page.stop' : 'page.reload')}><Icon name={active?.loading ? 'x' : 'rotate-cw'} /></button>
    </nav>
    <form id="address-form" data-anchor="suggestions" onSubmit={(e) => { e.preventDefault(); if (composing.current) return; if (!session.current) { const input = address.current!.value; editing.current = false; if (input.trim()) void cave.navigate(input); else void cave.focusPage(); address.current!.blur(); return; } const token = session.current; session.current = null; editing.current = false; if (selected.current >= 0 && results.current[selected.current]) void cave.chooseAddress(token, sequence.current, results.current[selected.current].id); else void cave.submitAddress(token, address.current!.value); address.current!.blur(); }}>
      <button type="button" id="site-icon" data-anchor="siteInfo" aria-label={t('siteInfo_title')} title={t(indicatorLabel)} aria-expanded={state?.surface?.name === 'siteInfo'} onClick={() => cave.toggleSurface('siteInfo')}>{!editing.current && active?.kind === 'web' && !active.loading && active.favicon ? <img src={active.favicon} alt="" /> : <Icon name={indicatorIcon} />}</button>
      <input ref={address} id="address" spellcheck={false} autocomplete="off" placeholder={t('addressPlaceholder')} class={!editing.current && (settings || value) ? 'viewing' : ''}
        role="combobox" aria-expanded={state?.surface?.name === 'suggestions'} aria-autocomplete="list"
        onContextMenu={e => { e.preventDefault(); addressMenuOpen.current = true; void cave.openAddressMenu({ x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}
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
            e.currentTarget.value = active?.kind === 'settings' ? '' : addressDisplay(active?.url ?? '').full; const token = session.current; session.current = null; editing.current = false; if (token) void cave.cancelAddress(token, 'page'); else void cave.focusPage(); e.currentTarget.blur();
          }
        }} />
      <span aria-live="polite" style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)">{selected.current >= 0 ? results.current[selected.current]?.title : ''}</span>
      <span id="address-view" aria-hidden="true">{!settings && display.sub && <span id="address-sub"><span class="address-sub-inner">{display.sub}</span></span>}<b id="address-domain">{settings ? t('caveSettings') : display.domain}</b><span id="address-rest">{display.rest}</span></span>
      {state && state.zoom !== 100 && <button id="zoom-reset" type="button" title={t('zoomReset', { percent: state.zoom })} aria-label={t('zoomReset', { percent: state.zoom })} onClick={() => cave.run('zoom.reset')}>{state.zoom}%</button>}
      {canBookmarkTab(active) && <button id="bookmark" type="button" class={`icon-btn${state?.bookmarked ? ' bookmarked' : ''}`} title={t('command_bookmark_toggle')} aria-label={t('command_bookmark_toggle')} data-anchor="bookmarkEdit" onClick={() => cave.run('bookmark.toggle')}><Icon name="star" /></button>}
      {(state?.addressTooLong || state?.zoomError) && <span id="zoom-error" role="status">{t(state.addressTooLong ? 'addressTooLong' : 'zoomSaveFailed')}</span>}
    </form>
    <div id="find" ref={findBox} hidden onKeyDown={e => { if (e.key === 'Escape') void cave.closeFind(); }}><input id="find-input" ref={findInput} placeholder={t('findPlaceholder')} spellcheck={false}
      onKeyDown={(e) => { if (e.key === 'Enter') stepFind(!e.shiftKey); }}
      maxLength={4096} onInput={(e) => { setFindText(e.currentTarget.value); if (findCount.current) findCount.current.textContent = ''; if (e.currentTarget.value) cave.find(e.currentTarget.value, true); else cave.stopFind(); }} /><span id="find-count" ref={findCount} />
      <button id="find-previous" class="icon-btn" title={t('findPrevious')} aria-label={t('findPrevious')} disabled={!findText} onClick={() => stepFind(false)}><Icon name="chevron-up" /></button>
      <button id="find-next" class="icon-btn" title={t('findNext')} aria-label={t('findNext')} disabled={!findText} onClick={() => stepFind(true)}><Icon name="chevron-down" /></button>
      <button id="find-close" class="icon-btn" title={t('closeFind')} onClick={() => cave.closeFind()}><Icon name="x" /></button></div>
    <div id="tools">
      <button id="downloads" class="icon-btn" title={t('downloads')} aria-label={t('downloads')} data-anchor="downloads" hidden={!state?.downloads.length} onClick={() => cave.toggleSurface('downloads')}><Icon name="download" /><span id="download-count">{running || ''}</span></button>
      <button id="status" class={`icon-btn${st ? ` ${st}` : ''}${unchecked ? ' unchecked' : ''}${state?.surface?.name === 'status' ? ' on' : ''}`} title={label} aria-label={label} data-anchor="status" onClick={() => cave.toggleSurface('status')}>
        <Avatar name={state?.currentProfile.name ?? ''} accent={state?.currentProfile.accent}><span class="dot">{st && STATUS_MARK[st] && !unchecked && <Icon name={STATUS_MARK[st]} />}</span></Avatar>
        {state?.showTime && <span class="status-time">{formatTime(now, state.timezone || undefined, state.clock24Hour)}</span>}
      </button>
      <button id="menu-button" class="icon-btn" title={t('menu')} aria-label={t('menu')} data-anchor="menu" data-update-unseen={state?.updateMenuUnseen ? '' : undefined} onClick={() => cave.toggleSurface('menu')}><Icon name="ellipsis" /></button>
    </div>
    {state && <Tabs state={state} />}
    {compact && <div id="compact-bar" class="drag" onContextMenu={e => { if ((e.target as HTMLElement).closest('button')) return; e.preventDefault(); void cave.openTabStripMenu({ x: e.clientX, y: e.clientY, width: 0, height: 0 }); }}>
      <span id="compact-title">{compactTitle}</span>
      <div id="compact-actions">
        <button id="compact-show-chrome" type="button" class="icon-btn" title={t('command_window_showChrome')} aria-label={t('command_window_showChrome')} onClick={() => cave.run('window.hideChrome')}><Icon name={state.tabLayout === 'side' ? 'panel-left' : 'panel-top'} /></button>
        <button id="compact-menu-button" type="button" class="icon-btn" title={t('menu')} aria-label={t('menu')} data-anchor="menu" data-update-unseen={state.updateMenuUnseen ? '' : undefined} onClick={() => cave.toggleSurface('menu')}><Icon name="ellipsis" /></button>
      </div>
    </div>}
  </>;
}
render(<App />, document.body);
