// A native check runs the real window without taking the keyboard from the person at the
// computer (#688). CIRCLE_WORKBENCH_BACKGROUND_TEST says how, and only with a test fixture.
//   1         The window stays hidden. On macOS the application may not become active
//             either. Hidden windows present no frames on Linux and Windows.
//   inactive  The window is shown without taking focus, so it presents frames on every
//             system. For Windows, which has no display of its own for a check to use.

export type BackgroundTest = 'hidden' | 'inactive';

export function backgroundTestMode(
  value: string | undefined,
  fixture: boolean,
): BackgroundTest | undefined {
  if (!fixture) return undefined;
  if (value === '1') return 'hidden';
  if (value === 'inactive') return 'inactive';
  return undefined;
}

export interface PresentedWindow {
  show(): void;
  showInactive(): void;
  focus(): void;
}

/** Brings a window up as the mode says: `focus` is whether the person asked for it. */
export function presentWindow(
  window: PresentedWindow,
  mode: BackgroundTest | undefined,
  focus: boolean,
): void {
  if (mode === 'hidden') return;
  if (mode === 'inactive') {
    window.showInactive();
    return;
  }
  window.show();
  if (focus) window.focus();
}
