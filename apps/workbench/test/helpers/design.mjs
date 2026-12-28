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
 * First class name from a `*Class()` result (for modifier-free selectors such
 * as the button root class returned by `btnClass()`).
 */
export function baseClass(token) {
  return String(token).trim().split(/\s+/)[0] ?? '';
}
