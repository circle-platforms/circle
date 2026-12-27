const SYNC_ON = '\x1b[?2026h';
const SYNC_OFF = '\x1b[?2026l';

interface Shift {
  /** The rows of the screen that move together, counted from 0. */
  top: number;
  bottom: number;
  /** How far: positive moves them up, as when newer rows come in below. */
  by: number;
  /** What the terminal shows once they have moved. */
  after: string[];
}

// The rows a frame shares with the one before it, some rows higher or lower: what a turned
// wheel or a new line at the end of the conversation does. The terminal can move them itself.
function shiftOf(before: string[], rows: string[]): Shift | undefined {
  if (before.length !== rows.length) return undefined;
  const changed = rows.filter((row, index) => row !== before[index]).length;
  if (changed < 4) return undefined;
  // A row that is there twice, an empty one above all, does not tell where it went.
  const at = new Map<string, number>();
  before.forEach((row, index) => at.set(row, at.has(row) ? -1 : index));
  const votes = new Map<number, number>();
  rows.forEach((row, index) => {
    const was = at.get(row) ?? -1;
    if (was >= 0 && was !== index)
      votes.set(was - index, (votes.get(was - index) ?? 0) + 1);
  });
  let by = 0;
  for (const [offset, count] of votes)
    if (count > (votes.get(by) ?? 0)) by = offset;
  if (!by) return undefined;
  let first = -1;
  let last = -1;
  rows.forEach((row, index) => {
    if (row !== before[index + by] || row === before[index]) return;
    if (first < 0) first = index;
    last = index;
  });
  if (first < 0) return undefined;
  const top = by > 0 ? first : first + by;
  const bottom = by > 0 ? last + by : last;
  const after = before.map((row, index) =>
    index < top || index > bottom
      ? row
      : index + by >= top && index + by <= bottom
        ? before[index + by]!
        : '',
  );
  // Moving is worth it only when it leaves fewer rows to write.
  return rows.filter((row, index) => row !== after[index]).length + 1 < changed
    ? { top, bottom, by, after }
    : undefined;
}

export class ScreenRenderer {
  private previous: string[] = [];
  private previousParked = '';
  // Whether the terminal shows its cursor. Forgetting the rows does not change that.
  private cursorShown = false;
  constructor(private write: (text: string) => void) {}
  render(rows: string[], cursor?: { row: number; col: number }): void {
    let output = '';
    let shown = this.previous;
    const shift = shiftOf(shown, rows);
    if (shift) {
      // The colours go first: the rows that open up take the current background.
      output += `\x1b[0m\x1b[${shift.top + 1};${shift.bottom + 1}r\x1b[${Math.abs(shift.by)}${shift.by > 0 ? 'S' : 'T'}\x1b[r`;
      shown = shift.after;
    }
    let written = 0;
    for (let index = 0; index < Math.max(rows.length, shown.length); index++) {
      const row = rows[index] || '';
      // Erase before writing: after a full-width row the cursor sits on the last cell with
      // the wrap pending, and a trailing EL would erase that cell again on real terminals.
      if (row !== shown[index]) {
        output += `\x1b[${index + 1};1H\x1b[K` + row;
        written++;
      }
    }
    // Writing rows takes the cursor along, and a terminal can draw in the middle of a frame
    // that reaches it in pieces: shown, it would jump about the screen while the wheel turns.
    if (output && this.cursorShown) output = '\x1b[?25l' + output;
    // Park the real cursor on the composer's own (the IME anchors its candidates there);
    // with no composer on screen it hides, or it stays wherever the paint left it.
    const parked = cursor
      ? `\x1b[${cursor.row};${cursor.col}H\x1b[?25h`
      : '\x1b[?25l';
    if (output || parked !== this.previousParked) output += parked;
    // Several rows are one frame: a terminal that knows the marks shows them at once instead
    // of catching the frame between an erased row and its text. The others ignore them.
    if (output)
      this.write(shift || written > 1 ? SYNC_ON + output + SYNC_OFF : output);
    this.previous = [...rows];
    this.previousParked = parked;
    this.cursorShown = Boolean(cursor);
  }
  invalidate(): void {
    this.previous = [];
    this.previousParked = '';
  }
}
