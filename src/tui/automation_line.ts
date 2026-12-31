// The goal and the loops of the conversation, in view while they hold: how they stand on one
// line above the input box, and at the right end of the box's top edge what the goal is with
// what to press or type now. The frame says what the model does, so there is no word for it
// here. The desktop does not show these rows.
import { terminalText } from '../ink/components/markdown_renderer.js';
import { lampSgr, palette } from '../ink/theme.js';
import { stringWidth, stripAnsi, truncate } from '../ink/string_width.js';
import type { AutomationView } from '../session_automation.js';
import type { GoalWait } from '../session_goal.js';
import { clockTime, waitWords } from '../session_automation_text.js';
import { formatElapsed } from './status_rows.js';

const SUMMARY_CELLS = 60;
/** The most and the least that the name of a job takes which a goal waits for. */
const JOB_CELLS = 40;
const LEAST_JOB = 12;
/** Fewer cells than this say nothing of a goal. */
const LEAST_SUMMARY = 6;

/** How long the goal has been active, as the line shows it: it draws anew when this changes. */
export function goalClock(view: AutomationView | undefined): string {
  const ms = view?.goal?.ms ?? 0;
  return ms >= 1000 ? formatElapsed(Math.floor(ms / 1000)) : '';
}
// The first of these that fits, else none.
function firstFit(room: number, choices: string[]): string {
  return choices.find((one) => stringWidth(stripAnsi(one)) <= room) ?? '';
}
/**
 * `◎ goal active · 2m 14s   ↻ 2 loops active · next run 14:53`. A goal that is reviewed or waits
 * for background jobs is active, and one without budget is paused: the conversation has said
 * more. A lamp blinks only while a turn works for it: between turns the screen is drawn once a
 * second, and a turn that waits for you (`still`) does not work. A goal that waits for background
 * jobs says for which, and when a turn looks at them next: `waits for j3 npm test · next look 15:33`.
 * One whose request failed says on what, and when it is made again. Without room the name is cut, then
 * the loops leave, and of the name only the job's number stays; what it waits for leaves last.
 */
export function automationStatus(
  view: AutomationView,
  room: number,
  { still = false, now = Date.now() } = {},
): string {
  const p = palette();
  const lamp = (works: boolean): string =>
    works && !still ? lampSgr('running', now) : p.yellow;
  const part = (mark: string, words: string, time: string): string =>
    `${mark}${p.reset} ${p.text}${words}${p.reset}${time ? `${p.dim} · ${time}${p.reset}` : ''}`;
  const goal = (time: boolean): string => {
    if (!view.goal) {
      if (view.unreadableGoal) return part(`${p.red}◎`, 'goal unreadable', '');
      return '';
    }
    const { status, doing } = view.goal;
    return part(
      (status === 'paused' ? lampSgr('wait') : lamp(doing === 'turn')) + '◎',
      `goal ${status}`,
      time ? goalClock(view) : '',
    );
  };
  const loops = (time: boolean): string => {
    const { length } = view.loops;
    if (!length) return '';
    const busy = view.loops.find((loop) => loop.phase !== 'waiting');
    // One that runs now, or waits for the turn to end, has no next time yet
    const next = Math.min(
      ...view.loops.map((loop) => loop.next).filter((at) => at > now),
    );
    return part(
      (busy ? lamp(busy.phase === 'running') : lampSgr('ok')) + '↻',
      `${length === 1 ? 'loop' : `${length} loops`} active`,
      time && Number.isFinite(next) ? `next run ${clockTime(next, now)}` : '',
    );
  };
  const line = (...parts: string[]): string =>
    parts.filter(Boolean).join('   ');
  const waits = view.goal?.waits;
  const waiting = (
    wait: GoalWait,
    name: (job: string) => string,
    time = true,
  ): string =>
    `${goal(time)}${p.dim} · ${waitWords(wait, undefined, name, now)}${p.reset}`;
  /** The line with what the goal waits for, where its name has room to say something. */
  const named = (rest: string): string[] => {
    if (!waits) return [];
    const words = (cells: number): string =>
      line(
        waiting(waits, (job) => truncate(terminalText(job), cells)),
        rest,
      );
    // Measured with one cell of it: without any, what sets it off is not there either
    const cells = Math.min(
      JOB_CELLS,
      room - stringWidth(stripAnsi(words(1))) + 1,
    );
    const least = Math.min(
      LEAST_JOB,
      stringWidth(terminalText(waits.trouble ?? waits.jobs[0]!)),
    );
    return cells >= least ? [words(cells)] : [];
  };
  const short = (): string[] => {
    if (!waits) return [];
    // A failure has no short name: when it is tried again says enough
    const number = (job: string) =>
      waits.trouble === undefined ? terminalText(job).split(' ')[0]! : '';
    return [
      waiting(waits, number),
      waiting(waits, number, false),
      ...(waits.trouble === undefined
        ? [waiting({ jobs: waits.jobs }, number, false)]
        : []),
    ];
  };
  return firstFit(room, [
    ...named(loops(true)),
    ...named(loops(false)),
    ...named(''),
    ...short(),
    line(goal(true), loops(true)),
    line(goal(true), loops(false)),
    line(goal(false), loops(false)),
    goal(false),
  ]);
}
/**
 * `goal: Move the parser to the new API · esc pauses`, or `/loop lists them` with loops only.
 * Without room the hint of an active goal leaves first, then the summary is cut; that of a paused one
 * says how it goes on, and stays. While the summary of a long
 * objective is on its way there is only the hint. `hint`: a command to type goes with `typed` too,
 * where esc does something else first; under a card, which has all keys, there is `none`.
 */
export function automationWords(
  view: AutomationView,
  room: number,
  hint: 'none' | 'typed' | 'all' = 'all',
): string {
  const p = palette();
  const faint = (text: string): string => `${p.faint}${text}${p.reset}`;
  if (!view.goal) {
    if (view.unreadableGoal) {
      const next = '/goal clear';
      const summary = terminalText(view.unreadableGoal);
      const lead = 'goal unreadable: ';
      const words = (cells: number): string =>
        `${p.red}${lead}${p.reset}${p.text}${truncate(summary, cells)}${p.reset}`;
      const cut = room - lead.length - stringWidth(` · ${next}`);
      return firstFit(room, [
        ...(hint !== 'none'
          ? [
              words(SUMMARY_CELLS) + faint(` · ${next}`),
              ...(cut >= LEAST_SUMMARY
                ? [words(cut) + faint(` · ${next}`)]
                : []),
              faint(`goal unreadable · ${next}`),
              faint(next),
            ]
          : []),
        words(SUMMARY_CELLS),
        ...(room >= lead.length + LEAST_SUMMARY
          ? [words(room - lead.length)]
          : []),
      ]);
    }
    return view.loops.length && hint !== 'none'
      ? firstFit(room, [faint('/loop lists them')])
      : '';
  }
  const { status, outOfBudget } = view.goal;
  const active = status === 'active';
  const next = active
    ? 'esc pauses'
    : outOfBudget
      ? '/goal edit --budget N'
      : '/goal resume';
  const hinted = hint === 'all' || (hint === 'typed' && !active);
  const summary = terminalText(view.goal.title);
  if (!summary) return hinted ? firstFit(room, [faint(next)]) : '';
  const lead = 'goal: ';
  const words = (cells: number): string =>
    `${p.dim}${lead}${p.reset}${p.text}${truncate(summary, cells)}${p.reset}`;
  /** What is left of the summary beside the hint. */
  const cut = room - lead.length - stringWidth(` · ${next}`);
  return firstFit(room, [
    ...(hinted ? [words(SUMMARY_CELLS) + faint(` · ${next}`)] : []),
    ...(hinted && !active
      ? [
          ...(cut >= LEAST_SUMMARY ? [words(cut) + faint(` · ${next}`)] : []),
          faint(next),
        ]
      : []),
    words(SUMMARY_CELLS),
    ...(room >= lead.length + LEAST_SUMMARY ? [words(room - lead.length)] : []),
  ]);
}
