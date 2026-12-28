import type { Terminal } from '@xterm/xterm';

/** The code face and size the settings give (theme.ts), as the terminals and the editor read them. */
export function codeType(): { fontFamily: string; fontSize: number } {
  const root = getComputedStyle(document.documentElement);
  return {
    fontFamily: root.getPropertyValue('--mono').trim(),
    fontSize: Number.parseFloat(root.getPropertyValue('--code-size')) || 13,
  };
}

/** The attributes of the root element a change of theme, text size or code font shows on. */
export const TYPE_ATTRIBUTES = ['style', 'data-theme', 'data-code-font'];

/**
 * Calls back once the code face's file is loaded, if it was not. xterm and Monaco measure a
 * character when they are given a face; a bundled face that is still being read is measured as
 * the fallback that stands in for it, so they have to measure again.
 */
export function onCodeFontLoaded(loaded: () => void): void {
  const { fontFamily, fontSize } = codeType();
  const font = `${fontSize}px ${fontFamily}`;
  if (!fontFamily || document.fonts.check(font)) return;
  // A file that cannot be read leaves the fallback, which is measured already.
  void document.fonts.load(font).then(loaded, () => {});
}

/** Gives the terminal the code face and size, and calls back when its cells may have changed. */
export function applyCodeType(terminal: Terminal, resized: () => void): void {
  const { fontFamily, fontSize } = codeType();
  if (fontFamily) terminal.options.fontFamily = fontFamily;
  terminal.options.fontSize = fontSize;
  resized();
}

/** xterm measures again only when the face it is given is another one. */
export function measureAgain(terminal: Terminal): void {
  const { fontFamily } = terminal.options;
  terminal.options.fontFamily = 'monospace';
  terminal.options.fontFamily = fontFamily;
}
