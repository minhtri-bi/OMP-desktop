const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.classList.contains("hidden") && el.offsetParent !== null,
  );
}

/**
 * Installs a keyboard focus trap for a modal or popover container:
 * - Traps Tab / Shift+Tab strictly within visible focusable descendants
 * - Invokes `onEscape` on Escape
 * Returns a cleanup callback that removes the listener.
 */
export function installModalFocusTrap(container: HTMLElement, onEscape: () => void): () => void {
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      onEscape();
      return;
    }
    if (ev.key !== "Tab") {
      return;
    }
    const focusables = getFocusableElements(container);
    if (focusables.length === 0) {
      ev.preventDefault();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement as HTMLElement | null;
    const inside = active !== null && container.contains(active);

    if (ev.shiftKey) {
      if (!inside || active === first) {
        ev.preventDefault();
        last.focus();
      }
    } else if (!inside || active === last) {
      ev.preventDefault();
      first.focus();
    }
  };

  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
  };
}
