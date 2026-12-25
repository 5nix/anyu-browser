/**
 * A critically damped spring: quick to start, soft to stop, never past its target. Turned round half way it keeps
 * its speed, so a change of mind bends the movement instead of breaking it.
 */
export class Spring {
  value: number;
  target: number;
  private velocity = 0;
  /** Angular frequency: 95% of the way after about 4.7 / omega seconds. */
  private omega: number;

  constructor(value: number, omega = 18) { this.value = this.target = value; this.omega = omega; }

  get moving(): boolean { return this.value !== this.target; }

  jump(to: number): void { this.value = this.target = to; this.velocity = 0; }

  step(seconds: number): void {
    const { omega } = this, x = this.value - this.target, c = this.velocity + omega * x, decay = Math.exp(-omega * seconds);
    this.value = this.target + (x + c * seconds) * decay;
    this.velocity = (this.velocity - omega * c * seconds) * decay;
    if (Math.abs(this.value - this.target) < .0015 && Math.abs(this.velocity) < .05) this.jump(this.target);
  }
}
