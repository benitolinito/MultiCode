// Keeps a scroller at its newest content while content keeps arriving, and lets go as soon as the reader scrolls up.

/** A reader this close to the bottom, in pixels, is following along. */
const followDistance = 80;

export class BottomFollower {
  /** Held from the moment new content is due a scroll until that scroll lands. Position alone can't tell in between: the
   *  content has already grown, so a second update would take the gap for a reader who had scrolled away. */
  private following = false;
  private frame: number | undefined;

  constructor(private readonly box: HTMLElement, private readonly reducedMotion: { readonly matches: boolean }) {}

  /** Lets go when the reader scrolls up by wheel, touch, key or scrollbar. */
  installListeners(): void {
    const { box } = this;
    box.addEventListener("wheel", event => { if (event.deltaY < 0) this.release(); }, { passive: true });
    box.addEventListener("touchmove", () => this.release(), { passive: true });
    box.addEventListener("keydown", event => { if (["ArrowUp", "PageUp", "Home"].includes(event.key)) this.release(); });
    // Only a press on the scrollbar targets the scroller itself; one on its content is a click.
    box.addEventListener("pointerdown", event => { if (event.target === box) this.release(); });
  }

  /** Call before changing the content: whether the reader is following, which holds until the scroll lands or they scroll up. */
  hold(): boolean {
    this.following ||= this.bottom() - this.box.scrollTop < followDistance;
    return this.following;
  }

  /** Whether a held scroll is still wanted. */
  held(): boolean { return this.following; }

  /** Goes to the bottom, gliding when `smooth`. A glide under way carries on to wherever the bottom is by then. */
  scroll(smooth: boolean): void {
    if (this.frame !== undefined) return;
    if (!smooth || this.reducedMotion.matches || Math.abs(this.bottom() - this.box.scrollTop) < 1) { this.land(); return; }
    const start = this.box.scrollTop;
    const startedAt = performance.now();
    const duration = Math.min(240, Math.max(140, Math.abs(this.bottom() - start) * 0.45));
    const tick = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / duration);
      if (progress >= 1) { this.land(); return; }
      this.box.scrollTop = start + (this.bottom() - start) * (1 - Math.pow(1 - progress, 3));
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  /** Stops following, for a reader who scrolls up or a jump to somewhere else in the conversation. */
  release(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.following = false;
  }

  private land(): void {
    this.release();
    this.box.scrollTop = this.box.scrollHeight;
  }

  private bottom(): number { return Math.max(0, this.box.scrollHeight - this.box.clientHeight); }
}
