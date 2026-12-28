import { Lexer, type Token, type Tokens } from 'marked';
import { decodeHTML } from 'entities';
import { splitAutolink } from '../../autolink.js';
import {
  plainFootnotes,
  restoreFormulas,
  scriptText,
  splitFormulas,
  takeFormulas,
  type Formula,
} from '../../markdown_text.js';
import { texToText } from '../../tex_text.js';
import { Kept } from '../kept.js';
import { palette, paletteRev, sgrJoin } from '../theme.js';
import { stringWidth, stripAnsi, wrap } from '../string_width.js';
import { highlightLine } from '../highlight.js';
export interface MarkdownStyle {
  base?: string;
  background?: string;
}
interface Span {
  text: string;
  style: string;
}
/** Strip terminal instructions before parsing; styles below are generated locally. */
export function terminalText(text: string): string {
  return stripAnsi(text)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .replaceAll('\t', '    ');
}
function protectTableCodePipes(source: string): string {
  const lines = source.split('\n');
  let fence: { marker: string; length: number } | undefined;
  let table = false;
  const separator = (line: string): boolean => {
    if (!line.includes('|') || /^ {4}/.test(line)) return false;
    return line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .every((cell) => /^\s*:?-+:?\s*$/.test(cell));
  };
  return lines
    .map((line, index) => {
      const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (run) {
        if (!fence) fence = { marker: run[1]![0]!, length: run[1]!.length };
        else if (
          run[1]![0] === fence.marker &&
          run[1]!.length >= fence.length &&
          !run[2]!.trim()
        )
          fence = undefined;
        table = false;
        return line;
      }
      if (fence) return line;
      if (separator(lines[index + 1] ?? '')) table = true;
      else if (!line.includes('|') || !line.trim()) table = false;
      if (!table) return line;
      return line.replace(
        /(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)/g,
        (span: string) => span.replace(/(?<!\\)\|/g, '\\|'),
      );
    })
    .join('\n');
}
function trimAutolinks(tokens: Token[]): void {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.type === 'link') {
      const link = token as Tokens.Link;
      const shown = link.text || String(link.href ?? '');
      const href = String(link.href ?? '');
      if (
        shown &&
        (link.autolink ||
          shown === href ||
          href === `http://${shown}` ||
          href === `https://${shown}`)
      ) {
        const { url, rest } = splitAutolink(shown);
        if (rest) {
          const address = shown.startsWith('www.') ? `http://${url}` : url;
          link.raw = url;
          link.href = address;
          link.text = url;
          link.tokens = [{ type: 'text', raw: url, text: url }];
          const next = tokens[index + 1];
          if (next?.type === 'text') {
            next.raw = rest + String(next.raw ?? '');
            next.text = rest + String(('text' in next ? next.text : '') ?? '');
          } else
            tokens.splice(index + 1, 0, {
              type: 'text',
              raw: rest,
              text: rest,
            });
        }
      }
    }
    if ('tokens' in token && token.tokens) trimAutolinks(token.tokens);
  }
}
const textToken = (text: string): Tokens.Text => ({
  type: 'text',
  raw: text,
  text,
  escaped: false,
});
/** A formula in the text, and one with a line of its own a little further in. */
function formulaText({ tex, display, source }: Formula): string {
  const text = texToText(tex) ?? source;
  return display ? text.replace(/^/gm, '  ') : text;
}
const HTML_LINE_BREAK = /^\s*<br\s*\/?>\s*$/i;
/** What the few HTML tags that replies use mean here: a line break, a key, raised and lowered text. */
function readTags(tokens: Token[]): Token[] {
  const read: Token[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.type !== 'html') {
      read.push(token);
      continue;
    }
    if (HTML_LINE_BREAK.test(token.raw)) {
      read.push({ type: 'br', raw: '\n' });
      continue;
    }
    const tag = /^<(kbd|sub|sup)>$/i.exec(token.raw)?.[1]?.toLowerCase();
    const end = tag
      ? tokens.findIndex(
          (other, at) => at > index && other.raw.toLowerCase() === `</${tag}>`,
        )
      : -1;
    const inside = tokens.slice(index + 1, end);
    if (end < 0 || inside.some((other) => other.type !== 'text')) {
      read.push(token);
      continue;
    }
    const text = inside
      .map((other) => decodeHTML(String((other as Tokens.Text).text)))
      .join('');
    read.push(
      tag === 'kbd'
        ? { type: 'codespan', raw: text, text }
        : textToken(scriptText(text, tag === 'sup')),
    );
    index = end;
  }
  return read;
}
/** Puts the formulas back, reads the tags, and takes a line of dashes under a paragraph for the rule it is meant as. */
function readable(tokens: Token[], formulas: Formula[]): Token[] {
  const back = (text: string): string => restoreFormulas(text, formulas);
  return readTags(tokens).flatMap((token): Token[] => {
    if (token.type === 'code' || token.type === 'codespan')
      return [{ ...token, raw: back(token.raw), text: back(token.text) }];
    if (token.type === 'html')
      return HTML_LINE_BREAK.test(token.raw)
        ? [{ type: 'space', raw: token.raw }]
        : [{ ...token, raw: back(token.raw), text: back(token.text) }];
    if (token.type === 'table') {
      const cell = (of: Tokens.TableCell): Tokens.TableCell => ({
        ...of,
        tokens: readable(of.tokens, formulas),
      });
      return [
        {
          ...token,
          header: token.header.map(cell),
          rows: token.rows.map((row: Tokens.TableCell[]) => row.map(cell)),
        },
      ];
    }
    if (token.type === 'list')
      return [
        {
          ...token,
          items: token.items.map((item: Tokens.ListItem) => ({
            ...item,
            tokens: readable(item.tokens, formulas),
          })),
        },
      ];
    if (token.type === 'text' && !token.tokens)
      return formulas.length
        ? splitFormulas(String(token.text), formulas).map((part) =>
            textToken(typeof part === 'string' ? part : formulaText(part)),
          )
        : [token];
    const made: Tokens.Generic = { ...token };
    if ('href' in made) made.href = back(String(made.href));
    if ('text' in made) made.text = back(String(made.text));
    if (made.tokens) made.tokens = readable(made.tokens, formulas);
    // Markdown makes a heading of the paragraph above a line of dashes. Nobody writes a reply's headings so: the dashes
    // are a rule, or, while the reply is being written, the first sign of a list.
    const dashes =
      token.type === 'heading' &&
      !/^ {0,3}#/.test(token.raw) &&
      /\n {0,3}(-+)[ \t]*\n*$/.exec(token.raw)?.[1];
    if (!dashes) return [made];
    const paragraph = { ...made, type: 'paragraph' };
    return dashes.length < 3
      ? [
          {
            ...paragraph,
            tokens: [...(made.tokens ?? []), textToken(`\n${dashes}`)],
          },
        ]
      : [
          paragraph,
          { type: 'space', raw: '\n' },
          { type: 'hr', raw: dashes },
          { type: 'space', raw: '\n' },
        ];
  });
}
function inline(tokens: Token[], style = ''): Span[] {
  const p = palette();
  const result: Span[] = [];
  for (const token of tokens) {
    if (token.type === 'checkbox') continue;
    const text = decodeHTML(
      String(('text' in token ? token.text : undefined) ?? token.raw ?? ''),
    );
    if (
      token.type === 'strong' ||
      token.type === 'em' ||
      token.type === 'del'
    ) {
      const modifier =
        token.type === 'strong'
          ? '\x1b[1m'
          : token.type === 'em'
            ? '\x1b[3m'
            : '\x1b[9m';
      result.push(...inline(token.tokens ?? [], sgrJoin(style, modifier)));
    } else if (token.type === 'codespan')
      result.push({ text, style: sgrJoin(style, p.panel_bg, p.text) });
    else if (token.type === 'br') result.push({ text: '\n', style });
    else if (token.type === 'link') {
      result.push(
        ...inline(token.tokens ?? [], sgrJoin(style, p.blue, '\x1b[4m')),
      );
      if (text !== token.href)
        result.push({
          text: ` (${decodeHTML(String(token.href))})`,
          style: sgrJoin(style, p.dim),
        });
    } else if (token.type === 'image')
      result.push({
        text: `[image: ${text}] (${String(token.href)})`,
        style: sgrJoin(style, p.dim),
      });
    else if (token.type === 'text' && token.tokens)
      result.push(...inline(token.tokens, style));
    else result.push({ text, style });
  }
  return result;
}
// Closing marks, including ” ’ 」 』, do not start a line. Opening marks do not end one.
const NO_LINE_START = new Set(
  Array.from(')）]】〕〉》」』、。．，,！？!?：；;:…·”’＂＇»›〞〟}｝'),
);
const NO_LINE_END = new Set(Array.from('(（[【〔〈《「『“‘«‹{｛'));
const isDigitGlyph = (text: string): boolean => /^\d$/.test(text);
// The rows of a paragraph, a table cell or a line of code: a reply being written is laid out
// again for every piece that arrives, and all of it but the end is what it was before.
const laid = new Kept<string[]>(1_000_000);
function keptRows(parts: unknown[], make: () => string[]): string[] {
  return laid.of([paletteRev(), ...parts].join('\0'), make);
}
function rowsFor(
  source: Span[],
  width = 80,
  options: MarkdownStyle,
  wordWrap = true,
): string[] {
  const base = (options.background ?? '') + (options.base ?? palette().text);
  const spans = source.map(({ text, style }) => ({
    text: terminalText(text),
    style,
  }));
  return keptRows(
    [
      width,
      wordWrap,
      base,
      ...spans.flatMap(({ style, text }) => [style, text]),
    ],
    () => wrapSpans(spans, width, base, wordWrap),
  );
}
function wrapSpans(
  spans: Span[],
  width: number,
  base: string,
  wordWrap: boolean,
): string[] {
  const p = palette();
  const glyphs = spans.flatMap((span) =>
    [
      ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
        span.text,
      ),
    ].map(({ segment }) => ({
      text: segment,
      style: span.style,
      width: stringWidth(segment),
    })),
  );
  const rows: (typeof glyphs)[] = [];
  let line: typeof glyphs = [];
  let used = 0;
  const flush = (): void => {
    rows.push(line);
    line = [];
    used = 0;
  };
  // An opening mark that would end the previous line stays with this one, when it fits.
  const pullOpening = (incoming = 0): void => {
    const prev = rows.at(-1);
    const ending = prev?.at(-1);
    if (
      prev &&
      prev.length > 1 &&
      ending &&
      NO_LINE_END.has(ending.text) &&
      used + ending.width + incoming <= width
    ) {
      prev.pop();
      line.unshift(ending);
      used += ending.width;
      if (!prev.length) rows.pop();
    }
  };
  for (const glyph of glyphs) {
    if (glyph.width > width) {
      glyph.text = '�';
      glyph.width = 1;
    }
    if (glyph.text === '\n') {
      flush();
      continue;
    }
    if (used + glyph.width > width && line.length) {
      // `395` stays on one line when the whole run fits the next line.
      let movedDigits = false;
      if (isDigitGlyph(glyph.text) && isDigitGlyph(line.at(-1)?.text ?? '')) {
        let start = line.length - 1;
        while (start > 0 && isDigitGlyph(line[start - 1]!.text)) start--;
        const run = line.slice(start);
        const runWidth =
          run.reduce((sum, item) => sum + item.width, 0) + glyph.width;
        if (start > 0 && runWidth <= width) {
          line = line.slice(0, start);
          if (line.at(-1)?.text === ' ') line.pop();
          if (line.length) flush();
          else used = 0;
          line = [...run];
          used = runWidth - glyph.width;
          pullOpening(glyph.width);
          movedDigits = true;
        }
      }
      if (!movedDigits) {
        const space = wordWrap
          ? line.map((item) => item.text).lastIndexOf(' ')
          : -1;
        if (space > 0) {
          const tail = line.slice(space + 1);
          line = line.slice(0, space);
          flush();
          line = tail;
          used = tail.reduce((sum, item) => sum + item.width, 0);
        } else flush();
        // The overflowing space is the wrap. When an earlier space already broke
        // the line and this space still fits, keep it: an em dash often lands the
        // previous word on the boundary, and dropping the space glues the next word.
        if (
          glyph.text === ' ' &&
          wordWrap &&
          (used === 0 || used + glyph.width > width)
        )
          continue;
        // Opening punctuation stays with what follows it, so a line does not end on （.
        pullOpening(glyph.width);
      }
    }
    // Closing punctuation stays with the word before it, so a line does not start on ）.
    // If that leaves an opening mark at the end of the previous line, take it too.
    if (
      used === 0 &&
      line.length === 0 &&
      rows.length > 0 &&
      NO_LINE_START.has(glyph.text)
    ) {
      const prev = rows[rows.length - 1]!;
      if (prev.length > 1) {
        const moved = prev.pop()!;
        line.push(moved);
        used += moved.width;
        const ending = prev.at(-1);
        if (
          ending &&
          NO_LINE_END.has(ending.text) &&
          used + ending.width + glyph.width <= width
        ) {
          prev.pop();
          line.unshift(ending);
          used += ending.width;
          if (!prev.length) rows.pop();
        }
      }
    }
    line.push(glyph);
    used += glyph.width;
  }
  flush();
  return rows.map((row) => {
    let style = '';
    let text = p.reset + base;
    for (const glyph of row) {
      if (glyph.style !== style) {
        style = glyph.style;
        text += p.reset + base + style;
      }
      text += glyph.text;
    }
    return text + p.reset;
  });
}
function blocks(
  tokens: Token[],
  width: number,
  options: MarkdownStyle,
): string[] {
  const p = palette();
  const rows: string[] = [];
  for (const token of tokens) {
    if (token.type === 'space') {
      if (rows.length && rows.at(-1) !== '') rows.push('');
    } else if (
      token.type === 'paragraph' ||
      token.type === 'text' ||
      token.type === 'heading'
    )
      rows.push(
        ...rowsFor(
          inline(
            token.tokens ??
              Lexer.lexInline(String(token.text ?? ''), { gfm: true }),
            token.type === 'heading' ? '\x1b[1m' : '',
          ),
          width,
          options,
        ),
        ...(token.type === 'heading' ? [''] : []),
      );
    else if (token.type === 'hr')
      rows.push(p.line + '─'.repeat(width) + p.reset);
    else if (token.type === 'code') {
      const code = token as Tokens.Code;
      const room = Math.max(1, width - 2);
      const lang = (code.lang || '').trim();
      const paint = (line: string, shown: string): string =>
        p.panel_bg +
        p.text +
        ' ' +
        shown +
        ' '.repeat(Math.max(0, width - 1 - stringWidth(line))) +
        p.reset;
      if (lang)
        rows.push(
          paint(
            lang,
            p.faint + lang.slice(0, room) + p.reset + p.panel_bg + p.text,
          ),
        );
      for (const source of code.text.replace(/\n$/, '').split('\n'))
        rows.push(
          ...keptRows([width, 'code', lang, source], () =>
            wrap(source, room).map((line) =>
              paint(line, lang ? highlightLine(lang, line) : line),
            ),
          ),
        );
    } else if (token.type === 'blockquote')
      rows.push(
        ...blocks(token.tokens ?? [], Math.max(1, width - 2), options).map(
          (row) => p.dim + '│ ' + p.reset + row,
        ),
      );
    else if (token.type === 'list') {
      const list = token as Tokens.List;
      list.items.forEach((item, index) => {
        const marker = item.task
          ? item.checked
            ? '☑ '
            : '☐ '
          : list.ordered
            ? `${Number(list.start) + index}. `
            : '• ';
        const body = blocks(
          item.tokens,
          Math.max(1, width - stringWidth(marker)),
          options,
        );
        rows.push(
          ...body.map(
            (row, at) =>
              p.reset +
              (options.background ?? '') +
              (options.base ?? p.text) +
              (at ? ' '.repeat(stringWidth(marker)) : marker) +
              row,
          ),
        );
      });
    } else if (token.type === 'table') {
      const table = token as Tokens.Table;
      const columns = table.header.length;
      const overhead = columns * 3 + 1;
      if (width < overhead + columns) {
        for (const row of [table.header, ...table.rows])
          rows.push(
            ...rowsFor(
              row.flatMap((cell, index) => [
                ...(index ? [{ text: ' | ', style: p.dim }] : []),
                ...inline(cell.tokens),
              ]),
              width,
              options,
            ),
          );
        continue;
      }
      const values = [table.header, ...table.rows].map((row) =>
        row.map((cell) => inline(cell.tokens)),
      );
      const desired = table.header.map((_cell, index) =>
        Math.max(
          1,
          ...values.flatMap((row) =>
            row[index]!.map((span) => span.text)
              .join('')
              .split('\n')
              .map((line) => stringWidth(line)),
          ),
        ),
      );
      const sizes = [...desired];
      let available = width - overhead;
      while (sizes.reduce((a, b) => a + b, 0) > available) {
        const at = sizes.indexOf(Math.max(...sizes));
        sizes[at]!--;
      }
      const border = (left: string, middle: string, right: string): string =>
        p.line +
        left +
        sizes.map((size) => '─'.repeat(size + 2)).join(middle) +
        right +
        p.reset;
      rows.push(border('┌', '┬', '┐'));
      values.forEach((cells, index) => {
        const contents = cells.map((cell, at) =>
          rowsFor(cell, sizes[at]!, options),
        );
        const height = Math.max(...contents.map((lines) => lines.length));
        for (let line = 0; line < height; line++) {
          let row = p.line + '│';
          contents.forEach((lines, at) => {
            const text = lines[line] ?? '';
            const padding = Math.max(0, sizes[at]! - stringWidth(text));
            const align = table.align[at];
            const before =
              align === 'right'
                ? padding
                : align === 'center'
                  ? Math.floor(padding / 2)
                  : 0;
            row +=
              ' ' +
              ' '.repeat(before) +
              text +
              ' '.repeat(padding - before) +
              ' ' +
              p.line +
              '│';
          });
          rows.push(row + p.reset);
        }
        if (!index) rows.push(border('├', '┼', '┤'));
      });
      rows.push(border('└', '┴', '┘'));
    } else if (token.type === 'html')
      rows.push(
        ...rowsFor([{ text: String(token.text), style: '' }], width, options),
      );
    else if (token.type !== 'def' && token.type !== 'checkbox')
      rows.push(
        ...rowsFor([{ text: token.raw ?? '', style: '' }], width, options),
      );
  }
  return rows;
}
export function markdownRows(
  text: string,
  width = 80,
  options: MarkdownStyle = {},
): string[] {
  const room = Math.max(1, width);
  const { text: source, formulas } = takeFormulas(
    plainFootnotes(terminalText(text)),
  );
  const tokens = Lexer.lex(protectTableCodePipes(source), { gfm: true });
  trimAutolinks(tokens);
  return blocks(readable(tokens, formulas), room, options);
}
