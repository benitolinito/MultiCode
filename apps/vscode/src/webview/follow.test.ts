// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BottomFollower } from "./follow.js";

// happy-dom has no layout, so the box's sizes are the test's, clamped as a browser clamps them.
function scroller(scrollHeight = 1000, clientHeight = 400) {
  const box = document.createElement("div");
  const size = { scrollHeight };
  let top = scrollHeight - clientHeight;
  Object.defineProperties(box, {
    scrollHeight: { get: () => size.scrollHeight }, clientHeight: { get: () => clientHeight },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, size.scrollHeight - clientHeight)); } },
  });
  return { box, fromBottom: () => size.scrollHeight - clientHeight - box.scrollTop, grow: (by: number) => { size.scrollHeight += by; } };
}

function follow(box: HTMLElement, reducedMotion = false) {
  const follower = new BottomFollower(box, { matches: reducedMotion });
  follower.installListeners();
  return follower;
}

describe("BottomFollower", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** One update as the conversation renders it: hold, change the content, scroll on the next frame. */
  const update = (follower: BottomFollower, grow: () => void) => {
    const following = follower.hold();
    grow();
    requestAnimationFrame(() => { if (following && follower.held()) follower.scroll(true); });
    return following;
  };

  it.each([0, 16, 60, 120, 400])("stays with the newest message when updates come %i ms apart", (gap) => {
    const { box, fromBottom, grow } = scroller();
    const follower = follow(box);
    for (let i = 0; i < 6; i++) {
      expect(update(follower, () => grow(220))).toBe(true);
      vi.advanceTimersByTime(gap);
    }
    vi.advanceTimersByTime(500);
    expect(fromBottom()).toBe(0);
    expect(follower.held()).toBe(false);
  });

  it("lets go when the reader scrolls up during a glide, and stays let go", () => {
    const { box, grow } = scroller();
    const follower = follow(box);
    update(follower, () => grow(600));
    vi.advanceTimersByTime(60);
    box.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    box.scrollTop -= 120;
    const at = box.scrollTop;
    expect(update(follower, () => grow(220))).toBe(false);
    vi.advanceTimersByTime(500);
    expect(box.scrollTop).toBe(at);
  });

  it("keeps following through a scroll down or a click on a message", () => {
    const { box, fromBottom, grow } = scroller();
    const message = box.appendChild(document.createElement("p"));
    const follower = follow(box);
    update(follower, () => grow(600));
    vi.advanceTimersByTime(60);
    box.dispatchEvent(new WheelEvent("wheel", { deltaY: 120 }));
    message.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    vi.advanceTimersByTime(500);
    expect(fromBottom()).toBe(0);
  });

  it("leaves a reader further up where they are, and jumps at once with reduced motion", () => {
    const { box, fromBottom, grow } = scroller();
    const follower = follow(box, true);
    box.scrollTop = 100;
    expect(update(follower, () => grow(220))).toBe(false);
    vi.advanceTimersByTime(500);
    expect(box.scrollTop).toBe(100);
    box.scrollTop = 1e6;
    update(follower, () => grow(220));
    vi.advanceTimersByTime(16);
    expect(fromBottom()).toBe(0);
  });
});
