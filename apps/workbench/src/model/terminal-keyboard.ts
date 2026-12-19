// Clicking a terminal must take the keyboard before the next key, including a key
// that arrives while a click's render is still moving focus back to the composer.
// The claim lasts long enough for that render and no longer: a later click outside
// the terminal releases it, and so does the keyboard going to any other field (find,
// a dialog, a secret's field). Only keys that land in the composer are taken.
//
// A terminal made for the person (new, restarted, a service) takes the keyboard
// before it exists: its menu or form has gone, and nothing on screen has the focus yet.
// That hold lasts until the terminal is on screen, whatever order its creation event
// and the reply arrive in. It keeps only what it can send as typed: characters typed
// with no modifier or with Shift, Enter, Backspace, Tab, and pastes that carry text.
// These wait, then go to the new terminal first, in order. Any other key ends the hold
// and goes on where it would have gone, so Circle's own shortcuts keep working. A hold
// that ends any way but landing (another key, a click or a field elsewhere, another
// terminal, the panel hidden) hands what it held to its owner to drop and report: held
// keys are never written later to a shell, and never encoded beyond the plain set.

import { macKeyboard } from './shortcuts';
import { claimedKeystrokes, type TerminalInputItem } from './terminal-input';

const CLAIM_MS = 600;
let until = 0;
let focusTerm: (() => void) | null = null;
let typeTerm: ((text: string) => void) | null = null;
let installed = false;

type Hold = {
  items: TerminalInputItem[];
  state: 'waiting' | 'landed' | 'ended';
  /** Where the action started (its form): the keyboard moving within it is no end. */
  keep: Element | null;
  /** An old screen that no longer takes input (a restart): its keys are held too. */
  take: Element | null;
  onEnd: (items: TerminalInputItem[], why: string) => void;
};
/** The terminal being made that owns the keyboard, until it is on screen. */
let waiting: Hold | null = null;

/** True while a click in the terminal, or a terminal being made, owns the keyboard. */
export function terminalKeyboardClaimed(): boolean {
  return waiting !== null || Date.now() < until;
}

function endHold(hold: Hold, why: string): void {
  if (hold.state !== 'waiting') return;
  hold.state = 'ended';
  if (waiting === hold) waiting = null;
  const items = hold.items;
  hold.items = [];
  hold.onEnd(items, why);
}

/** Ends a terminal being made's hold on the keyboard, as a new conversation does. */
export function endTerminalKeyboardHold(why: string): void {
  if (waiting) endHold(waiting, why);
}

function release(why: string): void {
  until = 0;
  focusTerm = null;
  typeTerm = null;
  if (waiting) endHold(waiting, why);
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
  window.addEventListener('paste', onPaste, true);
}

const within = (target: Element, element: Element | null) =>
  !!element && element.contains(target);

function onPointer(event: PointerEvent): void {
  if (!terminalKeyboardClaimed()) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest('.native-terminal-screen, .device-screen, .xterm')) return;
  // While a terminal is being made, the panel's own tabs and buttons say what happens
  // to the keys: its tab lands them, another tab ends the hold.
  if (
    waiting &&
    (target.closest('.native-terminal') || within(target, waiting.keep))
  )
    return;
  release('pointer elsewhere');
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
 * it is gone), the message box, a button of the terminal panel such as its +, or the
 * old screen a restart replaces. Not a field, a dialog or another terminal's screen:
 * their keys are their own.
 */
function landsBeforeTerminal(hold: Hold, target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  if (target === document.body || target === document.documentElement)
    return true;
  if (within(target, hold.take)) return true;
  return (
    (!!target.closest('.native-terminal') &&
      !target.closest(
        '.xterm, .device-screen, input, textarea, select, [contenteditable="true"], [role="dialog"]',
      )) ||
    inComposer(target)
  );
}

/** A modifier pressed on its own, on the way to a chord or a capital: not a key yet. */
const MODIFIERS = new Set([
  'Alt',
  'AltGraph',
  'CapsLock',
  'Control',
  'Fn',
  'FnLock',
  'Hyper',
  'Meta',
  'NumLock',
  'OS',
  'ScrollLock',
  'Shift',
  'Super',
  'Symbol',
  'SymbolLock',
]);

/**
 * What a plain key types into a shell: a character with no modifier or with Shift,
 * Enter, Backspace or Tab. Nothing for any other key: arrows, Delete, Home and End,
 * Control, Alt, Option, AltGr and Command chords are not encoded here.
 */
function plainText(event: KeyboardEvent): string | undefined {
  if (event.ctrlKey || event.altKey || event.metaKey) return undefined;
  if (event.getModifierState?.('AltGraph')) return undefined;
  if (event.key.length === 1) return event.key;
  if (event.key === 'Enter') return '\r';
  if (event.key === 'Backspace') return '\x7f';
  if (event.key === 'Tab' && !event.shiftKey) return '\t';
  return undefined;
}

/**
 * The paste chord: its paste event decides, with or without text. Control+V pastes
 * nothing on a Mac, where a shell takes it as a key: like any other, it ends a hold.
 */
const pasteChord = (event: KeyboardEvent) =>
  macKeyboard()
    ? event.key.toLowerCase() === 'v' && event.metaKey && !event.altKey
    : (event.key.toLowerCase() === 'v' && event.ctrlKey && !event.altKey) ||
      (event.key === 'Insert' && event.shiftKey);

/** A key an input method has taken: what it makes arrives as text, not as this key. */
const composed = (event: KeyboardEvent) =>
  event.isComposing || event.key === 'Process' || event.keyCode === 229;

function hold(item: TerminalInputItem): void {
  const items = waiting!.items;
  const tail = items.at(-1);
  if (item.kind === 'data' && tail?.kind === 'data') tail.data += item.data;
  else items.push(item);
}

function onFocusIn(event: FocusEvent): void {
  if (!terminalKeyboardClaimed()) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest('.xterm, .device-screen, .native-terminal-screen')) return;
  if (
    waiting &&
    (landsBeforeTerminal(waiting, target) || within(target, waiting.keep))
  )
    return;
  // Another field took the keyboard on purpose: its keys are its own.
  if (!inComposer(target)) {
    release('focus elsewhere');
    return;
  }
  reclaim();
}

/**
 * A plain key that lands in the composer during the claim is typed into the terminal:
 * the composer is where a render puts the keyboard back, including for the first key
 * after the click. A key for any other field stays there. While a terminal is being
 * made, a plain key typed nowhere, on the terminal panel's buttons or in the screen it
 * replaces waits for it; Enter or Space there must not open the + menu again. Escape,
 * and any other key there, ends the hold and is not stopped.
 */
function onKey(event: KeyboardEvent): void {
  if (!terminalKeyboardClaimed()) return;
  if (waiting) {
    if (event.key === 'Escape') {
      endHold(waiting, 'escape');
      return;
    }
    if (!landsBeforeTerminal(waiting, event.target)) return;
    if (composed(event)) {
      endHold(waiting, 'another input');
      return;
    }
    if (MODIFIERS.has(event.key) || pasteChord(event)) return;
    const text = plainText(event);
    if (text === undefined) {
      endHold(waiting, 'another key');
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    claimedKeystrokes.mark(event);
    hold({ kind: 'data', data: text });
    return;
  }
  if (event.isComposing || !inComposer(event.target)) return;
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

/**
 * A paste of text while a terminal is being made waits with the keys, in its place. A
 * paste with no text (an image, files) is not the shell's: it goes where it would go.
 */
function onPaste(event: ClipboardEvent): void {
  if (!waiting || !event.clipboardData) return;
  if (!landsBeforeTerminal(waiting, event.target)) return;
  const text = event.clipboardData.getData('text/plain');
  if (!text) return;
  event.preventDefault();
  event.stopPropagation();
  hold({ kind: 'paste', text });
}

function onBefore(event: InputEvent): void {
  if (!terminalKeyboardClaimed()) return;
  // Text that arrives without a key the hold took (dictation, an input method, a script)
  // is not encoded for a shell: the hold ends, and the text stays in the message box. In
  // the old screen a restart replaces nothing takes it, so the keys around it must not be
  // sent without it.
  if (waiting) {
    if (landsBeforeTerminal(waiting, event.target))
      endHold(waiting, 'another input');
    return;
  }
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
 * taking the keyboard back for a short while after the click. A terminal still being
 * made loses the keyboard to this one.
 */
export function claimTerminalKeyboard(
  focus: () => void,
  type: (text: string) => void,
): void {
  if (waiting) endHold(waiting, 'another terminal');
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
  /** Whether it still holds the keyboard for the terminal being made. */
  readonly live: boolean;
  /**
   * The terminal is on screen: what was typed for it goes to it first, in order, then
   * it takes the focus. No claim outlasts that: the message box is the person's again
   * at once. False, with nothing handed on, when the hold had already ended.
   */
  land: (focus: () => void, take: (item: TerminalInputItem) => void) => boolean;
  /** The terminal will not get the keyboard: its owner is handed what was held. */
  end: (why: string) => void;
};

/**
 * A terminal is being made for the person: call synchronously, before the request,
 * so the menu that closes now does not hand the keyboard back to its button. `keep` is
 * the form it was asked from, `take` the old screen a restart replaces. `onEnd` gets
 * what was held when the hold ends without the terminal taking it, to drop and report.
 */
export function holdKeyboardForNewTerminal({
  keep = null,
  take = null,
  onEnd,
}: {
  keep?: Element | null;
  take?: Element | null;
  onEnd: (items: TerminalInputItem[], why: string) => void;
}): NewTerminalKeyboard {
  release('another terminal');
  const mine: Hold = { items: [], state: 'waiting', keep, take, onEnd };
  waiting = mine;
  install();
  return {
    get live() {
      return mine.state === 'waiting';
    },
    land(focus, take) {
      if (mine.state !== 'waiting') return false;
      mine.state = 'landed';
      if (waiting === mine) waiting = null;
      const items = mine.items;
      mine.items = [];
      for (const item of items) take(item);
      focus();
      return true;
    },
    end(why) {
      endHold(mine, why);
    },
  };
}
