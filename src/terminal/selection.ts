// A part of a terminal's screen that the person adds to a message as a file: the window writes it, and the engine
// reads the screen's rows back, where the edge can break a saved secret in two.
import type { ScreenRows } from '../secrets.js';

/** Between the selected text and where it comes from. */
export const SELECTION_SOURCE = '\n\n--- terminal capture source ---\n';

export interface SelectionSource {
  capturedGeometry: { cols: number; rows: number };
  /** Zero-based buffer cells; the end is exclusive. */
  capturedBufferRange: { start: { x: number; y: number } };
}
export function selectionFile(text: string, source: SelectionSource): string {
  // On Windows a selection's rows end with \r\n
  return `${text.replace(/\r\n/g, '\n')}${SELECTION_SOURCE}${JSON.stringify(source, null, 2)}`;
}
/** The rows of the selections among a message's files. */
export function selectedScreen(files: string): ScreenRows | undefined {
  const found: ScreenRows[] = [];
  for (const file of files.split('\n</attachment>')) {
    const at = file.lastIndexOf(SELECTION_SOURCE);
    if (at === -1) continue;
    try {
      const { capturedGeometry, capturedBufferRange } = JSON.parse(
        file.slice(at + SELECTION_SOURCE.length),
      ) as SelectionSource;
      const { cols } = capturedGeometry;
      const { x } = capturedBufferRange.start;
      if (x < 0 || x > cols || cols > 10_000) continue;
      const opened = file.lastIndexOf('<attachment name=', at);
      const text = file.slice(file.indexOf('\n', opened) + 1, at);
      // It can begin inside a row, which reached the edge all the same
      found.push({ cols, rows: ' '.repeat(x) + text });
    } catch {
      /* A file that only looks like one. */
    }
  }
  return found.length
    ? {
        cols: Math.min(...found.map(({ cols }) => cols)),
        rows: found.map(({ rows }) => rows).join('\n'),
      }
    : undefined;
}
