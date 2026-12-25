import type { View } from 'electron';
import type { Rect } from '../../shared/ipc.ts';

/** After a native animation: its last frame writes the old target once more. */
const SETTLE_MS = 40;

/**
 * The only way a page view gets its bounds. A plain setBounds during a native animation is undone when that animation
 * ends, so until then every new target is an animation of its own. And an animation does not run while the window is
 * covered or the screen locked, so each ends with a plain setBounds: where a view stands never depends on one having played.
 */
export class ViewMover {
  private moves = new Map<View, { rect: Rect; until: number; land: ReturnType<typeof setTimeout> | null }>();

  place(view: View, rect: Rect, ms = 0): void {
    const move = this.moves.get(view);
    if (move && move.rect.x === rect.x && move.rect.y === rect.y && move.rect.width === rect.width && move.rect.height === rect.height) return;
    const now = Date.now();
    const duration = Math.max(ms, (move?.until ?? 0) - now);
    if (move?.land) clearTimeout(move.land);
    if (duration <= 0) {
      this.moves.set(view, { rect, until: 0, land: null });
      view.setBounds(rect);
      return;
    }
    const land = setTimeout(() => { this.moves.set(view, { rect, until: 0, land: null }); view.setBounds(rect); }, duration + SETTLE_MS);
    this.moves.set(view, { rect, until: now + duration + SETTLE_MS, land });
    view.setBounds(rect, { animate: { duration, easing: 'ease-out' } });
  }

  /** The view is going away. */
  forget(view: View): void {
    const land = this.moves.get(view)?.land;
    if (land) clearTimeout(land);
    this.moves.delete(view);
  }

  dispose(): void { for (const view of [...this.moves.keys()]) this.forget(view); }
}
