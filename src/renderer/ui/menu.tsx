import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from './index.tsx';
import { nextEnabled, typeAhead } from './logic.ts';

export type MenuItem = { separator: true } | { label: string; icon?: string; shortcut?: string; disabled: boolean; action: () => void };
const mac = /Mac/i.test(navigator.platform);
const separator = (item: MenuItem): item is { separator: true } => 'separator' in item;
const labelOf = (item: MenuItem) => separator(item) ? '' : item.label;
function shortcut(keys = ''): string {
  return keys.replaceAll('CmdOrCtrl', mac ? '⌘' : 'Ctrl').replaceAll('Cmd', '⌘').replaceAll('Alt', mac ? '⌥' : 'Alt').replaceAll('Shift', mac ? '⇧' : 'Shift').replaceAll('Ctrl', mac ? '⌃' : 'Ctrl').replaceAll(mac ? '+' : '\0', '');
}
export function Menu({ items, onClose, ariaLabel }: { items: readonly MenuItem[]; onClose: () => void; ariaLabel: string }) {
  const disabled = items.map(i => separator(i) || i.disabled);
  const [active, setActive] = useState(-1);
  const menuRef = useRef<HTMLDivElement>(null);
  const refs = useRef<(HTMLButtonElement | null)[]>([]); const typed = useRef(''); const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { menuRef.current?.focus(); return () => clearTimeout(timer.current); }, []);
  const focus = (i: number) => { if (i >= 0) { setActive(i); refs.current[i]?.focus(); refs.current[i]?.scrollIntoView({ block: 'nearest' }); } };
  const invoke = (i: number) => { const item = items[i]; if (!item || separator(item) || item.disabled) return; item.action(); };
  return <div ref={menuRef} class="ui-menu" role="menu" tabIndex={-1} aria-label={ariaLabel} onKeyDown={e => {
    e.stopPropagation(); let index = -1;
    if (e.key === 'ArrowDown') index = nextEnabled(disabled, active, 1);
    else if (e.key === 'ArrowUp') index = nextEnabled(disabled, active < 0 ? 0 : active, -1);
    else if (e.key === 'Home') index = nextEnabled(disabled, -1, 1);
    else if (e.key === 'End') index = nextEnabled(disabled, 0, -1);
    else if (e.key === 'Tab' || e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); invoke(active); return; }
    else if (!e.isComposing && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { typed.current += e.key; clearTimeout(timer.current); timer.current = setTimeout(() => { typed.current = ''; }, 700); index = typeAhead(items.map(labelOf), disabled, typed.current, active); }
    else return;
    e.preventDefault(); focus(index);
  }}>{items.map((item, i) => separator(item) ? <div role="separator" class="ui-menu-separator" /> : <button type="button" role="menuitem" disabled={item.disabled} tabIndex={i === active ? 0 : -1} ref={el => { refs.current[i] = el; }} onFocus={() => setActive(i)} onClick={() => invoke(i)}><span class="ui-menu-check">{item.icon && <Icon name={item.icon} />}</span><span>{item.label}</span><span class="ui-menu-shortcut">{shortcut(item.shortcut)}</span></button>)}</div>;
}
