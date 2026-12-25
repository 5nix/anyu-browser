/** Resting on the edge this long shows the hidden chrome; it goes this long after the pointer has left. */
export const PEEK_ENTER_MS = 120;
/** On the rail a little longer: most visits there are for one of its icons. */
export const PEEK_RAIL_MS = 260;
const PEEK_LEAVE_MS = 300;

/** When the hidden chrome floats over the page, and when it goes again. Knows reasons and time, not views. */
export class Peek {
  shown = false;
  private entering: ReturnType<typeof setTimeout> | null = null;
  private leaving: ReturnType<typeof setTimeout> | null = null;
  /** Shown on its own account until then. */
  private until = 0;

  private changed: () => void;
  private held: () => boolean;
  private pointerInside: () => boolean;

  /** `held`: something in the chrome is in use (an open card, the address, find, a pressed button). Its end calls leave(). */
  constructor(changed: () => void, held: () => boolean, pointerInside: () => boolean) {
    this.changed = changed;
    this.held = held;
    this.pointerInside = pointerInside;
  }

  enter(delay = 0): void {
    // Asked for by name, it stays at least until what asked has had time to take hold of it (the address takes the keyboard by way of the page).
    if (!delay) this.until = Math.max(this.until, Date.now() + 500);
    if (this.shown || (delay && this.entering)) return;
    this.cancelEnter();
    if (delay) this.entering = setTimeout(() => { this.entering = null; this.set(true); }, delay);
    else this.set(true);
  }

  cancelEnter(): void {
    if (this.entering) clearTimeout(this.entering);
    this.entering = null;
  }

  /** Shows the chrome for a while without the pointer. */
  hint(ms: number): void {
    this.until = Date.now() + ms;
    this.enter();
    this.leave();
  }

  /** Goes as soon as nothing keeps it. Safe to call on every pointer move: a departure already under way is not put off. */
  leave(): void {
    this.cancelEnter();
    if (!this.shown || this.leaving) return;
    this.leaving = setTimeout(() => {
      this.leaving = null;
      // Looks again instead of waiting for an event that may never come (a press swallowed by a drag region, a pointer that left through the window's edge).
      if (Date.now() < this.until || this.held() || this.pointerInside()) this.leave();
      else this.set(false);
    }, Math.max(PEEK_LEAVE_MS, this.until - Date.now()));
  }

  hide(): void { this.cancelEnter(); this.stopLeaving(); this.set(false); }

  /** Ends the peek without telling: the chrome is being shown, hidden or closed as a whole. */
  reset(): void { this.cancelEnter(); this.stopLeaving(); this.shown = false; this.until = 0; }

  private stopLeaving(): void {
    if (this.leaving) clearTimeout(this.leaving);
    this.leaving = null;
  }

  private set(shown: boolean): void {
    if (this.shown === shown) return;
    this.shown = shown;
    if (!shown) this.until = 0;
    this.changed();
    if (shown) this.leave();
  }
}
