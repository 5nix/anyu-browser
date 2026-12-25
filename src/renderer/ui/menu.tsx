import { useEffect, useRef, useState } from 'preact/hooks';
import { displayKeys } from '../../shared/commands.ts';
import type { IconName } from '../icons.ts';
import { platformClass } from '../bridge.ts';
import { Icon } from './index.tsx';
import { nextEnabled, typeAhead } from './logic.ts';

/** A button inside a row: `label` is its name, `icon` or `text` what it shows. */
export type MenuStep = { label: string; icon?: IconName; text?: string; disabled: boolean; action: () => void };
export type MenuItem = { separator: true } | { label: string; icon?: IconName; shortcut?: string; disabled: boolean; action: () => void; steps?: MenuStep[] };
const separator = (item: MenuItem): item is { separator: true } => 'separator' in item;
const labelOf = (item: MenuItem) => separator(item) ? '' : item.label;
const NONE = [-1, 0] as const;

export function Menu({ items, onClose, ariaLabel }: { items: readonly MenuItem[]; onClose: () => void; ariaLabel: string }) {
  const disabled = items.map(i => separator(i) || i.disabled);
  /** The one lit button: its row, and its place in the row. Pointer and keyboard both move it. */
  const [active, setActive] = useState<readonly [number, number]>(NONE);
  const [row, step] = active;
  const menuRef = useRef<HTMLDivElement>(null);
  const typed = useRef(''); const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { menuRef.current?.focus(); return () => clearTimeout(timer.current); }, []);
  const steps = (i: number): readonly MenuStep[] => { const item = items[i]; return !item || separator(item) ? [] : item.steps ?? [item]; };
  const focus = (i: number, at: number, scroll = true) => {
    if (i < 0 || at < 0) return;
    const button = menuRef.current?.querySelector<HTMLElement>(`[data-at="${i}.${at}"]`);
    setActive([i, at]); button?.focus({ preventScroll: true });
    if (scroll) button?.scrollIntoView({ block: 'nearest' });
  };
  const rest = () => { if (row >= 0) { setActive(NONE); menuRef.current?.focus({ preventScroll: true }); } };
  const point = (i: number, at: number) => { if (steps(i)[at]?.disabled) rest(); else if (i !== row || at !== step) focus(i, at, false); };
  const invoke = (i: number, at: number) => { const target = steps(i)[at]; if (target && !target.disabled) target.action(); };
  const icons = items.some(i => !separator(i) && i.icon);
  // aria-disabled, not disabled: a zoom button that reaches its limit under the keyboard must not drop the focus.
  const button = (i: number, at: number, item: MenuStep) => ({
    type: 'button' as const, role: 'menuitem' as const, 'data-at': `${i}.${at}`, 'aria-disabled': item.disabled, tabIndex: i === row && at === step ? 0 : -1,
    'data-active': i === row && at === step ? '' : undefined, onPointerMove: () => point(i, at), onFocus: () => setActive([i, at]),
    onMouseDown: (e: MouseEvent) => { if (item.disabled) e.preventDefault(); }, onClick: () => invoke(i, at),
  });
  return <div ref={menuRef} class="ui-menu" role="menu" tabIndex={-1} aria-label={ariaLabel} onPointerLeave={rest} onKeyDown={e => {
    e.stopPropagation(); let index = -1;
    if (e.key === 'ArrowDown') index = nextEnabled(disabled, row, 1);
    else if (e.key === 'ArrowUp') index = nextEnabled(disabled, row < 0 ? 0 : row, -1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const next = step + (e.key === 'ArrowLeft' ? -1 : 1);
      if (steps(row)[next] && !steps(row)[next].disabled) focus(row, next);
      return;
    }
    else if (e.key === 'Home') index = nextEnabled(disabled, -1, 1);
    else if (e.key === 'End') index = nextEnabled(disabled, 0, -1);
    else if (e.key === 'Tab' || e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); invoke(row, step); return; }
    else if (!e.isComposing && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { typed.current += e.key; clearTimeout(timer.current); timer.current = setTimeout(() => { typed.current = ''; }, 700); index = typeAhead(items.map(labelOf), disabled, typed.current, row); }
    else return;
    e.preventDefault(); focus(index, steps(index).findIndex(s => !s.disabled));
  }}>{items.map((item, i) => {
    if (separator(item)) return <div role="separator" class="ui-menu-separator" onPointerMove={rest} />;
    const icon = icons && <span class="ui-menu-check">{item.icon && <Icon name={item.icon} />}</span>;
    if (item.steps) return <div class="ui-menu-row" role="group" aria-label={item.label} aria-disabled={item.disabled} onPointerMove={e => { if (!(e.target as Element).closest('button')) rest(); }}>
      {icon}<span class="ui-menu-label">{item.label}</span>
      <span class="ui-menu-steps">{item.steps.map((s, at) => <button {...button(i, at, s)} class={s.text ? 'text' : undefined} aria-label={s.label}>{s.icon ? <Icon name={s.icon} /> : s.text}</button>)}</span>
    </div>;
    return <button {...button(i, 0, item)}>{icon}<span class="ui-menu-label">{item.label}</span>{item.shortcut && <span class="ui-menu-shortcut">{displayKeys(item.shortcut, platformClass === 'mac')}</span>}</button>;
  })}</div>;
}
