// A device's emulated screen, drawn as Circle's rows. Every colour comes from the
// palette's ANSI map in src/ink/theme.ts; nothing else may mint one. Rows obey the
// screen's rules: exactly the given display width, and no colour kept past its palette.
import {
  palette,
  paletteRev,
  sgrJoin,
  terminalAnsiBg,
  terminalColorSlot,
  terminalShape,
  terminalTextOver,
} from '../ink/theme.js';
import { stringWidth } from '../ink/string_width.js';
import type { TerminalSession } from './sessions.js';

export interface TerminalScreenOptions {
  /** Display columns of the page's transcript area. */
  width: number;
  /** Rows to produce. */
  rows: number;
  /** The buffer line the first row shows; 0 is the oldest line kept. */
  from: number;
  /** Attached: the device's own cursor is drawn where it sits. */
  cursor?: boolean;
}

/** Added to a slot: drawn in the slot's background colour, whatever it stands on. */
const SHAPE = 16;
// A filled arrow of a prompt goes on with the background beside it; a block does where the
// cell has a background of its own, as in a picture made of half blocks. The odd numbers
// between the arrows are their outlines, which are lines and have to be seen.
const ARROW = /^[\ue0b0\ue0b2\ue0b4\ue0b6\ue0b8\ue0ba\ue0bc\ue0be\ue0c0\ue0c2]/;
const BLOCK = /^[\u2580-\u259f]/;

// The SGR of each colour and attribute set met on this palette. It holds slots, not the
// colours a device sends, so there are some thirteen thousand of them at most.
let sgrs = new Map<number, string>();
let sgrsRev = -1;
/** The SGR for one cell: colours from the palette map, attributes as the plain codes. */
function cellSgr(
  fgSlot: number,
  bgSlot: number,
  bold: boolean,
  faint: boolean,
  underline: boolean,
  inverse: '' | '7' | '27',
): string {
  if (sgrsRev !== paletteRev()) {
    sgrs = new Map();
    sgrsRev = paletteRev();
  }
  const key =
    ((fgSlot + 1) * 17 + bgSlot + 1) * 24 +
    (inverse === '' ? 0 : inverse === '7' ? 8 : 16) +
    (bold ? 4 : 0) +
    (faint ? 2 : 0) +
    (underline ? 1 : 0);
  const known = sgrs.get(key);
  if (known !== undefined) return known;
  const codes: string[] = [];
  if (bold) codes.push('\x1b[1m');
  if (faint) codes.push('\x1b[2m');
  if (underline) codes.push('\x1b[4m');
  if (inverse) codes.push('\x1b[' + inverse + 'm');
  const ink =
    fgSlot >= SHAPE
      ? terminalShape(fgSlot - SHAPE)
      : terminalTextOver(fgSlot, bgSlot);
  if (ink) codes.push(ink);
  if (bgSlot >= 0) codes.push(terminalAnsiBg(bgSlot));
  const sgr = codes.length ? sgrJoin(...codes) : '';
  sgrs.set(key, sgr);
  return sgr;
}

export function terminalScreenRows(
  session: TerminalSession,
  options: TerminalScreenOptions,
): string[] {
  const p = palette();
  const buffer = session.screen.buffer.active;
  const out: string[] = [];
  // One cell, read over and over: a page has ten thousand of them and more
  const cell = buffer.getNullCell();
  const cursorLine =
    options.cursor === true ? buffer.baseY + buffer.cursorY : -1;
  for (let line = 0; line < options.rows; line++) {
    const at = options.from + line;
    const row = buffer.getLine(at);
    if (!row) {
      out.push(' '.repeat(options.width));
      continue;
    }
    let text = '';
    let used = 0;
    let currentSgr = '';
    let run = '';
    const flush = () => {
      if (!run) return;
      text += currentSgr ? currentSgr + run + p.reset : run;
      run = '';
    };
    for (let x = 0; x < session.cols; x++) {
      if (!row.getCell(x, cell)) break;
      const wide = cell.getWidth();
      if (wide === 0) continue; // the tail of a double-width character
      const chars = cell.getChars() || ' ';
      if (used + wide > options.width) break; // narrower screen than device
      const fgMode = cell.getFgColorMode();
      const fg = cell.getFgColor();
      const bgMode = cell.getBgColorMode();
      const bg = cell.getBgColor();
      const bold = cell.isBold() !== 0;
      const cursor = at === cursorLine && x === buffer.cursorX;
      // Text in the colour of its background is meant to stay unseen, but a terminal may
      // brighten bold text
      const unseen = fgMode === bgMode && fg === bg && !bold;
      const shape = ARROW.test(chars) || (bgMode !== 0 && BLOCK.test(chars));
      const sgr = cellSgr(
        // The cursor is seen on any cell
        fgMode !== 0 && !cursor && (unseen || shape)
          ? SHAPE + terminalColorSlot(fgMode, fg, 'background')
          : terminalColorSlot(fgMode, fg, 'text'),
        terminalColorSlot(bgMode, bg, 'background'),
        bold,
        cell.isDim() !== 0,
        cell.isUnderline() !== 0,
        cursor ? (cell.isInverse() ? '27' : '7') : cell.isInverse() ? '7' : '',
      );
      if (sgr !== currentSgr) {
        flush();
        currentSgr = sgr;
      }
      run += chars;
      used += wide;
    }
    flush();
    // The row is never short: the rest of the line reads as screen background
    text += ' '.repeat(Math.max(0, options.width - used));
    out.push(text);
  }
  return out;
}

/** How many buffer lines exist, for the page's scroll bounds. */
export function terminalScreenLines(session: TerminalSession): number {
  return session.screen.buffer.active.length;
}
