import type { Message } from './types';

/** The row of the transcript that a line of the window's own follows. */
export interface NoticeAnchor {
  /** Its id; null is the top of a conversation without rows. */
  id: string | null;
  /** Set while the line was put after a row that goes: an answer being written, a call at work, a mark of the running application. */
  passing?: {
    id: string;
    /** The last stored row before it, and how many rows on from there it stood. */
    after: string | null;
    steps: number;
    /** The runtime's own rows between that one and it: they can stay when it goes. */
    between?: string[];
    /** What is stored in its place, if anything is: the answer or the command, or the result of this call. */
    becomes?: 'row' | { call: string };
  };
}

/** `stream-…`, `interrupted-…`, `failure-…`: the runtime's own rows, a word and a random id. */
const OWN_ROW =
  /^[a-z]+(?:-[a-z]+)*-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** A stored row keeps its id for good. A call has the id of its answer and its own until its result is there. */
const isStored = ({ id, parentId }: Message): boolean =>
  !OWN_ROW.test(id) && !(parentId && id.startsWith(`${parentId}:`));

/** The last row of a transcript, without the window's own lines, as the place of a new one. */
export function lastRow(rows: readonly Message[]): NoticeAnchor {
  const last = rows.at(-1);
  if (!last || isStored(last)) return { id: last?.id ?? null };
  const at = rows.findLastIndex(isStored);
  const becomes = last.tool
    ? { call: last.tool.id }
    : last.role === 'assistant' || last.shell
      ? ('row' as const)
      : undefined;
  return {
    id: last.id,
    passing: {
      id: last.id,
      after: rows[at]?.id ?? null,
      steps: rows.length - 1 - at,
      between: rows.slice(at + 1, -1).map(({ id }) => id),
      ...(becomes ? { becomes } : {}),
    },
  };
}
/**
 * The place in the transcript as it is now. A passing row leaves it to what is stored in its place,
 * and else to the last row before it that is still there. A stored row that is gone, as after a switch to another
 * branch, takes the line with it.
 */
export function anchorNow(
  anchor: NoticeAnchor,
  rows: readonly Message[],
  atWork: boolean,
): NoticeAnchor {
  const { passing } = anchor;
  if (!passing) return anchor;
  const { id, after, steps, between = [], becomes } = passing;
  const there = (one: string) => rows.some((row) => row.id === one);
  if (there(id)) return { id, passing };
  const at = between.findLastIndex(there);
  const left = between[at] ?? after;
  // The runtime's own row can go as well, when the runtime does
  const back: NoticeAnchor =
    at < 0
      ? { id: after }
      : {
          id: left,
          passing: {
            id: between[at]!,
            after,
            steps,
            between: between.slice(0, at),
          },
        };
  if (!becomes) return back;
  const before = rows.findIndex((row) => row.id === after);
  const next =
    becomes !== 'row'
      ? rows.find((row) => row.tool?.id === becomes.call)
      : after === null || before >= 0
        ? rows[before + steps]
        : undefined;
  if (next && (next.tool || next.shell || next.role === 'assistant')) {
    const place = lastRow([next]);
    return place.passing
      ? { id: next.id, passing: { ...place.passing, after, steps, between } }
      : place;
  }
  // It may be stored a moment later
  return atWork ? { id: left, passing } : back;
}
