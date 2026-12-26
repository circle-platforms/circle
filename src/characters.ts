// A text's characters as an iteration gives them: a surrogate pair is one, half a pair too.
// Read from the text itself: a list of a long text's characters costs many times the text.

/** How many code units the character at `at` has. */
function unitsAt(text: string, at: number): 1 | 2 {
  const unit = text.charCodeAt(at);
  if (unit < 0xd800 || unit > 0xdbff) return 1;
  const next = text.charCodeAt(at + 1);
  return next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
}
export function characterCount(text: string): number {
  // Few texts have a pair at all, and a search says so sooner
  if (!/[\ud800-\udbff]/.test(text)) return text.length;
  let pairs = 0;
  for (let at = 0; at < text.length; at++)
    if (unitsAt(text, at) === 2) {
      pairs++;
      at++;
    }
  return text.length - pairs;
}
/** Whether a text has more than `count` characters. */
export const longerThan = (text: string, count: number): boolean =>
  // Never more characters than code units
  text.length > count && characterCount(text) > count;
/** A text's first `count` characters. */
export function firstCharacters(text: string, count: number): string {
  let at = 0;
  for (let left = count; left > 0 && at < text.length; left--)
    at += unitsAt(text, at);
  return text.slice(0, at);
}
/** A text's last `count` characters. */
export function lastCharacters(text: string, count: number): string {
  let at = text.length;
  for (let left = count; left > 0 && at > 0; left--)
    at -= at > 1 ? unitsAt(text, at - 2) : 1;
  return text.slice(at);
}
