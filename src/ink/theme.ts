export const RESET = '\x1b[0m';
export const COLOR_QUERY =
  '\x1b]10;?\x07\x1b]11;?\x07' +
  [2, 4, 5, 14].map((slot) => `\x1b]4;${slot};?\x07`).join('');
export type RGB = [number, number, number];
export const DEFAULT_DARK: [string, string] = ['#d6dee6', '#10151a'];
export const DEFAULT_LIGHT: [string, string] = ['#3c4148', '#f7f8fa'];
// Desktop semantic slots, dark then light. Keep every colour here; the renderer only
// maps names. Tests bind these values to the tokens.json of the pinned circle-design package.
const DESKTOP_TOKENS = {
  'surface-0': ['#111316', '#f3f4f6'],
  'surface-1': ['#15181c', '#ffffff'],
  'surface-2': ['#1a1d22', '#f8f9fb'],
  'surface-3': ['#1f2329', '#ffffff'],
  'surface-sunken': ['#0e1013', '#eef0f3'],
  'surface-hover': ['rgba(255,255,255,0.045)', 'rgba(17,19,22,0.045)'],
  'surface-pressed': ['rgba(255,255,255,0.08)', 'rgba(17,19,22,0.08)'],
  'line-hairline': ['rgba(255,255,255,0.07)', 'rgba(17,19,22,0.08)'],
  'line-control': ['#727983', '#7a818a'],
  'text-primary': ['#e8eaed', '#16191d'],
  'text-secondary': ['#b8bec6', '#3f454d'],
  'text-tertiary': ['#8f96a0', '#5f6670'],
  'text-inverse': ['#111316', '#ffffff'],
  'text-link': ['#8cc8ff', '#0a63bd'],
  'inverse-surface': ['#eceef1', '#16191d'],
  'brand-blue': ['#0894ff', '#0894ff'],
  'brand-violet': ['#c959dd', '#c959dd'],
  'brand-red': ['#ff2e54', '#ff2e54'],
  'brand-orange': ['#ff9004', '#d97a03'],
  'area-knowledge': ['{brand-blue}', '#0a6fd1'],
  'area-workflow': ['{brand-violet}', '#9b3fbf'],
  'area-task': ['{brand-orange}', '#9c5c08'],
  'area-alert': ['{brand-red}', '#d1213f'],
  'area-neutral': ['#3a3f46', '#c3c8cf'],
  'status-pass': ['#46c08a', '#1d9a61'],
  'status-pass-text': ['#6fd3a4', '#12764a'],
  'status-pass-bg': ['rgba(70,192,138,0.12)', 'rgba(29,154,97,0.10)'],
  'status-fail': ['{brand-red}', '#d1213f'],
  'status-fail-text': ['#ff8097', '#b0193a'],
  'status-fail-bg': ['rgba(255,46,84,0.12)', 'rgba(209,33,63,0.08)'],
  'status-warn': ['{brand-orange}', '#b87300'],
  'status-warn-text': ['#f0b866', '#8a5200'],
  'status-warn-bg': ['rgba(255,144,4,0.12)', 'rgba(184,115,0,0.10)'],
  'status-info': ['{brand-blue}', '#0a6fd1'],
  'status-info-text': ['#8cc8ff', '#0a5aad'],
  'status-info-bg': ['rgba(8,148,255,0.12)', 'rgba(10,111,209,0.08)'],
  'status-muted': ['#8f96a0', '#6b727c'],
  'focus-ring': ['#8cc8ff', '#0a6fd1'],
  scrim: ['rgba(0,0,0,0.55)', 'rgba(17,19,22,0.32)'],
  'chart-1': ['#2593f6', '#096fd1'],
  'chart-2': ['#c8830d', '#b36e1c'],
  'chart-3': ['#07a19a', '#0b9488'],
  'chart-4': ['#b85bd0', '#9b3fbf'],
  'chart-grid': ['#2a2f36', '#e3e6ea'],
  'chart-axis': ['{text-tertiary}', '{text-tertiary}'],
  'shadow-popover': [
    '0 8px 28px rgba(0,0,0,0.45), 0 0 0 1px rgba(255,255,255,0.06)',
    '0 8px 28px rgba(17,19,22,0.12), 0 0 0 1px rgba(17,19,22,0.06)',
  ],
  'shadow-dialog': [
    '0 24px 64px rgba(0,0,0,0.55), 0 0 0 1px rgba(255,255,255,0.07)',
    '0 24px 64px rgba(17,19,22,0.18), 0 0 0 1px rgba(17,19,22,0.06)',
  ],
} as const;
export type DesktopToken = keyof typeof DESKTOP_TOKENS;
function desktopToken(name: DesktopToken, index: 0 | 1): string {
  const value = DESKTOP_TOKENS[name][index];
  return value.startsWith('{')
    ? desktopToken(value.slice(1, -1) as DesktopToken, index)
    : value;
}
/** The desktop's own pair; terminal defaults above never follow desktop styling. */
export const DESKTOP_DARK: [string, string] = [
  desktopToken('text-primary', 0),
  desktopToken('surface-1', 0),
];
export const DESKTOP_LIGHT: [string, string] = [
  desktopToken('text-primary', 1),
  desktopToken('surface-1', 1),
];
export function hexToRgb(value: string): RGB {
  const match = value.trim().match(/^#?([0-9a-f]+)$/i);
  const digits = match?.[1];
  if (!digits || digits.length % 3 || digits.length < 3 || digits.length > 12)
    throw new Error('not a hex color');
  const size = digits.length / 3;
  const scale = 2 ** (4 * size) - 1;
  return [0, 1, 2].map((index) =>
    Math.round(
      (parseInt(digits.slice(index * size, (index + 1) * size), 16) * 255) /
        scale,
    ),
  ) as RGB;
}
export function rgbToHex(rgb: RGB): string {
  return (
    '#' +
    rgb
      .map((channel) =>
        Math.max(0, Math.min(255, Math.round(channel)))
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}
/** Convert a CSS palette colour for native editors without discarding overlay alpha. */
export function cssColorHex(value: string): string | undefined {
  const raw = value.trim();
  if (/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(raw)) return raw;
  const match = raw.match(/^rgba?\(([\d\s,./]+)\)$/);
  if (!match) return undefined;
  const channels = match[1]!.match(/\d*\.?\d+/g)?.map(Number);
  if (!channels || (channels.length !== 3 && channels.length !== 4))
    return undefined;
  const color = rgbToHex(channels.slice(0, 3) as RGB);
  return channels.length === 4
    ? color +
        Math.round(Math.max(0, Math.min(1, channels[3]!)) * 255)
          .toString(16)
          .padStart(2, '0')
    : color;
}
export function parseColorSpec(spec: string): string | undefined {
  try {
    const value = spec.trim();
    if (value.startsWith('rgb:'))
      return rgbToHex(hexToRgb('#' + value.slice(4).replaceAll('/', '')));
    return rgbToHex(hexToRgb(value));
  } catch {
    return undefined;
  }
}
export function mix(a: string, b: string, amount: number): string {
  const from = hexToRgb(a);
  const to = hexToRgb(b);
  const ratio = Math.max(0, Math.min(1, amount));
  return rgbToHex(
    from.map(
      (channel, index) => channel + (to[index]! - channel) * ratio,
    ) as RGB,
  );
}
export function relativeLuminance(color: string): number {
  const [r, g, b] = hexToRgb(color).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function contrastRatio(a: string, b: string): number {
  const x = relativeLuminance(a);
  const y = relativeLuminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
export function mixWithFloor(
  fg: string,
  bg: string,
  amount: number,
  floor: number,
  surfaces: string[] = [],
): string {
  for (
    let ratio = amount;
    ratio > 0;
    ratio = Math.round((ratio - 0.05) * 10000) / 10000
  ) {
    const color = mix(fg, bg, ratio);
    if (
      [bg, ...surfaces].every(
        (surface) => contrastRatio(color, surface) >= floor,
      )
    )
      return color;
  }
  return rgbToHex(hexToRgb(fg));
}
// `color` itself when it reads at `floor` on `bg` and every surface; otherwise mixed
// toward black on a light background, or toward white on a dark one, 5% at a time,
// until it does. mixWithFloor only lightens toward the background, so it cannot help
// a colour that is too light to begin with.
export function readableColor(
  color: string,
  bg: string,
  floor: number,
  surfaces: string[] = [],
): string {
  const away = relativeLuminance(bg) < 0.5 ? '#ffffff' : '#000000';
  for (
    let amount = 0;
    amount < 1;
    amount = Math.round((amount + 0.05) * 10000) / 10000
  ) {
    const candidate = mix(color, away, amount);
    if (
      [bg, ...surfaces].every(
        (surface) => contrastRatio(candidate, surface) >= floor,
      )
    )
      return candidate;
  }
  return away;
}
export function fgSgr(color: string): string {
  return `\x1b[38;2;${hexToRgb(color).join(';')}m`;
}
export function bgSgr(color: string): string {
  return `\x1b[48;2;${hexToRgb(color).join(';')}m`;
}
export function sgrJoin(...codes: string[]): string {
  const parameters = codes
    .filter((code) => /^\x1b\[[\d;]*m$/.test(code))
    .map((code) => code.slice(2, -1))
    .filter(Boolean);
  return parameters.length ? '\x1b[' + parameters.join(';') + 'm' : '';
}
// The rainbow: blue → purple → red → orange, then back to blue. The frame runs it round
// the input box while the model works; the strokes of the welcome's mark are in its colours.
export const GRADIENT_STOPS: readonly [number, RGB][] = [
  [0, [8, 148, 255]],
  [0.3, [201, 89, 221]],
  [0.65, [255, 46, 84]],
  [0.9, [255, 144, 4]],
  [1, [8, 148, 255]],
];
// The stops for the frame on `bg`: each one that does not read at 3:1 is mixed, 5% at a time
// and at most 60%, toward black on a light background and toward white on a dark one.
export function frameStops(bg: string): [number, RGB][] {
  const toward =
    contrastRatio('#000000', bg) > contrastRatio('#ffffff', bg)
      ? '#000000'
      : '#ffffff';
  return GRADIENT_STOPS.map(([at, rgb]) => {
    const own = rgbToHex(rgb);
    let colour = own;
    let amount = 0;
    while (amount < 0.6 && contrastRatio(colour, bg) < 3) {
      amount = Math.round((amount + 0.05) * 10000) / 10000;
      colour = mix(own, toward, amount);
    }
    return [at, hexToRgb(colour)];
  });
}
// The colour at `u` (0–1, wrapping) along `stops`, channels truncated rather than rounded.
export function gradientAt(stops: readonly [number, RGB][], u: number): RGB {
  const at = ((u % 1) + 1) % 1;
  for (let index = 1; index < stops.length; index++) {
    const [p0, c0] = stops[index - 1]!;
    const [p1, c1] = stops[index]!;
    if (at <= p1) {
      const t = p1 > p0 ? (at - p0) / (p1 - p0) : 0;
      return c0.map((channel, i) =>
        Math.trunc(channel + (c1[i]! - channel) * t),
      ) as RGB;
    }
  }
  return stops.at(-1)![1];
}
// The frame's colour at `u` round its perimeter, on the current background.
export function rainbowAt(u: number): string {
  return fgSgr(rgbToHex(gradientAt(palette().rainbow_stops, u)));
}
// A colour given as RGB channels, such as a stroke of the welcome's mark.
export function rgbSgr(rgb: RGB): string {
  return fgSgr(rgbToHex(rgb));
}
// `COLORFGBG` names the background's colour slot last ("15;0"): 0–6 and 8 are dark.
export function colorfgbgIsLight(raw: string | undefined): boolean {
  const last = (raw ?? '').split(';').at(-1)?.trim() ?? '';
  if (!/^\d+$/.test(last)) return false;
  return ![0, 1, 2, 3, 4, 5, 6, 8].includes(Number(last));
}
// The built-in pair when the terminal cannot be asked: COLORFGBG, then dark.
export function fallbackColors(
  env: NodeJS.ProcessEnv = process.env,
): [string, string] {
  return colorfgbgIsLight(env.COLORFGBG) ? DEFAULT_LIGHT : DEFAULT_DARK;
}
export interface Palette {
  text: string;
  dim: string;
  faint: string;
  em: string;
  panel_bg: string;
  sel_bg: string;
  line: string;
  outline: string;
  fg_hex: string;
  bg_hex: string;
  is_dark: boolean;
  green: string;
  yellow: string;
  red: string;
  blue: string;
  /** Built-ins and calls. Magenta, so they are not the cyan of a keyword. */
  call: string;
  call_hex: string;
  reset: string;
  read_bg: string;
  write_bg: string;
  think_bg: string;
  agent_bg: string;
  read_bg_hex: string;
  write_bg_hex: string;
  /**
   * The write green as text, such as a folder's trust: the green slot, darkened on a
   * light background and lightened on a dark one as far as it takes to read at 4.5:1
   * on the background and on every surface here.
   */
  write_hex: string;
  think_bg_hex: string;
  agent_bg_hex: string;
  // Thinking rows: blue, the terminal's own slot; dimmed for an expanded header.
  reason: string;
  reason_dim: string;
  reason_hi: string;
  // A call the model can fix itself: no lamp, dim and struck through.
  muted_strike: string;
  // The frame's rainbow: the gradient stops as drawn on this background.
  rainbow: string[];
  rainbow_stops: [number, RGB][];
}
export function buildPalette(
  fgHex: string,
  bgHex: string,
  slots: Record<number, RGB> = {},
): Palette {
  const fg = rgbToHex(hexToRgb(fgHex));
  const bg = rgbToHex(hexToRgb(bgHex));
  const dark = relativeLuminance(bg) < 0.5;
  const tints = {
    read_bg: mix(bg, rgbToHex(slots[4] ?? [92, 120, 255]), 0.15),
    write_bg: mix(bg, rgbToHex(slots[2] ?? [60, 160, 90]), 0.15),
    think_bg: mix(bg, rgbToHex(slots[5] ?? [175, 95, 175]), 0.15),
    agent_bg: mix(bg, rgbToHex(slots[14] ?? [0, 205, 205]), 0.15),
  };
  const panel = mix(bg, fg, 0.06);
  const surfaces = [panel, ...Object.values(tints)];
  const rainbowStops = frameStops(bg);
  return {
    text: fgSgr(fg),
    dim: fgSgr(mixWithFloor(fg, bg, 0.35, 4.5, surfaces)),
    faint: fgSgr(mixWithFloor(fg, bg, 0.55, 3, surfaces)),
    em: fgSgr(mix(fg, dark ? '#ffffff' : '#000000', 0.45)),
    panel_bg: bgSgr(panel),
    sel_bg: bgSgr(mix(bg, fg, 0.16)),
    line: fgSgr(mix(bg, fg, 0.22)),
    outline: fgSgr(mix(bg, fg, 0.4)),
    fg_hex: fg,
    bg_hex: bg,
    is_dark: dark,
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    red: '\x1b[31m',
    blue: '\x1b[36m',
    call: '\x1b[35m',
    call_hex: mixWithFloor('#c026d3', bg, 0.15, 4.5, surfaces),
    reset: RESET,
    read_bg: bgSgr(tints.read_bg),
    write_bg: bgSgr(tints.write_bg),
    think_bg: bgSgr(tints.think_bg),
    agent_bg: bgSgr(tints.agent_bg),
    read_bg_hex: tints.read_bg,
    write_bg_hex: tints.write_bg,
    write_hex: readableColor(
      rgbToHex(slots[2] ?? [60, 160, 90]),
      bg,
      4.5,
      surfaces,
    ),
    think_bg_hex: tints.think_bg,
    agent_bg_hex: tints.agent_bg,
    reason: '\x1b[34m',
    reason_dim: '\x1b[2;34m',
    reason_hi: '\x1b[94m',
    muted_strike: '\x1b[2;9m',
    rainbow: rainbowStops.slice(0, -1).map(([, rgb]) => fgSgr(rgbToHex(rgb))),
    rainbow_stops: rainbowStops,
  };
}
/** One desktop palette supplies CSS tokens and the embedded terminal's live ground. */
export function buildDesktopPalette(theme: 'dark' | 'light'): Palette & {
  desktop: Readonly<Record<DesktopToken, string>>;
} {
  const index = theme === 'dark' ? 0 : 1;
  return {
    ...buildPalette(...(theme === 'dark' ? DESKTOP_DARK : DESKTOP_LIGHT)),
    desktop: Object.fromEntries(
      (Object.keys(DESKTOP_TOKENS) as DesktopToken[]).map((name) => [
        name,
        desktopToken(name, index),
      ]),
    ) as Record<DesktopToken, string>,
  };
}
let current = buildPalette(...DEFAULT_DARK);
// Bumped on every palette swap, so caches of painted rows know to drop their entries.
let paletteEpoch = 0;
export function palette(): Palette {
  return current;
}
export function paletteRev(): number {
  return paletteEpoch;
}
export function setPalette(value: Palette): void {
  current = value;
  paletteEpoch++;
}
export type LampState = 'running' | 'ok' | 'error' | 'wait' | 'none';
/** Changes each time a running lamp does, bright to dim and back. */
export function lampPhase(now = Date.now()): number {
  return Math.floor(now / 575);
}
// The lamp's colour alone, so a tinted row can put its background in the same SGR
// (`sgrJoin(bg, lampSgr(state))`); '' for a lamp that is not lit.
export function lampSgr(state: LampState, now = Date.now()): string {
  const p = palette();
  return state === 'running'
    ? lampPhase(now) % 2
      ? sgrJoin('\x1b[2m', p.yellow)
      : p.yellow
    : state === 'ok'
      ? p.green
      : state === 'error'
        ? p.red
        : state === 'wait'
          ? p.blue
          : '';
}
// One lamp: yellow and blinking while it runs, green done, red failed, cyan waiting for
// you. A lamp that is not lit is a blank that keeps the column.
export function statusLight(state: LampState, now = Date.now()): string {
  const sgr = lampSgr(state, now);
  return sgr ? sgr + '●' + palette().reset : ' ';
}

// The sixteen ANSI colours a device screen may ask for, drawn from the current palette so
// they read on this background in both dark and light. A cell's colour number lands here;
// nowhere else may a terminal colour be minted.
//   0..7 base   8..15 bright   16..231 6×6×6 cube   232..255 grey ramp
// The cube and the ramp, and a truecolour cell, collapse onto the nearest of the sixteen in
// their hue; a background is matched with the backgrounds, which are not the text colours.
const ANSI_BASE: [number, number, number][] = [
  [60, 76, 92], // 0 black: a dark grey that still reads on a light background
  [214, 84, 84], // 1 red
  [92, 184, 110], // 2 green
  [214, 168, 74], // 3 yellow
  [96, 140, 224], // 4 blue
  [196, 120, 200], // 5 magenta
  [90, 184, 196], // 6 cyan
  [196, 204, 212], // 7 white: a light grey that still reads on a dark background
];
function ansiSlot(
  slot: number,
  fg: [number, number, number],
): [number, number, number] {
  const base = ANSI_BASE[slot % 8]!;
  if (slot < 8) return base;
  // A bright slot is its base lifted halfway toward this palette's foreground
  return [
    Math.round((base[0] + fg[0]) / 2),
    Math.round((base[1] + fg[1]) / 2),
    Math.round((base[2] + fg[2]) / 2),
  ];
}
// A screen asks for these cell by cell: the sixteen are worked out once for each palette.
interface AnsiSlots {
  of: Palette;
  text: RGB[];
  under: RGB[];
  fg: string[];
  bg: string[];
  /** The slot of each colour met so far, as text and as a background. */
  met: Record<'text' | 'background', Map<number, number>>;
}
let ansiSlots: AnsiSlots | undefined;
function ansi(): AnsiSlots {
  const p = palette();
  if (ansiSlots?.of === p) return ansiSlots;
  const all = (towards: string): RGB[] =>
    Array.from({ length: 16 }, (_, slot) => ansiSlot(slot, hexToRgb(towards)));
  const text = all(p.fg_hex);
  const under = all(p.bg_hex);
  return (ansiSlots = {
    of: p,
    text,
    under,
    fg: text.map((rgb) => fgSgr(rgbToHex(rgb))),
    bg: under.map((rgb) => bgSgr(rgbToHex(rgb))),
    met: { text: new Map(), background: new Map() },
  });
}
/** What xterm shows for a number of the cube or of the grey ramp. */
function numberedColour(number: number): RGB {
  if (number >= 232) {
    const grey = 8 + (number - 232) * 10;
    return [grey, grey, grey];
  }
  const level = (step: number) => (step === 0 ? 0 : 55 + step * 40);
  const at = number - 16;
  return [
    level(Math.floor(at / 36)),
    level(Math.floor(at / 6) % 6),
    level(at % 6),
  ];
}
/** The slots without a hue: black and white, plain and bright. */
const GREYS = [0, 7, 8, 15];
/** Where a colour lies on the wheel: 0 red, 2 green, 4 blue, up to 6. */
function hueOf([r, g, b]: RGB): number {
  const max = Math.max(r, g, b);
  const span = max - Math.min(r, g, b);
  if (max === r) return ((g - b) / span + 6) % 6;
  return max === g ? 2 + (b - r) / span : 4 + (r - g) / span;
}
const HUES = [1, 2, 3, 4, 5, 6].map((slot) => ({
  at: hueOf(ANSI_BASE[slot]!),
  own: [slot, slot + 8],
  orGrey: [slot, slot + 8, ...GREYS],
}));
// Distance alone would give a dark green the dark grey and a dark blue the green: a colour
// keeps its hue, a grey stays a grey, and only what lies between may become either.
function nearestSlot(rgb: RGB, slots: RGB[]): number {
  const [r, g, b] = rgb;
  const span = Math.max(r, g, b) - Math.min(r, g, b);
  let among = GREYS;
  if (span >= 32) {
    const at = hueOf(rgb);
    const away = (hue: { at: number }) =>
      Math.min(Math.abs(hue.at - at), 6 - Math.abs(hue.at - at));
    let hue = HUES[0]!;
    for (const other of HUES) if (away(other) < away(hue)) hue = other;
    among = span >= 64 ? hue.own : hue.orGrey;
  }
  let best = 7;
  let distance = Infinity;
  for (const slot of among) {
    const c = slots[slot]!;
    const d =
      (c[0] - r) * (c[0] - r) +
      (c[1] - g) * (c[1] - g) +
      (c[2] - b) * (c[2] - b);
    if (d < distance) {
      distance = d;
      best = slot;
    }
  }
  return best;
}
/**
 * A cell's colour as one of the sixteen slots, or -1 for the screen's own. `mode` is what
 * a cell reports: 0 default, 0x01000000 one of the sixteen (`31`, `92`), 0x02000000 one
 * of the 256 (`38;5;n`), 0x03000000 direct RGB. Nothing kept from this may outlive the
 * palette (`paletteRev()`).
 */
export function terminalColorSlot(
  mode: number,
  value: number,
  layer: 'text' | 'background',
): number {
  if (mode === 0) return -1;
  const direct = mode === 0x03000000;
  if (!direct && value < 16) return value;
  const { text, under, met } = ansi();
  const known = met[layer];
  const key = direct ? value + 256 : value;
  let slot = known.get(key);
  if (slot === undefined) {
    const rgb: RGB = direct
      ? [(value >> 16) & 255, (value >> 8) & 255, value & 255]
      : numberedColour(value);
    slot = nearestSlot(rgb, layer === 'text' ? text : under);
    // A picture can have a colour for every cell
    if (known.size >= 20_000) known.clear();
    known.set(key, slot);
  }
  return slot;
}
export function terminalAnsiFg(slot: number): string {
  return slot < 0 ? palette().text : ansi().fg[slot]!;
}
/** The sixteen slots as text colours, hex: the xterm.js panel themes itself with these. */
export function terminalAnsiHex(): string[] {
  return ansi().text.map(rgbToHex);
}
export function terminalAnsiBg(slot: number): string {
  return slot < 0 ? '' : ansi().bg[slot]!;
}
/**
 * The colour of a cell's text on its background slot, '' for the screen's own. Colours that
 * differ on the device can meet once there are only sixteen, and a device takes the page
 * for dark, so text that is hard to read there changes: plain or grey text to the softest
 * grey that reads, and a colour, which has a meaning, to the other shade of its hue and
 * only when it would vanish to a grey.
 */
export function terminalTextOver(slot: number, bgSlot: number): string {
  if (slot < 0 && bgSlot < 0) return '';
  const { text, under, fg } = ansi();
  const ground = bgSlot < 0 ? palette().bg_hex : rgbToHex(under[bgSlot]!);
  const reads = (at: number) =>
    contrastRatio(at < 0 ? palette().fg_hex : rgbToHex(text[at]!), ground);
  const own = reads(slot);
  const plain = slot < 0 || GREYS.includes(slot);
  let ink = slot;
  if (own < (plain ? 3 : 2)) {
    const greys = GREYS.toSorted((a, b) => reads(a) - reads(b));
    const grey = greys.find((at) => reads(at) >= 3);
    if (!plain && reads(slot ^ 8) >= 2) ink = slot ^ 8;
    else if (plain && grey !== undefined) ink = grey;
    else if (own < (plain ? 2 : 1.6)) ink = grey ?? greys.at(-1)!;
  }
  return ink < 0 ? '' : fg[ink]!;
}
/** A background slot's colour for what is drawn in a cell: a shape, or text kept unseen. */
export function terminalShape(slot: number): string {
  return fgSgr(rgbToHex(ansi().under[slot]!));
}
