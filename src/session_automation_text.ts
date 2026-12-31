import {
  outOfBudget,
  PAUSE_REASONS,
  type GoalPause,
  type GoalReport,
  type GoalWait,
  type PauseCause,
} from './session_goal.js';

/** What a line about a goal is for. */
export type GoalEvent =
  | 'status'
  | 'set'
  | 'paused'
  | 'resumed'
  | 'edited'
  | 'reviewed'
  | 'unread'
  | 'retry'
  | 'ended'
  | 'cleared';
export type AutomationNotice =
  | {
      kind: 'goal';
      event: GoalEvent;
      /** The model did it, at the person's request, or the desktop, which started again after a crash. */
      by?: 'model' | 'restart' | 'returned';
      goal?: GoalReport;
      /** The objective a new one took the place of, or the one that was cleared. */
      was?: string;
      /** Set when a saved `session_goals` row could not be read. */
      unreadable?: string;
    }
  | {
      kind: 'loops';
      loops: { id: string; prompt: string; interval?: string; due: number }[];
    }
  | { kind: 'started'; id: string; prompt: string }
  | {
      kind: 'stopped' | 'finished';
      id: string;
      reason?: string;
      reasonFromRuntime?: boolean;
    };

type Words = (key: string, values?: Record<string, string | number>) => string;
const english: Words = (key, values) =>
  key.replace(/\{(\w+)\}/g, (token, k) => String(values?.[k] ?? token));

// `16.7M` is read at a glance; 16713015 is not.
const compact = (value: number): string =>
  value >= 1_000_000
    ? `${(value / 1_000_000).toFixed(1)}M`
    : value >= 10_000
      ? `${(value / 1000).toFixed(1)}k`
      : String(value);
/** `2m 14s`: how long a goal has been active. */
export function duration(ms: number, t: Words): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return t('{seconds}s', { seconds });
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? t('{minutes}m {seconds}s', { minutes, seconds: seconds % 60 })
    : t('{hours}h {minutes}m', {
        hours: Math.floor(minutes / 60),
        minutes: minutes % 60,
      });
}
/** `14:57` on this computer's clock, with the day when it is another one. */
export function clockTime(at: number, now = Date.now()): string {
  const two = (value: number): string => String(value).padStart(2, '0');
  const time = new Date(at);
  const day =
    time.toDateString() === new Date(now).toDateString()
      ? ''
      : `${two(time.getMonth() + 1)}-${two(time.getDate())} `;
  return `${day}${two(time.getHours())}:${two(time.getMinutes())}`;
}
/** Words of the model, the endpoint and hooks stay as they are; Circle's own follow the language. */
const BROUGHT = new Set<PauseCause>(['blocked', 'error', 'hook']);
export function pauseReason(
  { by, reason }: Pick<GoalPause, 'by' | 'reason'>,
  t: Words,
): string {
  const own = by in PAUSE_REASONS && PAUSE_REASONS[by as 'user'];
  // What follows Circle's words, such as the last review's reason, is not Circle's
  if (own && reason.startsWith(own)) return t(own) + reason.slice(own.length);
  return BROUGHT.has(by) ? reason : ownWords(reason, t);
}
/** `review failed · model returned an empty response`: what failed, and how, are both Circle's. */
const ownWords = (reason: string, t: Words): string =>
  reason
    .split(' · ')
    .map((part) => t(part))
    .join(' · ');
/** When a loop runs next: a time that is not in the future means that it runs, or waits for the turn to end. */
export function loopDue(due: number, t: Words = english): string {
  return due > Date.now()
    ? t('next run {time}', { time: clockTime(due) })
    : t('due now');
}
/** `waits for j3 npm test and 2 more · next look 15:33`, with no more cells than `cut` lets the name have. */
export function waitWords(
  { jobs, next, trouble }: GoalWait,
  t: Words = english,
  cut: (name: string) => string = (name) => name,
  now = Date.now(),
): string {
  if (trouble !== undefined)
    return [
      cut(ownWords(trouble, t)),
      t('tries again {time}', { time: clockTime(next ?? now, now) }),
    ]
      .filter(Boolean)
      .join(' · ');
  const job = cut(jobs[0] ?? '');
  const more = jobs.length - 1;
  return [
    more > 0
      ? t('waits for {job} and {more} more', { job, more })
      : t('waits for {job}', { job }),
    next === undefined
      ? ''
      : t('next look {time}', { time: clockTime(next, now) }),
  ]
    .filter(Boolean)
    .join(' · ');
}
/** The commands that do something for a goal as it is now. */
function goalCommands(goal: GoalReport, t: Words): string {
  switch (goal.status) {
    case 'active':
      return '/goal pause · /goal clear';
    case 'paused':
      return outOfBudget(goal)
        ? `${t('/goal edit --budget N')} · /goal clear`
        : '/goal resume · /goal edit · /goal clear';
    default:
      return `${t('/goal OBJECTIVE')} · /goal clear`;
  }
}
function goalText(
  notice: Extract<AutomationNotice, { kind: 'goal' }>,
  t: Words,
): string {
  const { event, goal, was, unreadable } = notice;
  if (event === 'cleared' && unreadable)
    return `${t('unreadable goal cleared')} · ${unreadable}`;
  if (unreadable) return `${t('goal unreadable')} · ${unreadable}`;
  if (event === 'cleared' && was) return `${t('goal cleared')} · ${was}`;
  if (!goal) return t('no goal');
  if (notice.by === 'restart')
    return t('Circle ended unexpectedly and started again · the goal goes on');
  if (notice.by === 'returned')
    return t('this conversation is back · the goal goes on');
  if (notice.by === 'model') {
    if (event === 'paused') return t('goal paused by the model');
    if (event === 'resumed') return t('goal resumed by the model');
    if (event === 'edited')
      return `${t('goal changed by the model')} · ${goal.objective}`;
  }
  // The conversation has the whole text from when it was set: a long one is not said again
  const whole = event === 'status' || event === 'set' || event === 'edited';
  const state = `${t('goal ' + goal.status)} · ${(!whole && goal.title) || goal.objective}`;
  if (event === 'set' && was !== undefined)
    return `${state}\n${t('replaced the paused goal')} · ${was}`;
  if (event === 'set') return state;
  const usage = t(
    goal.turns === 1
      ? '{turns} turn · {tokens} tokens'
      : '{turns} turns · {tokens} tokens',
    {
      turns: goal.turns,
      tokens:
        goal.budget === undefined
          ? compact(goal.tokens)
          : `${compact(goal.tokens)}/${compact(goal.budget)}`,
    },
  );
  if (event === 'edited')
    return [state, usage, goalCommands(goal, t)].join('\n');
  const paused = goal.pause && pauseReason(goal.pause, t);
  const limit =
    goal.status === 'complete' && goal.review?.verdict === 'limit'
      ? t('ended by its own limit')
      : '';
  if (event === 'unread')
    return [
      state,
      usage,
      t('the review could not be read, so the goal goes on'),
    ].join('\n');
  if (event === 'retry')
    return [state, usage, goal.waits ? waitWords(goal.waits, t) : ''].join(
      '\n',
    );
  const said = goal.review?.reason ?? '';
  const status = event === 'status';
  return [
    state,
    // The record of an earlier version has no time
    status && goal.ms >= 1000 ? `${usage} · ${duration(goal.ms, t)}` : usage,
    paused,
    status && goal.waits ? waitWords(goal.waits, t) : '',
    limit,
    // Not twice: a pause can end with what the last review said
    said && !paused?.endsWith(said) && (status || !paused)
      ? status
        ? `${t('last review')} · ${said}`
        : said
      : '',
    status ? goalCommands(goal, t) : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Whether the person took a goal away that had not ended, or paused it: a job that ends starts no turn then. */
export const goalWent = (notice: AutomationNotice): boolean =>
  notice.kind === 'goal' &&
  ((notice.event === 'cleared' && !!notice.was) || notice.event === 'paused');

/** Localize the controls and counts; preserve objectives, evidence and model output. */
export function automationText(
  notice: AutomationNotice,
  t: Words = english,
): string {
  switch (notice.kind) {
    case 'goal':
      return goalText(notice, t);
    case 'loops':
      return (
        notice.loops
          .map((l) =>
            [
              l.id,
              l.interval ?? t('adaptive'),
              loopDue(l.due, t),
              l.prompt,
            ].join(' · '),
          )
          .join('\n') || t('no session loops')
      );
    case 'started':
      return t('started loop {id} · {prompt}', {
        id: notice.id,
        prompt: notice.prompt,
      });
    case 'stopped':
      return [
        t('stopped loop {id}', { id: notice.id }),
        notice.reason && notice.reasonFromRuntime
          ? ownWords(notice.reason, t)
          : notice.reason,
      ]
        .filter(Boolean)
        .join(' · ');
    case 'finished':
      return t('loop {id} finished', { id: notice.id });
  }
}
