import { t } from '../../shared/i18n/index.ts';
import type { ShellState } from '../../shared/ipc.ts';
import { cave } from '../bridge.ts';
import { Surface } from '../ui/index.tsx';
import { Menu } from '../ui/menu.tsx';

export function ContextMenu({ state, open }: { state: ShellState; open: boolean }) {
  const menu = state.contextMenu;
  if (!menu || !state.surface) return null;
  const name = state.surface.name;
  const label = t(name === 'menu' ? 'menu' : menu.items.some(i => !('separator' in i) && i.id === 'tab.close') ? 'tabMenu' : 'pageMenu');
  const act = <T extends { id: string; enabled: boolean }>({ id, enabled, ...rest }: T) => ({ ...rest, disabled: !enabled, action: () => { void cave.contextAction(menu.token, id); } });
  return <Surface open={open} name={name} anchor={state.surface.anchor} label={label}>
    <Menu ariaLabel={label} items={menu.items.map(item => 'separator' in item ? item : { ...act(item), steps: item.steps?.map(act) })} onClose={() => { void cave.closeSurface(); }} />
  </Surface>;
}
