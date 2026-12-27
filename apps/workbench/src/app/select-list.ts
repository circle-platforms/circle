/**
 * Lets the wheel scroll the open list of a select inside a dialog. A dialog keeps the page behind
 * it still: it cancels each wheel event for which it finds no element that scrolls around the
 * target. The browser draws the list of a select itself, so the dialog finds none and the list
 * stood still, with what is below its edge out of reach. The event ends here instead, and the
 * browser scrolls the list as it does outside a dialog. Returns what undoes it.
 */
export function letSelectListsScroll(window: Window): () => void {
  const wheel = (event: WheelEvent): void => {
    if (event.target instanceof Element && event.target.closest('select:open'))
      event.stopPropagation();
  };
  window.addEventListener('wheel', wheel, { capture: true, passive: true });
  return () => window.removeEventListener('wheel', wheel, { capture: true });
}
