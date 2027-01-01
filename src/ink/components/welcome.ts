// The welcome block: the first thing in every session's transcript, the folder's home page.
//
// Circle's mark (`docs/images/logo.svg`) on the left: three brush strokes, red, orange and
// blue, round a face. Beside it Circle's version, the model and where it runs, and the folder.
// Under it what the folder brings, each with a lamp, and the folder's recent sessions.
//
// It is drawn, never stored: the session asks for the rows again on every repaint, so no
// colour outlives a theme change.
import {
  bgSgr,
  palette,
  rgbToHex,
  rgbSgr,
  statusLight,
  type LampState,
} from '../theme.js';
import { pad, stringWidth, truncate } from '../string_width.js';

const LOGO_COLUMNS = 16;
export const LOGO_MIN_WIDTH = 60; // narrower than this, the welcome is text only
// What the mark's cells are drawn in. Terminal.app draws block characters from its font, and
// the fonts macOS gives it have no sextants: there the mark is drawn in quadrants, coarser.
export type LogoCells = 'sextants' | 'quadrants';
export function logoCellsFor(env: NodeJS.ProcessEnv = process.env): LogoCells {
  return env.TERM_PROGRAM === 'Apple_Terminal' ? 'quadrants' : 'sextants';
}

// The design library's mark('circle'), sampled at two sub-cells across and three (sextants)
// or two (quadrants) down. A row is its characters, the colour of each, and the colour
// behind each: r, o and b are the strokes, f the face.
const MARK: Record<LogoCells, [string, string, string][]> = {
  sextants: [
    ['   🬭🬹🬻🬎🬎🬎🬎🬬🬹🬱🬏  ', '   rrrrrrrrrrr  ', '      ooooo     '],
    [' 🬦🬻🬆🬻🬎🬹🬹🬹🬹🬎🬬🬊🬬🬱 ', ' rrroobbbboorrr ', '   orboooobboo  '],
    ['🬦█🬻🬕█🬆🬀  🬁🬊🬬🬊🬆🬬🬲', 'rroobbb  bbboorr', '  rb        b   '],
    ['█▌██🬄 █  █ 🬁🬀 🬁 ', 'rrobb f  f bb r ', ' o              '],
    ['█▌██🬓 🬡🬏🬞🬒      ', 'rrobb ffff      ', ' o              '],
    ['🬉█🬬🬲█🬱🬏🬂🬂🬞🬭🬏    ', 'rroobbbffbbb    ', '  rb            '],
    [' 🬉🬬🬊🬬🬹🬎🬎🬎🬎🬹🬺🬵█🬃 ', ' rrooobbbboorrr ', '   rrboooob     '],
    ['   🬂🬎🬺🬹🬹🬹🬹🬻🬎🬆🬀  ', '   rrrrrrrrrrr  ', '     oooooo     '],
  ],
  quadrants: [
    ['   ▄▄█▀▀▀▀█▙▄   ', '   rrrrrrrrrr   ', '      oooo      '],
    [' ▗█▀█▀▀▀▀▀▀█▀█▄ ', ' rrroooooooorrr ', '   o bbbbbb o   '],
    ['▗█▟▛█▀    ▀█▀▀▜▙', 'rroobb    bboorr', '  rb        b   '],
    ['█▌██▘ █  █      ', 'rrobb f  f      ', ' o              '],
    ['█▌██▖ ▗▖▗▖      ', 'rrobb ffff      ', ' o              '],
    ['▝█▜▙█▄ ▝▘ ▄▖    ', 'rroobb ff bb    ', '  rb            '],
    [' ▝█▀█▀▀▀▀▀▀█▄█  ', ' rroobbbbbborr  ', '   r oooooo     '],
    ['   ▀▀█▀▀▀▀█▛▀   ', '   rrroooorrr   ', '      rrrr      '],
  ],
};

// The mark's rows, `LOGO_COLUMNS` wide. The strokes are the frame's blue, red and orange, as
// dark as they have to be on this background.
export function logoRows(cells: LogoCells = 'sextants'): string[] {
  const { rainbow_stops: stops, text, reset } = palette();
  const strokes = { b: stops[0]![1], r: stops[2]![1], o: stops[3]![1] };
  const stroke = (name: string) => strokes[name as keyof typeof strokes];
  return MARK[cells].map(
    ([characters, front, behind]) =>
      [...characters]
        .map((character, at) => {
          const ink = stroke(front[at]!);
          const ground = stroke(behind[at]!);
          return (
            reset +
            (ground ? bgSgr(rgbToHex(ground)) : '') +
            (ink ? rgbSgr(ink) : front[at] === 'f' ? text : '') +
            character
          );
        })
        .join('') + reset,
  );
}

// One row of what the folder brings.
export interface WelcomeItem {
  kind: string;
  text: string;
  state: LampState; // none until trusted, running while it loads, ok, error
  errors?: string[]; // under the row, in red, when it failed
}
export interface WelcomeRecent {
  title: string;
  age: string;
  last: string; // the last visible message on the session's current branch, or ''
}

export interface WelcomeInfo {
  version: string;
  model: string; // '' until setup has connected a model
  endpoint: string;
  folder: string;
  branch: string;
  items: WelcomeItem[];
  recent: WelcomeRecent[];
  more: number; // recent sessions not listed
}

// `3m`, `5h`, `2d`: how long ago, for lists.
export function age(updated: number, now = Date.now()): string {
  const gone = Math.max(0, (now - updated) / 1000);
  for (const [unit, size] of [
    ['d', 86400],
    ['h', 3600],
    ['m', 60],
  ] as const)
    if (gone >= size) return `${Math.floor(gone / size)}${unit}`;
  return 'now';
}

// The block's rows for a transcript `width` columns wide, ending in one blank row. Without the
// mark when the block would be higher than `height` with it.
export function welcomeRows(
  width: number,
  info: WelcomeInfo,
  cells: LogoCells = 'sextants',
  height = Infinity,
): string[] {
  const p = palette();
  width = Math.max(20, Math.floor(width));
  const below: string[] = [];
  if (info.items.length) {
    below.push('');
    const nameW =
      Math.max(...info.items.map((item) => stringWidth(item.kind))) + 2;
    const valueW = Math.max(4, width - 3 - nameW - 1);
    for (const item of info.items) {
      const lit = item.state !== 'none';
      below.push(
        ` ${statusLight(item.state)} ${lit ? p.dim : p.faint}${pad(item.kind, nameW)}${p.reset}` +
          `${lit ? p.text : p.faint}${truncate(item.text, valueW)}${p.reset}`,
      );
      if (item.state === 'error')
        for (const error of item.errors ?? [])
          below.push(
            `   ${' '.repeat(nameW)}${p.red}${truncate(error, valueW)}${p.reset}`,
          );
    }
  }
  if (info.recent.length) {
    below.push('', `   ${p.faint}recent${p.reset}`);
    const ages = Math.max(
      ...info.recent.map(({ age: when }) => stringWidth(when)),
    );
    const titleRoom = Math.max(8, width - 3 - 3 - ages - 1);
    const titles = info.recent.map(({ title }) => truncate(title, titleRoom));
    const titleW = Math.max(...titles.map((title) => stringWidth(title))) + 3;
    titles.forEach((title, index) => {
      const { age: when, last } = info.recent[index]!;
      below.push(
        `   ${p.text}${title}${p.reset}${' '.repeat(titleW - stringWidth(title))}` +
          `${p.dim}${when.padStart(ages)}${p.reset}`,
      );
      if (last)
        below.push(
          `     ${p.dim}${truncate(`last: ${last}`, Math.max(8, width - 6))}${p.reset}`,
        );
    });
    if (info.more > 0)
      below.push(`   ${p.dim}… +${info.more} more · /resume${p.reset}`);
  }
  below.push('');
  const withLogo =
    width >= LOGO_MIN_WIDTH && MARK[cells].length + below.length <= height;
  const indent = withLogo ? 2 + LOGO_COLUMNS + 3 : 1;
  const room = Math.max(8, width - indent - 1);
  let connection: string;
  if (info.model) {
    const host = info.endpoint ? ` · ${info.endpoint}` : '';
    const model = truncate(info.model, room);
    connection = `${p.text}${model}${p.reset}${p.dim}${truncate(host, room - stringWidth(model))}${p.reset}`;
  } else connection = `${p.faint}not connected yet${p.reset}`;
  const branch = info.branch
    ? truncate(` (${info.branch})`, Math.max(4, room - 4))
    : '';
  const folder = truncate(
    info.folder,
    Math.max(4, room - stringWidth(branch)),
    true,
  );
  const identity = [
    `${p.em}circle${p.reset} ${p.faint}${info.version}${p.reset}`,
    connection,
    `${p.text}${folder}${p.reset}${p.dim}${branch}${p.reset}`,
  ];
  const rows: string[] = [];
  if (withLogo) {
    const logo = logoRows(cells);
    const first = Math.floor((logo.length - identity.length) / 2);
    logo.forEach((row, index) => {
      const text = identity[index - first];
      rows.push(text ? `  ${row}   ${text}` : `  ${row}`);
    });
  } else rows.push(...identity.map((text) => ` ${text}`));
  return [...rows, ...below];
}
