// Clicking a terminal must take the keyboard before the next key, including a key
// that arrives while a click's render is still moving focus back to the composer.
// The claim lasts long enough for that render and no longer: a later click outside
// the terminal releases it, and so does the keyboard going to any other field (find,
// a dialog, a secret's field). Only keys that land in the composer are taken.
//
// A terminal made for the person (new, restarted, a service) takes the keyboard
// before it exists: its menu has gone, and nothing on screen has the focus yet. That
// hold lasts until the terminal is on screen, whatever order its creation event and
// the reply arrive in. Keys typed meanwhile wait, then go to the new terminal first.

import { claimedKeystrokes } from './terminal-input';

const CLAIM_MS = 600;
let until = 0;
let focusTerm: (() => void) | null = null;
let typeTerm: ((text: string) => void) | null = null;
let installed = false;
/** The terminal being made that owns the keyboard, until it is on screen. */
let waiting: { held: string } | null = null;

/** True while a click in the terminal, or a terminal being made, owns the keyboard. */
export function terminalKeyboardClaimed(): boolean {
  return waiting !== null || Date.now() < until;
}

function release(): void {
  until = 0;
  focusTerm = null;
  typeTerm = null;
  waiting = null;
}

function reclaim(): void {
  focusTerm?.();
}

function install(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('focusin', onFocusIn, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('beforeinput', onBefore, true);
  window.addEventListener('pointerdown', onPointer, true);
}

function onPointer(event: PointerEvent): void {
  if (!terminalKeyboardClaimed()) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest('.native-terminal-screen, .device-screen, .xterm')) return;
  release();
}

/** The message box, where a render may put the keyboard back after the click. */
function inComposer(target: EventTarget | null): target is Element {
  return (
    target instanceof Element &&
    !target.closest('.xterm, .device-screen, .native-terminal-screen') &&
    !!target.closest('.composer')
  );
}

/**
 * Where the keyboard is while a terminal is being made: nowhere (the menu item that had
 * it is gone), the message box, or a button of the terminal panel such as its +. Not a
 * field, a dialog or another terminal's screen: their keys are their own.
 */
function landsBeforeTerminal(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  if (target === document.body || target === document.documentElement)
    return true;
  return (
    (!!target.closest('.native-terminal') &&
      !target.closest(
        '.xterm, .device-screen, input, textarea, select, [contenteditable="true"], [role="dialog"]',
      )) ||
    inComposer(target)
  );
}

/** What a key types into a shell, as xterm would send it; nothing for other keys. */
function shellText(event: KeyboardEvent): string | undefined {
  if (event.ctrlKey || event.metaKey || event.altKey) return undefined;
  if (event.key.length === 1) return event.key;
  if (event.key === 'Enter') return '\r';
  if (event.key === 'Backspace') return '\x7f';
  if (event.key === 'Tab' && !event.shiftKey) return '\t';
  return undefined;
}

function onFocusIn(event: FocusEvent): void {
  if (!terminalKeyboardClaimed()) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest('.xterm, .device-screen, .native-terminal-screen')) return;
  if (waiting && landsBeforeTerminal(target)) return;
  // Another field took the keyboard on purpose: its keys are its own.
  if (!inComposer(target)) {
    release();
    return;
  }
  reclaim();
}

/**
 * A plain key that lands in the composer during the claim is typed into the terminal:
 * the composer is where a render puts the keyboard back, including for the first key
 * after the click. A key for any other field stays there. While a terminal is being
 * made, a key typed nowhere or on the terminal panel's buttons waits for it; Enter or
 * Space there must not open the + menu again.
 */
function onKey(event: KeyboardEvent): void {
  if (!terminalKeyboardClaimed() || event.isComposing) return;
  if (waiting) {
    if (!landsBeforeTerminal(event.target)) return;
    const text = shellText(event);
    if (text === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    claimedKeystrokes.mark(event);
    waiting.held += text;
    return;
  }
  if (!inComposer(event.target)) return;
  if (
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.key.length !== 1
  ) {
    reclaim();
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  claimedKeystrokes.mark(event);
  reclaim();
  typeTerm?.(event.key);
}

function onBefore(event: InputEvent): void {
  if (!terminalKeyboardClaimed()) return;
  if (!inComposer(event.target)) return;
  if (
    event.inputType !== 'insertText' &&
    event.inputType !== 'insertCompositionText'
  )
    return;
  event.preventDefault();
  event.stopPropagation();
}

/**
 * The pointer went down in a terminal. Focus it now, and keep the composer from
 * taking the keyboard back for a short while after the click.
 */
export function claimTerminalKeyboard(
  focus: () => void,
  type: (text: string) => void,
): void {
  waiting = null;
  until = Date.now() + CLAIM_MS;
  focusTerm = focus;
  typeTerm = type;
  install();
  focus();
  const tick = () => {
    if (!terminalKeyboardClaimed()) return;
    const active = document.activeElement;
    if (active instanceof Element && active.closest('.composer')) reclaim();
    requestAnimationFrame(tick);
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(tick);
}

export type NewTerminalKeyboard = {
  /**
   * The terminal is on screen. The keys typed for it go to it first, in order; then it
   * takes the keyboard as after a click, unless the hold ended meanwhile (a click
   * elsewhere, another field), when only the keys are handed on. True when it took
   * the keyboard.
   */
  land: (focus: () => void, type: (text: string) => void) => boolean;
  /**
   * The terminal will not come to the front: the action failed or the person chose
   * another tab. The keyboard is let go; the keys typed for it are returned.
   */
  cancel: () => string;
};

/**
 * A terminal is being made for the person: call synchronously, before the request,
 * so the menu that closes now does not hand the keyboard back to its button.
 */
export function holdKeyboardForNewTerminal(): NewTerminalKeyboard {
  const mine = { held: '' };
  release();
  waiting = mine;
  install();
  return {
    land(focus, type) {
      const text = mine.held;
      mine.held = '';
      if (text) type(text);
      if (waiting !== mine) return false;
      claimTerminalKeyboard(focus, type);
      return true;
    },
    cancel() {
      const text = mine.held;
      mine.held = '';
      if (waiting === mine) release();
      return text;
    },
  };
}
