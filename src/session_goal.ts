// A conversation's goal: the record that is saved, what changes it, and how it is read back.
// Nothing here runs: session_automation.ts decides when, and saves what these functions return.
// The desktop's window imports this file, so it takes nothing from Node.
import { spacedCommand } from './tui/slash_commands.js';
import type { Usage } from './types.js';

export type GoalStatus = 'active' | 'paused' | 'complete' | 'impossible';
/** Who or what paused a goal. */
export type PauseCause =
  | 'user'
  | 'model'
  | 'interrupt'
  | 'closed'
  | 'crashed'
  | 'switched'
  | 'branch'
  | 'blocked'
  | 'stalled'
  | 'review'
  | 'error'
  | 'hook'
  | 'budget';
export interface GoalPause {
  by: PauseCause;
  /** What caused it, as a plain English fragment: the endpoint's error, a hook's words. */
  reason: string;
  at: number;
}
/** What a review can say of a goal. `limit`: a limit written in the objective was reached. */
export const VERDICTS = [
  'complete',
  'continue',
  'blocked',
  'impossible',
  'limit',
] as const;
export type Verdict = (typeof VERDICTS)[number];
export interface GoalReview {
  turn: number;
  model: string;
  verdict: Verdict;
  reason: string;
}
export interface SessionGoal {
  /** New for each goal: a result that belongs to another one changes nothing. */
  id: string;
  objective: string;
  /** A few words for a long objective, from the model that names sessions. */
  title?: string;
  status: GoalStatus;
  /** Set while it is paused, and only then. */
  pause?: GoalPause;
  turns: number;
  tokens: number;
  budget?: number;
  /** How long it has been active, in milliseconds. */
  ms: number;
  /** A turn of it has ended and no review of that turn has. */
  owed?: boolean;
  /**
   * The last turn that began was the goal's own: it started the turn, or was resumed in it. Still
   * set once that turn is over, it was cut short, and nothing goes on with it by itself.
   */
  cut?: boolean;
  /** The last of them, oldest first. */
  reviews: GoalReview[];
  /** Set, also to 0, while the last review could not be read: how many in a row since it was resumed. */
  unread?: number;
}
/** A goal as one objective of it: what a turn, a review or a title belongs to. */
export type GoalRef = Pick<SessionGoal, 'id' | 'objective'>;

/** Whether a prompt is `/goal` with what follows it. */
export const isGoalPrompt = (prompt: string): boolean =>
  /^\/goal(?:\s|$)/.test(spacedCommand(prompt));

/** Turns of the goal in a row without a successful tool call that pause it. */
export const MOST_IDLE_TURNS = 3;
/** Reviews in a row that could not be read, each asked for twice, that pause it. */
export const MOST_UNREAD_REVIEWS = 3;
/** The causes whose words are Circle's own; the others bring theirs. */
export const PAUSE_REASONS = {
  user: 'you paused it',
  model: 'the model paused it at your request',
  interrupt: 'you stopped it',
  closed: 'Circle was closed',
  crashed: 'Circle ended unexpectedly',
  switched: 'you left the conversation',
  branch: 'you went to another branch of the conversation',
  stalled: `${MOST_IDLE_TURNS} turns in a row without a successful tool call`,
  budget: 'token budget reached',
  hook: 'a hook stopped the turn',
} as const satisfies Partial<Record<PauseCause, string>>;

/** Causes that come from what the person did, who knows of them. */
const PERSONS = new Set<PauseCause>([
  'user',
  'model',
  'interrupt',
  'closed',
  'switched',
  'branch',
]);
/** Whether a goal was paused by something the person has not done, and may not have seen. */
export const pausedItself = (
  pause: Pick<GoalPause, 'by'> | undefined,
): boolean => !!pause && !PERSONS.has(pause.by);

/** Why a goal pauses that no review could be read of; what went wrong with the last of them stands between. */
export const UNREAD_REASON = `${MOST_UNREAD_REVIEWS} reviews in a row could not be read`;
export const HOW_TO_RESUME = '/goal resume goes on with it';

/** The `code` of a refused line whose words go back to the input box, also in the desktop's window. */
export const GOAL_TEXT_REFUSED = 'goal-text-refused';
/** A goal or a loop that is not changed as asked, and why. */
export class AutomationRefused extends Error {
  readonly code: string;
  /** `typed`: the line holds words worth keeping. */
  constructor(
    message: string,
    readonly typed = false,
  ) {
    super(message);
    this.name = 'AutomationRefused';
    this.code = typed ? GOAL_TEXT_REFUSED : 'goal-refused';
  }
}

export function newGoal(objective: string, budget?: number): SessionGoal {
  return {
    id: crypto.randomUUID(),
    objective,
    status: 'active',
    turns: 0,
    tokens: 0,
    ...(budget === undefined ? {} : { budget }),
    ms: 0,
    reviews: [],
  };
}
export function pausedGoal(
  goal: SessionGoal,
  by: PauseCause,
  reason: string,
  at = Date.now(),
): SessionGoal {
  return { ...goal, status: 'paused', pause: { by, reason, at } };
}
/** A saved goal as its conversation finds it when it opens. An orderly end saves it as paused: one that is still active was left by a Circle that was killed. */
export function openedGoal(goal: SessionGoal): SessionGoal {
  return goal.status === 'active'
    ? pausedGoal(goal, 'crashed', PAUSE_REASONS.crashed)
    : goal;
}
export function activeGoal(goal: SessionGoal): SessionGoal {
  const { pause: _pause, unread, owed, ...rest } = goal;
  return {
    ...rest,
    status: 'active',
    // What a turn that was cut short was at comes before a review
    ...(owed && !goal.cut ? { owed } : {}),
    ...(unread === undefined ? {} : { unread: 0 }),
  };
}
/**
 * Another text or budget for a paused goal. Its turns, tokens and time stay. What was said of
 * the text before, its title and its reviews, is not about the new one and goes.
 */
export function editedGoal(
  goal: SessionGoal,
  change: { objective?: string; budget?: number | null },
): SessionGoal {
  const next = { ...goal };
  if (change.budget === null) delete next.budget;
  else if (change.budget !== undefined) next.budget = change.budget;
  if (change.objective === undefined || change.objective === goal.objective)
    return next;
  delete next.title;
  delete next.owed;
  delete next.unread;
  return { ...next, objective: change.objective, reviews: [] };
}
/** The goal with a review of it. Only `complete`, `impossible` and `limit` end it. */
export function reviewedGoal(
  goal: SessionGoal,
  review: GoalReview,
): SessionGoal {
  const { owed: _owed, unread: _unread, ...rest } = goal;
  return {
    ...rest,
    status:
      review.verdict === 'complete' || review.verdict === 'limit'
        ? 'complete'
        : review.verdict === 'impossible'
          ? 'impossible'
          : goal.status,
    reviews: [...goal.reviews, review],
  };
}
/** The goal after a review that could not be read: it goes on, as one that is not met yet. */
export function unreadGoal(goal: SessionGoal): SessionGoal {
  const { owed: _owed, ...rest } = goal;
  return { ...rest, unread: (goal.unread ?? 0) + 1 };
}
export function sameGoal(
  a: GoalRef | undefined,
  b: GoalRef | undefined,
): boolean {
  return !!a && !!b && a.id === b.id && a.objective === b.objective;
}
export function outOfBudget(
  goal: Pick<SessionGoal, 'budget' | 'tokens'> | undefined,
): boolean {
  return goal?.budget !== undefined && goal.tokens >= goal.budget;
}
/** What a request costs a goal: the input its endpoint did not read from a cache, and the output. */
export function goalTokens(usage: Usage): number {
  // An endpoint that counts what it read from its cache beside the input shows it by reading
  // more from there than its input holds (request_budget.ts)
  const input =
    usage.cache_read_tokens > usage.input_tokens
      ? usage.input_tokens + (usage.cache_write_tokens ?? 0)
      : usage.input_tokens - usage.cache_read_tokens;
  return input + usage.output_tokens;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
const CAUSES = new Set<string>([
  'user',
  'model',
  'interrupt',
  'closed',
  'crashed',
  'switched',
  'branch',
  'blocked',
  'stalled',
  'review',
  'error',
  'hook',
  'budget',
] satisfies PauseCause[]);
export interface UnreadableGoalLocation {
  database?: string;
  sessionId?: string;
}

/** Thrown when a saved `session_goals` row cannot be parsed in the current format. */
export class UnreadableGoalError extends Error {
  readonly raw: string;
  readonly database?: string;
  readonly sessionId?: string;
  constructor(reason: string, raw: string, location?: UnreadableGoalLocation) {
    const where = location
      ? [
          location.database ? `database=${location.database}` : undefined,
          location.sessionId
            ? `session_goals.session_id=${location.sessionId}`
            : undefined,
        ]
          .filter(Boolean)
          .join(', ')
      : '';
    super(
      `${reason}${where ? ` (${where})` : ''}; raw session_goals.goal: ${raw}`,
    );
    this.name = 'UnreadableGoalError';
    this.raw = raw;
    this.database = location?.database;
    this.sessionId = location?.sessionId;
  }
}

/**
 * Reads a saved goal record in the current format. Throws `UnreadableGoalError` when the
 * record cannot be parsed or uses an unsupported pre-1.27 format, rather than treating it as absent.
 */
export function readGoal(
  saved: string,
  location?: UnreadableGoalLocation,
): SessionGoal {
  let value: unknown;
  try {
    value = JSON.parse(saved);
  } catch (error) {
    throw new UnreadableGoalError(
      `Could not read saved session goal: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      saved,
      location,
    );
  }
  if (!record(value))
    throw new UnreadableGoalError(
      'Could not read saved session goal: record is not a JSON object',
      saved,
      location,
    );
  const { id, objective, status, pause } = value;
  if (typeof id !== 'string' || !id.trim())
    throw new UnreadableGoalError(
      'Could not read saved session goal: missing id (pre-1.27 format is not supported)',
      saved,
      location,
    );
  if (typeof objective !== 'string' || !objective.trim())
    throw new UnreadableGoalError(
      'Could not read saved session goal: missing objective',
      saved,
      location,
    );
  if (!['active', 'paused', 'complete', 'impossible'].includes(String(status)))
    throw new UnreadableGoalError(
      `Could not read saved session goal: unsupported status ${JSON.stringify(status)}`,
      saved,
      location,
    );
  if (typeof value.reason === 'string')
    throw new UnreadableGoalError(
      'Could not read saved session goal: pre-1.27 format with top-level reason is not supported',
      saved,
      location,
    );
  const goal: SessionGoal = {
    id,
    objective,
    ...(typeof value.title === 'string' && value.title
      ? { title: value.title }
      : {}),
    status: status as GoalStatus,
    turns: count(value.turns),
    tokens: count(value.tokens),
    ...(count(value.budget) ? { budget: count(value.budget) } : {}),
    ms: count(value.ms),
    ...(value.owed === true ? { owed: true } : {}),
    ...(value.cut === true ? { cut: true } : {}),
    ...(typeof value.unread === 'number'
      ? { unread: count(value.unread) }
      : {}),
    reviews: (Array.isArray(value.reviews) ? value.reviews : [])
      .filter(
        (row): row is GoalReview =>
          record(row) &&
          VERDICTS.includes(row.verdict as Verdict) &&
          typeof row.reason === 'string',
      )
      .map((row) => ({
        turn: count(row.turn),
        model: String(row.model ?? ''),
        verdict: row.verdict,
        reason: row.reason,
      })),
  };
  if (goal.status !== 'paused') return goal;
  if (
    !record(pause) ||
    !CAUSES.has(String(pause.by)) ||
    typeof pause.reason !== 'string'
  )
    throw new UnreadableGoalError(
      'Could not read saved session goal: paused goal is missing pause details',
      saved,
      location,
    );
  return pausedGoal(
    goal,
    pause.by as PauseCause,
    pause.reason,
    count(pause.at),
  );
}

export type GoalCommand =
  | { do: 'status' | 'pause' | 'resume' | 'clear' }
  | { do: 'set'; objective: string; budget?: number }
  | { do: 'edit'; objective?: string; budget?: number | null };
const CONTROLS: Record<string, 'status' | 'pause' | 'resume' | 'clear'> = {
  status: 'status',
  pause: 'pause',
  resume: 'resume',
  clear: 'clear',
  stop: 'clear',
  off: 'clear',
  reset: 'clear',
  none: 'clear',
  cancel: 'clear',
};
/** The text of a goal, which every request that reviews it holds. */
export function checkObjective(text: string): string {
  return text;
}
/** `[--budget N] [--] TEXT`, as `/goal` and `/goal edit` take it. */
function textAndBudget(
  typed: string,
  usage: string,
  removable = false,
): { text: string; budget?: number | null } {
  let text = typed;
  let budget: number | null | undefined;
  if (text.startsWith('--budget')) {
    const option = /^--budget(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(text);
    const amount = option?.[1] ?? '';
    budget = removable && amount === 'none' ? null : Number(amount);
    if (
      budget !== null &&
      (!/^\d+$/.test(amount) || !Number.isSafeInteger(budget) || budget < 1)
    )
      throw new AutomationRefused(usage, true);
    text = option?.[2] ?? '';
  }
  text = checkObjective(text.replace(/^--(?:\s+|$)/, '').trim());
  return { text, ...(budget === undefined ? {} : { budget }) };
}
/** What was typed after `/goal`. */
export function parseGoalCommand(args: string): GoalCommand {
  const typed = args.trim();
  if (!typed) return { do: 'status' };
  const [, word = '', rest = ''] = /^(\S+)\s*([\s\S]*)$/.exec(typed)!;
  if (word === 'edit') {
    const usage = 'usage: /goal edit [--budget TOKENS|none] [OBJECTIVE]';
    const { text, budget } = textAndBudget(rest, usage, true);
    if (!text && budget === undefined) throw new AutomationRefused(usage, true);
    return {
      do: 'edit',
      ...(text ? { objective: text } : {}),
      ...(budget === undefined ? {} : { budget }),
    };
  }
  if (Object.hasOwn(CONTROLS, word)) {
    // `resume please` must not take the place of the goal it means
    if (rest)
      throw new AutomationRefused(
        'a goal that starts with a control word needs -- · /goal -- OBJECTIVE',
        true,
      );
    return { do: CONTROLS[word]! };
  }
  const usage = 'usage: /goal --budget TOKENS OBJECTIVE';
  const { text, budget } = textAndBudget(typed, usage);
  if (!text) throw new AutomationRefused(usage, true);
  return {
    do: 'set',
    objective: text,
    ...(typeof budget === 'number' ? { budget } : {}),
  };
}
/** Whether a prompt is a `/goal` that says itself what a new goal is, so that what comes with it is beside it. */
export function setsGoal(prompt: string): boolean {
  if (!isGoalPrompt(prompt)) return false;
  try {
    return (
      parseGoalCommand(spacedCommand(prompt).slice('/goal'.length)).do === 'set'
    );
  } catch {
    return false;
  }
}

/** What a goal waits for before it goes on. */
export interface GoalWait {
  /** Background jobs that the model started, by the names that the person knows: `j3 npm test`. */
  jobs: string[];
  /** When a turn of the goal looks at them although none has ended. Without it none does. */
  next?: number;
  /** Instead of jobs: what the last request failed on, which is made again at `next`. */
  trouble?: string;
}
/** A goal as it is told: to a person who asks for it, in a notice, to a program. */
export interface GoalReport {
  objective: string;
  /** A long objective in a few words, for a line that need not repeat all of it. */
  title?: string;
  status: GoalStatus;
  pause?: GoalPause;
  turns: number;
  tokens: number;
  budget?: number;
  ms: number;
  /** The last review of this objective. */
  review?: Pick<GoalReview, 'verdict' | 'reason'>;
  waits?: GoalWait;
}
export function goalReport(goal: SessionGoal, ms = goal.ms): GoalReport {
  const { objective, status, pause, turns, tokens, budget } = goal;
  const review = goal.reviews.at(-1);
  return {
    objective,
    status,
    ...(pause ? { pause } : {}),
    turns,
    tokens,
    ...(budget === undefined ? {} : { budget }),
    ms,
    ...(review
      ? { review: { verdict: review.verdict, reason: review.reason } }
      : {}),
  };
}
