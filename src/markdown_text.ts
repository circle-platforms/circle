// What Markdown does not know but replies are written with: formulas in TeX, and in the terminal, whose parser has none,
// footnotes. Both are found in the source before it is parsed, because Markdown would take a formula apart: `\(` is an
// escaped bracket to it, `a_1 + b_1` emphasis and `|x|` the edge of a table cell. The desktop imports this file too, so it
// needs nothing of Node.

/** A formula as it stood in the text: its TeX, and all of it with the signs around it. */
export interface Formula {
  tex: string;
  /** On a line of its own. */
  display: boolean;
  source: string;
}

// Two code points that stand for nothing and never will: the number of a formula goes between them.
const OPEN = '\uFDD0';
const CLOSE = '\uFDD1';
const MARK = /\uFDD0(\d+)\uFDD1/g;

// What may stand before a block on its line: quotation marks and list markers.
const LEAD = '[ \\t>]*(?:(?:[-*+]|\\d{1,9}[.)])[ \\t]+)*';
const FENCE = new RegExp(`${LEAD}(\`{3,}(?=[^\`\\n]*(?:\\n|$))|~{3,})`, 'y');
const ONLY_LEAD = new RegExp(`^${LEAD}$`);

/** Goes through the text and leaves code, fenced or inline, and escaped characters as they are. */
function replaceOutsideCode(
  text: string,
  replace: (index: number) => { end: number; text: string } | undefined,
): string {
  let out = '';
  let kept = 0;
  let index = 0;
  while (index < text.length) {
    if (index === 0 || text[index - 1] === '\n') {
      FENCE.lastIndex = index;
      const fence = FENCE.exec(text);
      if (fence) {
        const mark = fence[1]!;
        const close = new RegExp(
          `\\n[ \\t>]*${mark[0]}{${mark.length},}[ \\t]*(?=\\n|$)`,
          'g',
        );
        close.lastIndex = index + fence[0].length;
        const end = close.exec(text);
        index = end ? end.index + end[0].length : text.length;
        continue;
      }
    }
    if (text[index] === '`') {
      let run = 1;
      while (text[index + run] === '`') run++;
      const close = new RegExp(`(?<!\`)\`{${run}}(?!\`)`, 'g');
      close.lastIndex = index + run;
      const end = close.exec(text);
      const ends =
        end && !/\n[ \t]*\n/.test(text.slice(index, end.index)) ? end : null;
      index = ends ? ends.index + run : index + run;
      continue;
    }
    const made = replace(index);
    if (made) {
      out += text.slice(kept, index) + made.text;
      index = kept = made.end;
    } else index += text[index] === '\\' ? 2 : 1;
  }
  return out + text.slice(kept);
}

/** Tells a formula from an amount of money, a variable's name or words in escaped brackets. */
function isFormula(tex: string, dollar: boolean): boolean {
  const bare = tex.replace(
    /\\(?:text\w*|mathrm|mbox|operatorname)\s*\{[^{}]*\}/g,
    '\\text',
  );
  if (!/[A-Za-z0-9\\]/.test(bare)) return false;
  // Chinese in a formula: a command makes it one, and between the longer signs an equation too.
  if (/[\u3000-\u9fff\uff00-\uffef]/.test(bare))
    return /\\[A-Za-z]/.test(bare) || (!dollar && bare.includes('='));
  return /[\\^_=+<>]/.test(bare) || !/[A-Za-z]{3,}/.test(bare);
}

function formulaAt(
  text: string,
  index: number,
): { end: number; formula: Formula } | undefined {
  const char = text[index];
  if (char !== '$' && char !== '\\') return undefined;
  const two = text.slice(index, index + 2);
  const close = { $$: '$$', '\\(': '\\)', '\\[': '\\]' }[two];
  let from = index + 2;
  let to: number;
  if (close) {
    to = text.indexOf(close, from);
    if (to < 0) return undefined;
  } else {
    // One dollar sign: nothing but a formula has one with no space inside and no word right outside.
    if (char !== '$' || /[A-Za-z0-9$\\]/.test(text[index - 1] ?? ''))
      return undefined;
    from = index + 1;
    if (/[\s{]/.test(text[from] ?? ' ')) return undefined;
    to = from;
    while (to < text.length && text[to] !== '$' && text[to] !== '\n')
      to += text[to] === '\\' ? 2 : 1;
    if (
      text[to] !== '$' ||
      /\s/.test(text[to - 1]!) ||
      /[A-Za-z0-9${(]/.test(text[to + 1] ?? '')
    )
      return undefined;
  }
  const end = to + (close ? 2 : 1);
  const inside = text.slice(from, to);
  if (/\n[ \t>]*\n/.test(inside)) return undefined;
  const lead = text.slice(text.lastIndexOf('\n', index - 1) + 1, index);
  const alone =
    ONLY_LEAD.test(lead) &&
    /^[ \t]*[.,;:。，；：]?[ \t]*(?:\n|$)/.test(text.slice(end, end + 80));
  // \[ is also how a bracket is escaped, so there it has to have its line to itself.
  if (two === '\\[' && !alone) return undefined;
  const tex = (
    lead.includes('>') ? inside.replace(/\n[ \t]*>[ \t]?/g, '\n') : inside
  ).trim();
  if (!isFormula(tex, !close)) return undefined;
  return {
    end,
    formula: {
      tex,
      display: alone && two !== '\\(' && Boolean(close),
      source: text.slice(index, end),
    },
  };
}

/** The text with a mark for each formula, and the formulas by their numbers. */
export function takeFormulas(text: string): {
  text: string;
  formulas: Formula[];
} {
  const formulas: Formula[] = [];
  if (!/\$|\\[([]/.test(text) || text.includes(OPEN)) return { text, formulas };
  const marked = replaceOutsideCode(text, (index) => {
    const found = formulaAt(text, index);
    if (!found) return undefined;
    formulas.push(found.formula);
    return {
      end: found.end,
      text: OPEN + String(formulas.length - 1) + CLOSE,
    };
  });
  return { text: marked, formulas };
}

/** The text between the marks, and at each mark its formula. */
export function splitFormulas(
  text: string,
  formulas: Formula[],
): (string | Formula)[] {
  const parts: (string | Formula)[] = [];
  let end = 0;
  for (const match of text.matchAll(MARK)) {
    const formula = formulas[Number(match[1])];
    if (!formula) continue;
    if (match.index > end) parts.push(text.slice(end, match.index));
    parts.push(formula);
    end = match.index + match[0].length;
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}

/** The text as it was written, for code and addresses, where a formula is none. */
export function restoreFormulas(text: string, formulas: Formula[]): string {
  return text.includes(OPEN)
    ? text.replace(
        MARK,
        (mark, number) => formulas[Number(number)]?.source ?? mark,
      )
    : text;
}

/**
 * Footnotes as plain text, for a parser that has none and would read `[^1]: words` as the address of a link: [1] where
 * the text refers to one, and the notes in that order under the text.
 */
export function plainFootnotes(text: string): string {
  if (!text.includes('[^')) return text;
  const notes = new Map<string, string>();
  const definition =
    / {0,3}\[\^([^\]\s]+)\]:[ \t]*([^\n]*(?:\n(?: {2,}|\t)[^\n]*)*)(?:\n|$)/y;
  const body = replaceOutsideCode(text, (index) => {
    if (index && text[index - 1] !== '\n') return undefined;
    definition.lastIndex = index;
    const match = definition.exec(text);
    if (!match || notes.has(match[1]!)) return undefined;
    notes.set(match[1]!, match[2]!.replace(/\s*\n\s*/g, ' ').trim());
    return { end: definition.lastIndex, text: '' };
  });
  if (!notes.size) return text;
  const order: string[] = [];
  const reference = /\[\^([^\]\s]+)\]/y;
  const number = (id: string): string => {
    if (!order.includes(id)) order.push(id);
    return `\\[${order.indexOf(id) + 1}\\]`;
  };
  const shown = replaceOutsideCode(body, (index) => {
    if (body[index] !== '[') return undefined;
    reference.lastIndex = index;
    const id = reference.exec(body)?.[1];
    return id !== undefined && notes.has(id)
      ? { end: reference.lastIndex, text: number(id) }
      : undefined;
  });
  // A note that nothing refers to is still something the reply says.
  for (const id of notes.keys()) if (!order.includes(id)) order.push(id);
  return `${shown.trimEnd()}\n\n${order.map((id) => `${number(id)} ${notes.get(id)}`).join('  \n')}`;
}

const RAISED: Record<string, string> = Object.fromEntries(
  Array.from(
    '0⁰1¹2²3³4⁴5⁵6⁶7⁷8⁸9⁹+⁺-⁻−⁻=⁼(⁽)⁾aᵃbᵇcᶜdᵈeᵉfᶠgᵍhʰiⁱjʲkᵏlˡmᵐnⁿoᵒpᵖrʳsˢtᵗuᵘvᵛwʷxˣyʸzᶻTᵀ′′',
  ).reduce<[string, string][]>((pairs, char, at, all) => {
    if (at % 2 === 0) pairs.push([char, all[at + 1]!]);
    return pairs;
  }, []),
);
const LOWERED: Record<string, string> = Object.fromEntries(
  Array.from(
    '0₀1₁2₂3₃4₄5₅6₆7₇8₈9₉+₊-₋−₋=₌(₍)₎aₐeₑhₕiᵢjⱼkₖlₗmₘnₙoₒpₚrᵣsₛtₜuᵤvᵥxₓ',
  ).reduce<[string, string][]>((pairs, char, at, all) => {
    if (at % 2 === 0) pairs.push([char, all[at + 1]!]);
    return pairs;
  }, []),
);

/** Raised or lowered text in the characters Unicode has for it; where one is missing, after ^ or _. */
export function scriptText(text: string, raised: boolean): string {
  const table = raised ? RAISED : LOWERED;
  const chars = Array.from(text.replace(/\s+/g, ''));
  if (chars.length && chars.every((char) => table[char]))
    return chars.map((char) => table[char]).join('');
  const sign = raised ? '^' : '_';
  return chars.length === 1 ? sign + text.trim() : `${sign}(${text.trim()})`;
}
