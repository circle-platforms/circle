import { splitAutolink } from '../../../../src/autolink.ts';

export interface TextPart {
  text: string;
  /** The address the text names, when it is one the system browser may open. */
  href?: string;
}

const OPENS: Record<string, string> = { ')': '(', ']': '[' };

/** An address without the punctuation after it and the brackets it did not open: `(see https://example.com/a).` */
function withoutTrailing(address: string): string {
  const count: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0 };
  for (const char of address) if (char in count) count[char]!++;
  let end = address.length;
  for (; end > 0; end--) {
    const last = address[end - 1]!;
    const open = OPENS[last];
    if (open ? count[last]! <= count[open]! : !'.,;:!?*_~'.includes(last))
      break;
    if (open) count[last]!--;
  }
  return address.slice(0, end);
}

/**
 * Plain text cut at the `https` addresses in it, every character kept. An address ends at a space, a quote, a backslash (an
 * error's JSON escapes), a bracket it did not open or full-width punctuation, and leaves the punctuation after it to the text.
 */
export function textParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  const add = (piece: string) => {
    if (!piece) return;
    const last = parts.at(-1);
    if (last && !last.href) last.text += piece;
    else parts.push({ text: piece });
  };
  let end = 0;
  for (const match of text.matchAll(
    /\bhttps:\/\/[^\s"'`<>\\{}|\u2018\u2019\u201C\u201D\u00AB\u00BB\u2026]+/gi,
  )) {
    // Longer than any address a person opens, or cut off before its end: it stays text
    if (
      match[0].length > 2048 ||
      text[match.index + match[0].length] === '\u2026'
    )
      continue;
    const url = withoutTrailing(splitAutolink(match[0]).url);
    if (!URL.canParse(url) || !new URL(url).hostname) continue;
    add(text.slice(end, match.index));
    parts.push({ text: url, href: url });
    end = match.index + url.length;
  }
  add(text.slice(end));
  return parts;
}
