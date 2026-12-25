import type { ComponentChildren } from 'preact';

export type ListItem = { id: string; content: ComponentChildren };
export function List({ items, onSelect, label, selected, onHover }: { items: readonly ListItem[]; onSelect: (id: string) => void; label: string; selected: number; onHover: (index: number) => void }) {
  return <div class="ui-list" role="listbox" aria-label={label}>{items.map((item, i) => <button type="button" role="option" aria-selected={i === selected} tabIndex={-1} onMouseDown={e => e.preventDefault()} onMouseEnter={() => onHover(i)} onClick={() => onSelect(item.id)}>{item.content}</button>)}</div>;
}
