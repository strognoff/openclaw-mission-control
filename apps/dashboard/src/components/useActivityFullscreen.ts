"use client";

import { useEffect, useRef, useState } from "react";

type FullscreenMode = "none" | "native" | "overlay";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Expand the same live panel without mounting another board or stream. */
export function useActivityFullscreen() {
  const panelRef = useRef<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef(false);
  const [mode, setMode] = useState<FullscreenMode>("none");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const sync = () => {
      if (document.fullscreenElement === panelRef.current) setMode("native");
      else setMode((previous) => (previous === "native" ? "none" : previous));
    };
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  useEffect(() => {
    if (mode === "none") {
      if (restoreFocus.current) {
        restoreFocus.current = false;
        toggleRef.current?.focus({ preventScroll: true });
      }
      return;
    }

    const panel = panelRef.current;
    if (!panel) return;
    const previousBodyOverflow = document.body.style.overflow;
    const previousRootOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = "hidden";
    document.documentElement.style.overflow = "hidden";

    // Keep the expanded panel in its original React tree. Inert every sibling
    // outside its ancestor path, so the rest of the page is unavailable to
    // keyboard and accessibility users just as it is visually unavailable.
    const inerted: [HTMLElement, boolean][] = [];
    for (let current = panel; current.parentElement && current !== document.body; current = current.parentElement) {
      for (const sibling of Array.from(current.parentElement.children)) {
        if (sibling === current || !(sibling instanceof HTMLElement)) continue;
        inerted.push([sibling, sibling.inert]);
        sibling.inert = true;
      }
    }
    toggleRef.current?.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && mode === "overlay") {
        event.preventDefault();
        setMode("none");
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
        .filter((node) => node.tabIndex >= 0 && node.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !panel.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.body.style.overflow = previousBodyOverflow;
      document.documentElement.style.overflow = previousRootOverflow;
      for (const [node, previous] of inerted) node.inert = previous;
    };
  }, [mode]);

  async function toggleFullscreen() {
    if (pending) return;
    const panel = panelRef.current;
    if (!panel) return;
    if (mode === "overlay") {
      setMode("none");
      return;
    }
    if (mode === "native") {
      if (document.fullscreenElement === panel) {
        try {
          await document.exitFullscreen();
        } catch {
          // Keep the exit control available if the browser refuses exit.
          return;
        }
      }
      setMode("none");
      return;
    }

    restoreFocus.current = true;
    setPending(true);
    try {
      if (typeof panel.requestFullscreen === "function" && document.fullscreenEnabled !== false) {
        try {
          await panel.requestFullscreen();
          if (document.fullscreenElement === panel) {
            setMode("native");
            return;
          }
        } catch {
          // Browser policy, mobile Safari or a denied permission: expand
          // locally instead of losing the user's board or focus.
        }
      }
      setMode("overlay");
    } finally {
      setPending(false);
    }
  }

  return { panelRef, toggleRef, mode, pending, toggleFullscreen };
}
