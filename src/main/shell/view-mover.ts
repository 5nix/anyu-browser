import type { View } from 'electron';
import type { Rect } from '../../shared/ipc.ts';

/** Slack after a native animation: its last frame writes the old target once more. */
const SETTLE_MS = 30;

/**
 * The only way a page view gets its bounds. A plain setBounds during a native animation is undone when that
 * animation ends, so until then every new target has to be an animation of its own.
 */
export class ViewMover {
  private moves = new WeakMap<View, { target: string; until: number }>();

  place(view: View, rect: Rect, ms = 0): void {
    const target = `${rect.x} ${rect.y} ${rect.width} ${rect.height}`;
    const move = this.moves.get(view);
    if (move?.target === target) return;
    const now = Date.now();
    const duration = Math.max(ms, (move?.until ?? 0) - now);
    this.moves.set(view, { target, until: duration > 0 ? now + duration + SETTLE_MS : 0 });
    if (duration > 0) view.setBounds(rect, { animate: { duration, easing: 'ease-out' } });
    else view.setBounds(rect);
  }
}
