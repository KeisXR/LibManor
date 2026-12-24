import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RailIndicator } from "./RailIndicator";
import { horizontalWheelDelta, overflowEdges, revealScrollLeft } from "../scrollEdges";

const reducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A one-line strip of choices that stays at the top of the scrolling page (`.chip-bar`).
 * It scrolls sideways when the choices do not fit, converts vertical wheel into horizontal scroll,
 * and shows edge fades with `‹` / `›` buttons when items overflow (shared with `SettingsNav` via
 * `scrollEdges.ts`, see docs/design/README.md#チップ帯).
 *
 * Children are links or buttons with `.chip-bar-item`; the current one has `.active` and
 * `aria-current` or `aria-pressed`. An optional `.chip-bar-count` shows a count, `.chip-bar-sep` and
 * `.chip-bar-kicker` divide groups. `activeKey` changes when the current choice changes, and
 * the strip then scrolls sideways (never vertically) to keep that choice in view.
 */
export function ChipBar({
  label,
  activeKey,
  className,
  children,
}: {
  label: string;
  activeKey?: string | null;
  className?: string;
  children: ReactNode;
}) {
  const frame = typeof window !== "undefined" && window.__LIBMANOR_FRAME__;
  const trackRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  const updateEdges = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const next = overflowEdges(true, track);
    setEdges((current) => (current.start === next.start && current.end === next.end ? current : next));
  }, []);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    let frame = 0;
    const raf =
      typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame.bind(window)
        : (run: () => void) => window.setTimeout(run, 16);
    const schedule = () => {
      if (!frame) {
        frame = raf(() => {
          frame = 0;
          updateEdges();
        });
      }
    };
    track.addEventListener("scroll", updateEdges, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    observer?.observe(track);
    schedule();
    return () => {
      track.removeEventListener("scroll", updateEdges);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
      if (frame) {
        if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frame);
        else window.clearTimeout(frame);
      }
    };
  }, [updateEdges]);

  // 横にあふれた帯の上のホイールは、ページを縦に動かさず帯だけを横に動かす（SettingsNav と共通）。
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const onWheel = (event: WheelEvent) => {
      const delta = horizontalWheelDelta(event, track);
      if (delta === null) return;
      event.preventDefault();
      track.scrollLeft += delta;
    };
    track.addEventListener("wheel", onWheel, { passive: false });
    return () => track.removeEventListener("wheel", onWheel);
  }, []);

  // 選んでいる項目が変わったときだけ寄せる。描き直しのたびに寄せると、利用者が横へ送った位置が
  // 親の再描画で引き戻される。
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const active = track.querySelector<HTMLElement>(".chip-bar-item.active");
    if (active) {
      const left = active.offsetLeft;
      const goal = revealScrollLeft({ left, width: active.offsetWidth }, track, 36);
      if (goal !== null) {
        if (frame && !reducedMotion() && typeof track.scrollTo === "function") {
          track.scrollTo({ left: goal, behavior: "smooth" });
        } else {
          track.scrollLeft = goal;
        }
      }
    }
  }, [activeKey, frame]);

  // 項目の数や幅が変わると、帯の幅は同じでも端の印が変わる（ResizeObserver は帯の幅しか見ない）。
  // 描き直しのたびに測り直すだけで、位置は動かさない。
  useLayoutEffect(() => {
    updateEdges();
  });

  const page = (direction: 1 | -1) => {
    const track = trackRef.current;
    if (!track) return;
    const left = track.scrollLeft + direction * Math.max(80, track.clientWidth * 0.7);
    if (typeof track.scrollTo === "function") {
      track.scrollTo({ left, behavior: reducedMotion() ? "instant" : "smooth" });
    } else {
      track.scrollLeft = left;
    }
  };

  return (
    <nav
      className={className ? `chip-bar ${className}` : "chip-bar"}
      aria-label={label}
      data-more-start={edges.start ? "" : undefined}
      data-more-end={edges.end ? "" : undefined}
    >
      <div className="chip-bar-track" ref={trackRef}>
        <button
          className="chip-bar-more start"
          type="button"
          tabIndex={-1}
          aria-label="前の項目を表示"
          hidden={!edges.start}
          onClick={() => page(-1)}
        >
          <span aria-hidden="true">‹</span>
        </button>
        {children}
        {frame && <RailIndicator horizontal />}
        <button
          className="chip-bar-more end"
          type="button"
          tabIndex={-1}
          aria-label="続きの項目を表示"
          hidden={!edges.end}
          onClick={() => page(1)}
        >
          <span aria-hidden="true">›</span>
        </button>
      </div>
    </nav>
  );
}
