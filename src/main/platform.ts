import type { TabLayout } from '../shared/ipc.ts';
import { captionHeight, trafficLights } from '../shared/layout.ts';

export const mac = process.platform === 'darwin';

export function titleBar(frame: string, symbol: string, layout: TabLayout): Electron.BaseWindowConstructorOptions {
  return mac
    ? { titleBarStyle: 'hiddenInset', trafficLightPosition: trafficLights(layout) }
    : { titleBarStyle: 'hidden', titleBarOverlay: { color: frame, symbolColor: symbol, height: captionHeight(layout) } };
}
