import type { TabLayout } from '../shared/ipc.ts';
import { captionHeight, trafficLights } from '../shared/layout.ts';

export const mac = process.platform === 'darwin';

/** The system material behind the frame. It is chosen when the window is made; whether it shows is decided by what is painted over it. */
export const frameMaterial: Electron.BaseWindowConstructorOptions | null = mac ? { vibrancy: 'sidebar', visualEffectState: 'followWindow' } : null;

export function titleBar(frame: string, symbol: string, layout: TabLayout): Electron.BaseWindowConstructorOptions {
  return mac
    ? { titleBarStyle: 'hiddenInset', trafficLightPosition: trafficLights(layout) }
    : { titleBarStyle: 'hidden', titleBarOverlay: { color: frame, symbolColor: symbol, height: captionHeight(layout) } };
}
