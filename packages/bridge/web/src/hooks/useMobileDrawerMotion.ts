import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isMobileViewport, prefersChatMotion } from "../lib/format.ts";
import {
  syncTranscriptScroll,
  updateMobileHeaderTitle,
} from "../lib/scroll_controller.ts";
import { useUiStore } from "../store/uiStore.ts";

/**
 * Phone session drawer: the drawer rests under the page, and opening it
 * shrinks the conversation into a card pushed to the right (responsive.css,
 * `html[data-drawer]`). `--drawer-p` is the open progress from 0 to 1.
 */

const DRAWER_GAP = 6;
const CLOSE_DISTANCE_RATIO = 0.35;
/** Leftward release speed, in px per ms, that closes regardless of distance. */
const CLOSE_VELOCITY = 0.45;
const DRAG_SLOP = 8;
const SETTLE_FALLBACK_MS = 460;
const DRAWER_VARS = [
  "--drawer-p",
  "--drawer-top",
  "--drawer-scroll-y",
  "--drawer-page-height",
  "--drawer-max-bleed-bottom",
];

function pageColumn(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".paper-col");
}

function sessionListScroller(
  sidebar: HTMLElement | null,
  target: EventTarget | null,
): HTMLElement | null {
  if (!sidebar || !(target instanceof Node)) return null;
  const list = sidebar.querySelector<HTMLElement>(".session-list");
  return list && list.contains(target) ? list : null;
}

function canScrollVertically(el: HTMLElement, stepY: number): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false;
  if (stepY > 0) return el.scrollTop > 0;
  if (stepY < 0) return el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  return true;
}

/**
 * Freeze the current viewport as the animated card. The drawer layers sit in
 * document coordinates at the viewport top (not position: fixed, which Safari
 * samples to tint its bars), and the transcript keeps its offset inside the
 * card. Keeping the page height on the shell stops scrollY from clamping.
 */
function measurePage(root: HTMLElement): void {
  const page = pageColumn();
  const shell = document.getElementById("app-shell");
  if (!page || !shell) return;
  const scroller = document.scrollingElement;
  const pageHeight = Math.max(
    scroller?.scrollHeight ?? 0,
    document.body?.scrollHeight ?? 0,
  );
  const drawerTop = Math.max(0, -shell.getBoundingClientRect().top);
  const drawerScrollY = Math.max(0, -page.getBoundingClientRect().top);
  const viewportHeight = window.innerHeight || scroller?.clientHeight || 0;
  const maxBleedBottom = Math.max(0, pageHeight - drawerTop - viewportHeight);
  root.style.setProperty("--drawer-top", `${drawerTop}px`);
  root.style.setProperty("--drawer-scroll-y", `${drawerScrollY}px`);
  root.style.setProperty("--drawer-page-height", `${pageHeight}px`);
  root.style.setProperty("--drawer-max-bleed-bottom", `${maxBleedBottom}px`);
}

function resetDrawer(root: HTMLElement): void {
  delete root.dataset.drawer;
  delete root.dataset.drawerOpen;
  delete root.dataset.drawerDrag;
  for (const name of DRAWER_VARS) root.style.removeProperty(name);
}

export interface MobileDrawerMotion {
  /** True from the start of opening until the closing motion settles. */
  active: boolean;
  /** True once for the click that follows a horizontal drag. */
  consumeDragClick: () => boolean;
}

export function useMobileDrawerMotion(
  open: boolean,
  setOpen: (open: boolean) => void,
  surfaces: {
    sidebar: RefObject<HTMLElement | null>;
    scrim: RefObject<HTMLElement | null>;
  },
): MobileDrawerMotion {
  const [active, setActive] = useState(false);
  const dragClickRef = useRef(false);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (open) {
      if (!isMobileViewport()) return;
      if (root.dataset.drawer === undefined) {
        measurePage(root);
        root.style.setProperty("--drawer-p", "0");
        root.dataset.drawer = "";
        // Flush the resting card and root background so opening animates cleanly.
        const page = pageColumn();
        if (page) void getComputedStyle(page).transform;
      }
      root.dataset.drawerOpen = "";
      root.style.setProperty("--drawer-p", "1");
      setActive(true);
      useUiStore.getState().setMobileDrawerActive(true);
      return;
    }
    if (root.dataset.drawer === undefined) return;
    delete root.dataset.drawerDrag;
    delete root.dataset.drawerOpen;
    root.style.setProperty("--drawer-p", "0");
    const page = pageColumn();
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      resetDrawer(root);
      setActive(false);
      useUiStore.getState().setMobileDrawerActive(false);
      // Restore following before the browser reports the layout restoration
      // as a user scroll and incorrectly unpins the transcript.
      syncTranscriptScroll();
      updateMobileHeaderTitle();
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === page && event.propertyName === "transform") settle();
    };
    page?.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(
      settle,
      prefersChatMotion() ? SETTLE_FALLBACK_MS : 0,
    );
    return () => {
      page?.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [open]);

  useEffect(
    () => () => {
      resetDrawer(document.documentElement);
      useUiStore.getState().setMobileDrawerActive(false);
    },
    [],
  );

  useEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    const nodes = [surfaces.sidebar.current, surfaces.scrim.current].filter(
      (node): node is HTMLElement => Boolean(node),
    );
    const travel = () =>
      (surfaces.sidebar.current?.getBoundingClientRect().width ?? 300) +
      DRAWER_GAP;
    let drag: {
      id: number;
      x: number;
      y: number;
      axis: "x" | "y" | null;
      lastX: number;
      lastY: number;
      lastT: number;
      velocity: number;
      list: HTMLElement | null;
      inEditable: boolean;
    } | null = null;

    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      const target = event.target as HTMLElement | null;
      drag =
        event.touches.length === 1 && touch
          ? {
              id: touch.identifier,
              x: touch.clientX,
              y: touch.clientY,
              axis: null,
              lastX: touch.clientX,
              lastY: touch.clientY,
              lastT: event.timeStamp,
              velocity: 0,
              list: sessionListScroller(surfaces.sidebar.current, event.target),
              inEditable: Boolean(target?.closest?.("input, textarea")),
            }
          : null;
    };
    const onMove = (event: TouchEvent) => {
      if (!drag) return;
      const current = drag;
      const touch = Array.from(event.touches).find(
        (t) => t.identifier === current.id,
      );
      if (!touch) return;
      const dx = touch.clientX - current.x;
      const dy = touch.clientY - current.y;
      const stepY = touch.clientY - current.lastY;
      if (current.axis === null) {
        if (Math.hypot(dx, dy) < DRAG_SLOP) {
          // Block vertical scroll-chaining at the list's edges without
          // locking html to overflow: hidden (which resets Safari's bars).
          if (
            current.list &&
            Math.abs(dy) > Math.abs(dx) &&
            !canScrollVertically(current.list, stepY) &&
            event.cancelable
          ) {
            event.preventDefault();
          }
          return;
        }
        current.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        if (current.axis === "x") root.dataset.drawerDrag = "";
      }
      if (current.axis === "y") {
        current.lastY = touch.clientY;
        const allowListScroll =
          current.list !== null && canScrollVertically(current.list, stepY);
        if (!allowListScroll && !current.inEditable && event.cancelable) {
          event.preventDefault();
        }
        return;
      }
      if (event.cancelable) event.preventDefault();
      const elapsed = event.timeStamp - current.lastT;
      if (elapsed > 0) {
        current.velocity = (touch.clientX - current.lastX) / elapsed;
      }
      current.lastX = touch.clientX;
      current.lastY = touch.clientY;
      current.lastT = event.timeStamp;
      const progress = Math.min(1, Math.max(0, 1 + Math.min(0, dx) / travel()));
      root.style.setProperty("--drawer-p", progress.toFixed(4));
    };
    const finish = (event: TouchEvent, cancelled: boolean) => {
      const current = drag;
      drag = null;
      if (!current || current.axis !== "x") return;
      dragClickRef.current = true;
      window.setTimeout(() => {
        dragClickRef.current = false;
      }, 400);
      delete root.dataset.drawerDrag;
      const touch = Array.from(event.changedTouches).find(
        (t) => t.identifier === current.id,
      );
      const dx = (touch?.clientX ?? current.lastX) - current.x;
      const shouldClose =
        !cancelled &&
        (-dx > travel() * CLOSE_DISTANCE_RATIO ||
          current.velocity < -CLOSE_VELOCITY);
      if (shouldClose) setOpen(false);
      else root.style.setProperty("--drawer-p", "1");
    };
    const onEnd = (event: TouchEvent) => finish(event, false);
    const onCancel = (event: TouchEvent) => finish(event, true);
    const onWheel = (event: WheelEvent) => {
      const list = sessionListScroller(surfaces.sidebar.current, event.target);
      if (!list || !canScrollVertically(list, -event.deltaY)) {
        if (event.cancelable) event.preventDefault();
      }
    };
    // Keep the drawer under the finger only while a width change has not
    // invalidated the measured card.
    const width = window.innerWidth;
    const onResize = () => {
      if (window.innerWidth !== width) setOpen(false);
    };

    for (const node of nodes) {
      node.addEventListener("touchstart", onStart, { passive: true });
      node.addEventListener("touchmove", onMove, { passive: false });
      node.addEventListener("touchend", onEnd, { passive: true });
      node.addEventListener("touchcancel", onCancel, { passive: true });
    }
    window.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("resize", onResize);
    return () => {
      for (const node of nodes) {
        node.removeEventListener("touchstart", onStart);
        node.removeEventListener("touchmove", onMove);
        node.removeEventListener("touchend", onEnd);
        node.removeEventListener("touchcancel", onCancel);
      }
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("resize", onResize);
      delete root.dataset.drawerDrag;
    };
  }, [active, setOpen, surfaces.sidebar, surfaces.scrim]);

  return {
    active,
    consumeDragClick: () => {
      const dragged = dragClickRef.current;
      dragClickRef.current = false;
      return dragged;
    },
  };
}
