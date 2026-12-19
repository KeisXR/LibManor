import { useLayoutEffect, useRef } from "react";

/** Rows and chips own the resting accent. Only the moving accent lives in
 * the scroller, outside the individual items' clipping rectangles. */
export function RailIndicator({ horizontal = false }: { horizontal?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const motion = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const bar = ref.current;
    const nav = bar?.parentElement;
    if (!bar || !nav) return;
    const next = nav.querySelector<HTMLElement>(horizontal ? ".chip-bar-item.active" : '[aria-current="page"]');
    const last = previous.current;
    previous.current = next;
    if (next === last) return;

    // Sample the live transform before cancelling an interrupted transition.
    const from = motion.current ? bar : last;
    const canMove = next && from && nav.contains(from) && typeof bar.animate === "function"
      && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const start = canMove ? from.getBoundingClientRect() : null;
    motion.current?.cancel();
    motion.current = null;
    bar.hidden = true;
    if (!start || !next) return;

    const end = next.getBoundingClientRect();
    const bounds = nav.getBoundingClientRect();
    let frames: Keyframe[];
    if (horizontal) {
      if (!start.width || !end.width) return;
      const delta = start.left - end.left;
      if (Math.abs(delta) < 1 && Math.abs(start.width - end.width) < 1) return;
      bar.style.left = `${end.left - bounds.left + nav.scrollLeft}px`;
      bar.style.top = `${end.top - bounds.top + nav.scrollTop}px`;
      bar.style.width = `${end.width}px`;
      bar.style.height = `${end.height}px`;
      frames = [
        { transform: `translateX(${delta}px) scaleX(${start.width / end.width})` },
        { transform: "translateX(0) scaleX(1)" },
      ];
    } else {
      const center = end.top + end.height / 2;
      const delta = start.top + start.height / 2 - center;
      if (Math.abs(delta) < 1) return;
      bar.style.left = `${end.left - bounds.left}px`;
      bar.style.top = `${center - bounds.top + nav.scrollTop}px`;
      const stretch = 1 + Math.min(1.6, Math.abs(delta) / 48);
      frames = [
        { transform: `translateY(calc(-50% + ${delta}px))` },
        { transform: `translateY(calc(-50% + ${delta / 2}px)) scaleY(${stretch})` },
        { transform: "translateY(-50%)" },
      ];
    }
    bar.hidden = false;
    const animation = bar.animate(frames, { duration: 260, easing: "cubic-bezier(.25, .7, .25, 1)" });
    motion.current = animation;
    animation.onfinish = () => {
      if (motion.current !== animation) return;
      motion.current = null;
      bar.hidden = true;
    };
  });

  return <span ref={ref} hidden aria-hidden="true" className={horizontal ? "chip-indicator" : "rail-indicator"} />;
}
