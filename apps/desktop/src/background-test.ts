// A native check runs the real window without taking the keyboard from the person at the
// computer (#688). With a test fixture, CIRCLE_WORKBENCH_BACKGROUND_TEST=1 keeps the window
// hidden: nothing the check or a second launch asks shows it, and on macOS the application
// may not become active either. Hidden windows present no frames on Linux and Windows, so
// checks there get a display of their own or run in front (apps/desktop/test/helpers/launch.mjs).

export type BackgroundTest = 'hidden';

export function backgroundTestMode(
  value: string | undefined,
  fixture: boolean,
): BackgroundTest | undefined {
  return fixture && value === '1' ? 'hidden' : undefined;
}

export interface PresentedWindow {
  show(): void;
  focus(): void;
}

/** Brings a window up unless a check keeps it hidden: `focus` is whether the person asked for it. */
export function presentWindow(
  window: PresentedWindow,
  mode: BackgroundTest | undefined,
  focus: boolean,
): void {
  if (mode === 'hidden') return;
  window.show();
  if (focus) window.focus();
}
