import type { Rect } from '../../shared/ipc.ts';

type Size = { width: number; height: number };

/** Distance between a card and its anchor, and the least distance to the window's edge. */
const GAP = 4, MARGIN = 8;

/**
 * Where a card goes, for every card and menu. There is deliberately no per-caller option.
 * A button's card starts at the button's leading edge and opens below it; where that does not fit it ends at
 * the trailing edge, or opens above. A pointer menu (an anchor without size) starts at the pointer by the same rule.
 */
export function place(anchor: Rect, size: Size, viewport: Size): { x: number; y: number } {
  const pointer = anchor.width === 0 && anchor.height === 0;
  const gap = pointer ? 0 : GAP, margin = pointer ? 0 : MARGIN;
  const axis = (start: number, end: number, length: number, room: number) => {
    const fits = (at: number) => at >= margin && at + length <= room - margin;
    const at = fits(start) ? start : fits(end) ? end : start;
    return Math.max(margin, Math.min(at, Math.max(margin, room - margin - length)));
  };
  return {
    x: axis(anchor.x, anchor.x + anchor.width - size.width, size.width, viewport.width),
    y: axis(anchor.y + anchor.height + gap, anchor.y - gap - size.height, size.height, viewport.height),
  };
}
