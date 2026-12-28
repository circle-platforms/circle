/**
 * Turns one or more class strings from `circle-design` (a `*_PARTS` value or a
 * `*Class()` result) into a compound CSS selector, so tests follow the design
 * library's exports instead of hardcoding `.ch-*` literals (#670).
 */
export function sel(...tokens) {
  return tokens
    .flatMap((token) => String(token).trim().split(/\s+/))
    .filter(Boolean)
    .map((name) => `.${name}`)
    .join('');
}

/**
 * The classes that a variant adds to what every one of the kind has, for a check that there is
 * none of it: a selector of all its classes misses one that lacks the base class.
 */
export function added(variant, plain) {
  const base = new Set(String(plain).trim().split(/\s+/));
  const own = String(variant)
    .trim()
    .split(/\s+/)
    .filter((name) => !base.has(name));
  if (!own.length) throw new Error(`nothing sets ${variant} apart`);
  return sel(...own);
}

/**
 * First class name from a `*Class()` result (for modifier-free selectors such
 * as the button root class returned by `btnClass()`).
 */
export function baseClass(token) {
  return String(token).trim().split(/\s+/)[0] ?? '';
}
