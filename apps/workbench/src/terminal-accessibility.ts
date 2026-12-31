import { useSyncExternalStore } from 'react';
import type { NativeAccessibilityState } from '../../desktop/src/contracts';
/** 'auto' is the state before the person has set the switch: the system decides. */
export type TerminalAccessibilityChoice = 'auto' | 'always' | 'never';
const key = 'circle-terminal-accessibility';
let choice: TerminalAccessibilityChoice = 'auto';
try {
  const saved =
    typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
  if (saved === 'always' || saved === 'never') choice = saved;
} catch {
  /* An unavailable preference store keeps the accessible default. */
}
let host: NativeAccessibilityState | undefined;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;
let stopStorage: (() => void) | undefined;
let generation = 0;
const notify = () => {
  for (const listener of listeners) listener();
};
const parseChoice = (
  value: string | null | undefined,
): TerminalAccessibilityChoice =>
  value === 'always' || value === 'never' ? value : 'auto';
const onStorage = (event: StorageEvent) => {
  if (event.key !== null && event.key !== key) return;
  const next = parseChoice(event.newValue);
  if (next === choice) return;
  choice = next;
  notify();
};
const enabled = () =>
  choice === 'auto' ? !host?.supported || host.enabled : choice === 'always';
// Until the desktop has answered, the switch stands at off, so that opening
// settings does not show it sliding from on to off.
const shown = () =>
  choice === 'auto' &&
  !host &&
  typeof window !== 'undefined' &&
  window.circleDesktop?.nativeAccessibility
    ? false
    : enabled();
const receive = (state: NativeAccessibilityState) => {
  if (
    !state ||
    typeof state.supported !== 'boolean' ||
    typeof state.enabled !== 'boolean' ||
    !Number.isSafeInteger(state.revision) ||
    state.revision < 0 ||
    (host && state.revision < host.revision)
  )
    return;
  host = state;
  notify();
};
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    const epoch = ++generation;
    host = undefined;
    if (
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      window.addEventListener('storage', onStorage);
      stopStorage = () => window.removeEventListener('storage', onStorage);
    }
    const bridge =
      typeof window === 'undefined' ? undefined : window.circleDesktop;
    // Older hosts and web previews remain enabled. Subscribe before reading so
    // a consumer activating native accessibility cannot lose its event.
    if (bridge?.nativeAccessibility && bridge.onNativeAccessibility) {
      stop = bridge.onNativeAccessibility((state) => {
        if (generation === epoch) receive(state);
      });
      void bridge.nativeAccessibility().then(
        (state) => {
          if (generation === epoch) receive(state);
        },
        () => {},
      );
    }
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      generation++;
      stop?.();
      stop = undefined;
      stopStorage?.();
      stopStorage = undefined;
      host = undefined;
    }
  };
}
export function setTerminalAccessibility(value: TerminalAccessibilityChoice) {
  if (value !== 'auto' && value !== 'always' && value !== 'never') return;
  choice = value;
  try {
    localStorage.setItem(key, value);
  } catch {
    /* The current choice still applies to this window. */
  }
  notify();
}
export const useTerminalScreenReader = () =>
  useSyncExternalStore(subscribe, enabled, () => true);
/** What the switch in settings shows. */
export const useTerminalAccessibilitySwitch = () =>
  useSyncExternalStore(subscribe, shown, () => false);
