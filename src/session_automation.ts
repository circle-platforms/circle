// Drives the goal and the loops of one open conversation: what starts next, what a turn or a
// review changes, who may stop or resume it. The record itself and its transitions are in
// session_goal.ts, the questions to the model in automation_review.ts.
import { randomUUID } from 'node:crypto';
import { formatEvery, parseEvery } from './schedule.js';
import { fallbackTitle, GOAL_TURN } from './session_title.js';
import { escapeReminder } from './reminder_tag.js';
import { ModelCompletionFailure } from './model_completion.js';
import { passesAt } from './passing_failure.js';
import {
  asData,
  askInterval,
  askVerdict,
  OutdatedAnswer,
  UnusableReply,
  type GoalAnswer,
  type Asking,
  type SideQuestion,
} from './automation_review.js';
import {
  activeGoal,
  AutomationRefused,
  checkObjective,
  editedGoal,
  goalReport,
  goalTokens,
  MOST_IDLE_TURNS,
  newGoal,
  openedGoal,
  outOfBudget,
  parseGoalCommand,
  PAUSE_REASONS,
  pausedItself,
  pausedGoal,
  reviewedGoal,
  sameGoal,
  type GoalPause,
  type GoalRef,
  type GoalReport,
  type GoalWait,
  type PauseCause,
  type SessionGoal,
  HOW_TO_RESUME,
  MOST_UNREAD_REVIEWS,
  UNREAD_REASON,
  unreadGoal,
  UnreadableGoalError,
} from './session_goal.js';
import type { CheckpointStore } from './checkpoint_store.js';
import type { Message, ModelResponse, Usage } from './types.js';
import type { AutomationNotice, GoalEvent } from './session_automation_text.js';

/** Who changes a goal by an action of theirs. The runtime's own reasons are in `PauseCause`. */
export type Actor = 'user' | 'model';
/**
 * What started a turn, when no message of the person did: the goal, a loop, or the notice of a
 * background job that ended.
 */
export type TurnSource = 'goal' | 'loop' | 'notice';
/** What is known of a turn when it starts. */
export interface TurnFacts {
  source?: TurnSource;
  /** When the last message of the person that this turn has read was sent. */
  personAt?: number;
  /** What ended it, when it failed. */
  failure?: unknown;
}
/** A hook kept an automatic prompt from the model. */
export class PromptHeldByHook extends Error {
  /** `stop`: it said `continue: false`, which ends one run; a block refuses the prompt itself. */
  constructor(
    readonly reason: string,
    readonly stop: boolean,
  ) {
    super(reason);
  }
}

/** What the goal and the loops are doing now, for a screen that keeps it in view. */
export interface AutomationView {
  /** Not there once it has ended. */
  goal?: {
    id: string;
    objective: string;
    /** The objective in a few words, for where there is no room for all of it; '' until they come. */
    title: string;
    status: 'active' | 'paused';
    pause?: GoalPause;
    /** Resuming is refused until its budget is raised. */
    outOfBudget: boolean;
    /** What an active goal is at: its turn, a review, waiting for background jobs or for the endpoint, or about to go on. */
    doing?: 'turn' | 'review' | 'jobs' | 'retry' | 'next';
    waits?: GoalWait;
    turns: number;
    tokens: number;
    budget?: number;
    /** How long it has been active, up to now. */
    ms: number;
  };
  /** Set when a saved `session_goals` row exists for this session but cannot be parsed. */
  unreadableGoal?: string;
  loops: {
    id: string;
    prompt: string;
    phase: 'running' | 'scheduling' | 'waiting';
    next: number;
    every?: string;
  }[];
}

/** A turn that nobody typed. */
export interface AutomaticTurn {
  /** None for a message that Circle or an extension sends in the place of the person. */
  source?: TurnSource;
  /** None for a turn that only reads the notices of background jobs. */
  prompt?: string;
  /** The text whose `@file` parts are attached: a job's title or a review can hold an `@` too. */
  mentions?: string;
  /** The id of the message that the prompt becomes, for finding it again. */
  id?: string;
}
/** The conversation as the automation needs it. */
export interface AutomationHost {
  sessionId: string;
  store: Pick<CheckpointStore, 'goal' | 'setGoal'>;
  /** The name of the model in use. */
  model(): string;
  /** The messages that the model reads now: a summary stands for the ones it took the place of. */
  context(): Message[];
  /** Harness.ask: a question beside the turns, asked of the conversation as it is. */
  ask(question: SideQuestion): Promise<ModelResponse>;
  /** This process may write to the conversation. */
  writable(): boolean;
  /** A message of the person waits for its turn. */
  messageWaits(): boolean;
  /** A turn, a compaction or a command of the person's runs. */
  busy(): boolean;
  /** The background jobs the model started that still run, a line for each. */
  jobs(): string[];
  /** The same jobs as the person knows them: `j3 npm test`. */
  jobNames(): string[];
  /** A background job has ended and its notice starts a turn. */
  noticeWaits(): boolean;
  run(turn: AutomaticTurn): Promise<unknown>;
  /** Sends the messages that wait. */
  sendWaiting(): Promise<unknown> | undefined;
  /** Stop the turn under way; messages that wait are kept and sent. */
  stopTurn(): void;
  notice(message: AutomationNotice): void;
  /** The text with the name of each saved secret in the place of its value. */
  redact(text: string): string;
  /** A long text in a few words, or nothing when it could not be had. */
  summary?(text: string): Promise<string | undefined>;
  /** The view changed without a turn or a notice that says so. */
  changed?(): void;
  /** Nothing is left to do here. */
  idle?(): void;
}

interface Loop {
  id: string;
  prompt: string;
  every?: number;
  due: number;
  needsInterval: boolean;
}
type StepName =
  'work' | 'check' | 'notice' | 'lastWords' | 'message' | 'review' | 'loop';
/** What happens next. `nothing`: something else goes first, and wakes this when it has ended. */
type Step =
  | { do: 'nothing' }
  | { do: 'wait'; until: number }
  | { do: 'loop'; loop: Loop }
  | { do: Exclude<StepName, 'loop'>; goal: SessionGoal };
/** The turn under way. */
interface Turn extends TurnFacts {
  /** The goal or loop that it stops with. A turn of the person's has none. */
  owner?: string;
  /** The goal it is work for: its tokens and what it did count there. */
  work?: GoalRef;
  /** The id of the goal that the request under way counts for. */
  payer?: string;
  step?: StepName;
  /** A tool call of it succeeded. */
  acted?: boolean;
  /** An answer of the model came in it. */
  answered?: boolean;
  /** It was stopped with its owner: how it ends says nothing. */
  halted?: boolean;
  /** When the model paused the goal in this turn: the message it did that for can resume it too. */
  pausedAt?: number;
  /** The message of the person that this turn has looked with for what to tell the model of the goal. */
  told?: number;
}

const MINUTE = 60_000;
/** How long a goal that waits for background jobs leaves between looks at them, after the first: the last of these from then on. */
const LATER_CHECKS = [60 * MINUTE, 120 * MINUTE];
/** The looks after which a goal that nobody attends only waits, and the tries after which it gives up. */
const MOST_CHECKS_ALONE = 3;
const MOST_TRIES_ALONE = 5;
/** How long a goal leaves between tries while its requests fail: the last of these from then on. */
const RETRY_AFTER = [1, 2, 5, 10, 30].map((minutes) => minutes * MINUTE);
/** The time that an active goal has worked is saved so often: a crash loses no more of it. */
const SAVE_TIME_AFTER = 5 * MINUTE;
/**
 * A job's notice starts a turn of its own a second after the job has ended. Where nothing does
 * that (after esc, or without a screen) an active goal starts it.
 */
const NOTICE_GRACE_MS = 2_000;
/** The kind of the message that tells the model of the goal. */
const GOAL_NOTE = 'goal-note';
/** Why a goal is paused, for the model, where PAUSE_REASONS speaks to the person. */
const PAUSED_FOR_MODEL: Partial<Record<PauseCause, string>> = {
  user: 'the user paused it',
  model: 'you paused it at the request of the user',
  interrupt: 'the user stopped it',
  switched: 'the user left the conversation',
  branch: 'the user went to another branch of the conversation',
};
/** How the notes on a goal start that no longer hold once it goes on again. */
const IS_PAUSED = 'This conversation has a goal, and it is paused: ';
const IS_OVER = 'The goal that this conversation worked toward ';
const IS_UNREADABLE =
  'This conversation has a saved goal row in session_goals that could not be read. ';
const LAST_WORDS =
  'The token budget of this goal is spent, and this is the last request made for it. Do not call a tool: no call is run. Say what is done, what is left, and the next step.';

/** What the last review said may follow on a line of its own. */
const workOn = (objective: string): string => GOAL_TURN + objective;
const LAST_REVIEW = 'Last review: ';
/** What had happened to a goal that goes on by itself, and what its model cannot know: no notice says that its jobs are gone. */
const MEANWHILE = {
  restart: 'Circle ended unexpectedly meanwhile and has started again.',
  returned: 'Another Circle had this conversation meanwhile.',
};
const GONE_JOBS =
  'No background job from before is followed any more: no notice of one will come, and what it ran may have stopped or may still be running.';
/** What can follow the objective in that prompt, and in a summary that quotes it (compaction_message.ts). */
const AFTER_OBJECTIVE = new RegExp(
  `^(?:$|\\n(?:${LAST_REVIEW}|${MEANWHILE.restart}|${MEANWHILE.returned}|\\[attached|</user_message>))`,
);
/** Whether a message gives the model the goal's text, whole and as it is now. */
function gives(message: Message, objective: string): boolean {
  const { internal, content, inlined, tool_calls } = message;
  if (internal === GOAL_NOTE)
    return content.includes(asData('goal', objective));
  if (internal === 'goal' || internal === 'summary')
    return content
      .slice(0, inlined?.start)
      .split(workOn(objective))
      .slice(1)
      .some((after) => AFTER_OBJECTIVE.test(after));
  // The model changed it to that itself
  return !!tool_calls?.some(
    ({ name, args }) =>
      name === 'goal' && String(args.objective).trim() === objective,
  );
}

/** Whether a message says that the goal rests, or that there is none any more. */
const rests = ({ internal, content }: Message): boolean =>
  (internal === GOAL_NOTE &&
    (content.includes(IS_PAUSED) ||
      content.includes(IS_OVER) ||
      content.includes(IS_UNREADABLE))) ||
  (internal === 'goal' && content === LAST_WORDS);
/** Whether a message sets the model to work toward some goal, or says that it is paused. */
const speaksOfGoal = ({ internal, content, tool_calls }: Message): boolean =>
  internal === 'goal' ||
  internal === GOAL_NOTE ||
  (internal === 'summary' && content.includes(workOn(''))) ||
  !!tool_calls?.some(({ name, args }) => name === 'goal' && args.objective);

function firstCheck(): number {
  const minutes = Number(process.env.CIRCLE_GOAL_CHECKIN_MINUTES || 30);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : 30) * MINUTE;
}
function delayTo(until: number): number {
  return Math.max(0, Math.min(2_147_483_647, until - Date.now()));
}
/**
 * An error in one line, as a pause gives it, with the endpoint's own words when it has them.
 * `hide` takes the values of saved secrets out, before the line's blanks change one of them.
 */
function causeOf(error: unknown, hide: (text: string) => string): string {
  let text = error instanceof Error ? error.message : String(error);
  const said =
    error instanceof ModelCompletionFailure && error.providerError?.message;
  if (said && !text.includes(said)) text += ` · ${said}`;
  return hide(text).replace(/\s+/g, ' ').trim() || 'unknown error';
}

/** Drives one owned, open conversation. Timers never survive its runtime. */
export class SessionAutomation {
  private goal?: SessionGoal;
  private readonly loops = new Map<string, Loop>();
  /** Since when the goal is active: the part of its time that is not saved yet. */
  private since?: number;
  private turn?: Turn;
  /** What a turn was started for here, until the run that holds it has ended. */
  private running?: { owner: string; step: StepName; halted: boolean };
  /** The last turn that ended was stopped with its goal or loop. */
  private lastHalted = false;
  /** The turn that ended last was work for the goal, and whether the goal itself began it. */
  private lastWorked = false;
  private lastOwn = false;
  /** A question to the model beside the turns. */
  private asking?: { control: AbortController; review: boolean };
  private timer?: NodeJS.Timeout;
  private acting = false;
  private closed = false;
  private activeLoop?: Loop;
  /** A loop ran last: the goal goes before it now. */
  private looped = false;
  /** Turns in a row without a successful tool call. */
  private idleTurns = 0;
  /**
   * The goal waits for these background jobs from then on, and has looked at them so often, last at
   * `since`. `asked`: no review said that it has to.
   */
  private waiting?: {
    from: number;
    since: number;
    checks: number;
    jobs: string[];
    asked?: boolean;
  };
  /** The last wait that no review asked for, while nothing has changed since: the next one goes on with its looks. */
  private idled?: SessionAutomation['waiting'];
  /** What the goal does next failed so often in a row for something that passes, and is tried again at that time. */
  private retry?: { at: number; tries: number; reason: string };
  /** The most turns and the most time that the goal's own text allows, by its last review. */
  private limit?: GoalAnswer['limit'];
  /** Whether the conversation may hold a word of a goal, once somebody has looked. */
  private spoken?: boolean;
  private mostChecks = Infinity;
  private mostTries = Infinity;
  private toldWait = '';
  /** The wait that a pause ended: a resumed goal goes on with it. */
  private held?: SessionAutomation['waiting'];
  /** The person has said something since the goal was paused. */
  private saidMeanwhile = false;
  /** The jobs of the goal went without a notice, and the model has not been told yet. */
  private cutBy?: keyof typeof MEANWHILE;
  private saver?: NodeJS.Timeout;
  private noticeDue = 0;
  /** The budget ran out outside a turn of the goal: its last request is still to be made. */
  private lastWords = false;
  /** The goal whose few words are on their way: until they come it is shown without any. */
  private naming?: GoalRef;
  /** Subagents and workflow jobs at work, each with what the turn that started it had. */
  private readonly workers = new Map<string, Pick<Turn, 'owner' | 'payer'>>();

  /** Reason a saved session_goals row could not be read on open, if any. */
  private unreadableGoal?: string;

  constructor(private readonly host: AutomationHost) {
    let saved: SessionGoal | undefined;
    try {
      saved = host.store.goal(host.sessionId);
    } catch (error) {
      if (!(error instanceof UnreadableGoalError)) throw error;
      this.unreadableGoal = error.message;
      return;
    }
    this.goal = saved && openedGoal(saved);
    if (!this.goal || this.goal === saved) return;
    try {
      host.store.setGoal(host.sessionId, this.goal);
    } catch {
      /* It reads as paused the next time too. */
    }
  }

  // -- what others read --

  get live(): boolean {
    return (
      this.loops.size > 0 || this.goal?.status === 'active' || this.lastWords
    );
  }
  get report(): GoalReport | undefined {
    const goal = this.goal;
    if (!goal) return undefined;
    const title = shortTitle(goal);
    return {
      ...goalReport(goal, this.elapsed),
      ...(goal.objective.trim().endsWith(title) ? {} : { title }),
      ...(this.wait ? { waits: this.wait } : {}),
    };
  }
  get view(): AutomationView {
    return {
      ...(this.goalView ? { goal: this.goalView } : {}),
      ...(this.unreadableGoal ? { unreadableGoal: this.unreadableGoal } : {}),
      loops: Array.from(this.loops.values(), (loop) => ({
        id: loop.id,
        prompt: loop.prompt,
        phase:
          loop !== this.activeLoop
            ? ('waiting' as const)
            : loop.needsInterval
              ? ('scheduling' as const)
              : ('running' as const),
        next: loop.due,
        every: loop.every ? formatEvery(loop.every) : undefined,
      })),
    };
  }
  private get goalView(): AutomationView['goal'] {
    const view = goalView(this.goal, this.elapsed);
    if (!view) return undefined;
    if (sameGoal(this.goal, this.naming)) view.title = '';
    if (view.status === 'paused') return view;
    return {
      ...view,
      doing: this.turn?.work
        ? 'turn'
        : this.asking?.review
          ? 'review'
          : this.wait?.trouble !== undefined
            ? 'retry'
            : this.waiting
              ? 'jobs'
              : 'next',
      ...(this.wait ? { waits: this.wait } : {}),
    };
  }
  /** What an active goal waits for between its turns. */
  private get wait(): GoalWait | undefined {
    if (
      this.goal?.status !== 'active' ||
      this.turn?.work ||
      this.asking?.review
    )
      return undefined;
    if (this.retry && this.retry.at > Date.now())
      return { jobs: [], trouble: this.retry.reason, next: this.retry.at };
    if (!this.waiting) return undefined;
    const jobs = this.host.jobNames();
    if (!jobs.length) return undefined;
    const next = this.checkAt(this.waiting);
    return {
      // The one that was started last is the one it is at; a server was there before
      jobs: [...jobs].reverse(),
      ...(next === Infinity ? {} : { next }),
    };
  }
  /** Nobody is there to ask or to stop it: it does not look at a job that never ends for ever, or ask an endpoint that is gone. */
  alone(): void {
    this.mostChecks = MOST_CHECKS_ALONE;
    this.mostTries = MOST_TRIES_ALONE;
  }
  /** The loops as Stop hooks are told of them. */
  get scheduled() {
    return Array.from(this.loops.values(), ({ id, prompt, due, every }) => ({
      id,
      prompt,
      next_run: due,
      interval_ms: every,
    }));
  }
  /**
   * Nobody needs to be told that the turn has ended: it was the goal's own, and the goal goes on, or
   * it has said itself why the goal does not.
   */
  get tellsEnd(): boolean {
    return (
      (this.lastOwn && this.goal?.status === 'active') ||
      (this.lastWorked && pausedItself(this.goal?.pause))
    );
  }
  /** A review of the goal is under way: what is no hurry waits for what it says. */
  get reviews(): boolean {
    return this.asking?.review === true;
  }
  /** The last turn that began was the goal's own and was cut short: only a resumed goal goes on. */
  get cutShort(): boolean {
    return this.goal?.cut === true;
  }
  /**
   * Runs a turn that somebody else starts. One that is stopped here, with its goal, has nothing to
   * give and has not failed.
   */
  async unlessStopped<T>(run: () => Promise<T>): Promise<T | undefined> {
    this.lastHalted = false;
    try {
      return await run();
    } catch (error) {
      if (this.lastHalted) return undefined;
      throw error;
    }
  }
  private get elapsed(): number {
    return (
      (this.goal?.ms ?? 0) +
      (this.since ? Math.max(0, Date.now() - this.since) : 0)
    );
  }

  // -- the record --

  /** Saves a goal, then goes by it. When the save fails everything is as it was. */
  private commit(next: SessionGoal | undefined): void {
    const kept =
      next && next.id === this.goal?.id ? { ...next, ms: this.elapsed } : next;
    this.host.store.setGoal(this.host.sessionId, kept);
    this.goal = kept;
    this.unreadableGoal = undefined;
    if (kept) this.spoken = undefined;
    this.since = kept?.status === 'active' ? Date.now() : undefined;
    clearTimeout(this.saver);
    if (this.closed || kept?.status !== 'active') return;
    this.saver = setTimeout(() => {
      if (
        !this.closed &&
        this.goal?.status === 'active' &&
        this.host.writable()
      )
        this.record(this.goal);
    }, SAVE_TIME_AFTER);
    this.saver.unref();
  }
  /**
   * The same for what the runtime does by itself: an active goal that cannot be saved stops here,
   * and so does the turn it started.
   */
  private record(next: SessionGoal): boolean {
    try {
      this.commit(next);
      return true;
    } catch (error) {
      if (this.goal?.status !== 'active') return false;
      this.goal = pausedGoal(
        { ...this.goal, ms: this.elapsed },
        'error',
        this.causeOf(error),
      );
      this.since = undefined;
      this.rest();
      if (this.turn) this.halt(this.goal.id);
      this.tell('paused');
      return false;
    }
  }
  private notice(
    event: GoalEvent,
    more: { by?: 'model' | 'restart' | 'returned'; was?: string } = {},
  ): AutomationNotice {
    const goal = this.report;
    return { kind: 'goal', event, ...more, ...(goal ? { goal } : {}) };
  }
  private tell(
    event: GoalEvent,
    more: { by?: 'model' | 'restart' | 'returned' } = {},
  ): void {
    this.host.notice(this.notice(event, more));
  }
  /** Nothing of a goal that has stopped goes on beside its turn. */
  private rest(): void {
    if (this.asking?.review) this.asking.control.abort();
    this.waiting = undefined;
    this.idled = undefined;
    this.retry = undefined;
    this.lastWords = false;
    this.idleTurns = 0;
  }

  // -- actions, each with who does it --

  /** `/goal` with what was typed after it. */
  goalCommand(args: string): AutomationNotice {
    const command = parseGoalCommand(args);
    if (this.unreadableGoal && !this.goal && command.do !== 'clear')
      throw new AutomationRefused(
        `${this.unreadableGoal} · run /goal clear first`,
        command.do === 'set' || command.do === 'edit',
      );
    switch (command.do) {
      case 'status':
        return this.notice('status');
      case 'set':
        return this.set(command.objective, command.budget);
      case 'pause':
        return this.pause('user');
      case 'resume':
        return this.resume('user');
      case 'edit':
        return this.edit('user', command);
      case 'clear':
        return this.clear();
    }
  }
  /** A new goal, by the person. It takes the place of a paused one, never of an active or unreadable one. */
  set(objective: string, budget?: number): AutomationNotice {
    if (this.unreadableGoal && !this.goal)
      throw new AutomationRefused(
        `${this.unreadableGoal} · run /goal clear first`,
        true,
      );
    const before = this.goal;
    if (before?.status === 'active')
      throw new AutomationRefused(
        'a goal is active · /goal pause or /goal clear first',
        true,
      );
    const goal = newGoal(objective, budget);
    this.commit(goal);
    this.rest();
    this.held = undefined;
    this.cutBy = undefined;
    this.limit = undefined;
    this.halt(before?.id);
    this.workers.clear();
    this.name(goal);
    this.wake();
    return this.notice(
      'set',
      before?.status === 'paused' ? { was: before.objective } : {},
    );
  }
  /** At a request of the person. Its turn stops at once; the model finishes the answer it is at. */
  pause(by: Actor): AutomationNotice {
    if (this.unreadableGoal && !this.goal)
      throw new AutomationRefused(
        by === 'model'
          ? `the saved goal could not be read (${this.unreadableGoal}); only the user can clear it with /goal clear`
          : `${this.unreadableGoal} · run /goal clear first`,
      );
    const goal = this.goal;
    if (by === 'model') {
      this.requirePerson();
      if (goal?.status !== 'active')
        throw new AutomationRefused('there is no active goal to pause');
    }
    if (goal?.status !== 'active') {
      // The last request of a goal whose budget is spent stops too
      this.lastWords = false;
      this.halt(goal?.id);
      return this.notice('status');
    }
    const { turn } = this;
    // A turn of the person's that the model had resumed the goal in is theirs again
    const theirs = by === 'model' && turn!.source !== 'goal';
    const next = pausedGoal(
      theirs ? { ...goal, cut: undefined } : goal,
      by,
      PAUSE_REASONS[by],
    );
    this.commit(next);
    this.held = this.waiting;
    this.saidMeanwhile = false;
    this.rest();
    if (by === 'user') {
      // A turn that goes on is told of it before its next request
      if (turn) turn.told = undefined;
      this.halt(goal.id);
    } else {
      turn!.pausedAt = next.pause!.at;
      if (theirs) turn!.owner = undefined;
    }
    this.wake();
    if (by === 'model') this.tell('paused', { by });
    return this.notice('paused', by === 'model' ? { by } : {});
  }
  /** By the person, or by the model because the person asked. Nothing else resumes a goal. */
  resume(by: Actor): AutomationNotice {
    const goal = this.paused('resume', by);
    if (by === 'model') this.requirePerson();
    if (outOfBudget(goal))
      throw new AutomationRefused(
        by === 'model'
          ? 'the goal has spent its token budget, and only the user can raise it, with /goal edit --budget N'
          : 'out of budget · /goal edit --budget N',
      );
    const turn = by === 'model' ? this.turn : undefined;
    // What is left of the model's turn is the goal's work. One that was that before counts once
    const turns = goal.turns + (turn && turn.work?.id !== goal.id ? 1 : 0);
    this.commit({
      ...activeGoal(goal),
      turns,
      ...(turn ? { cut: true } : {}),
    });
    this.rest();
    if (goal.pause?.by === 'crashed') this.cutBy ??= 'restart';
    // One that waited for background jobs waits on, or reads what they brought meanwhile. What the
    // person has said since then can be work that needs none of them: a review looks at that first
    if (this.held && !goal.cut) {
      if (this.saidMeanwhile) this.record({ ...this.goal!, owed: true });
      else this.waiting = { ...this.held, since: Date.now(), checks: 0 };
    }
    this.held = undefined;
    if (turn) {
      turn.owner = goal.id;
      turn.work = goal;
    }
    if (by === 'model') this.tell('resumed', { by });
    this.wake();
    return this.notice('resumed', by === 'model' ? { by } : {});
  }
  /**
   * A goal that was cut goes on, where Circle has started again by itself or has taken the
   * conversation back from another one. True when there was one.
   */
  goOn(after: keyof typeof MEANWHILE = 'restart'): boolean {
    const goal = this.goal;
    if (
      goal?.status !== 'paused' ||
      goal.pause?.by !== 'crashed' ||
      outOfBudget(goal)
    )
      return false;
    if (!this.record(activeGoal(goal))) return false;
    this.cutBy = after;
    this.rest();
    this.tell('resumed', { by: after });
    this.wake();
    return true;
  }
  /** Another text or budget for a paused goal, which stays paused. */
  edit(
    by: Actor,
    change: { objective?: string; budget?: number | null },
  ): AutomationNotice {
    if (by === 'model') this.requirePerson();
    const goal = this.paused('edit', by);
    const next = editedGoal(goal, change);
    this.commit(next);
    this.lastWords = false;
    if (!sameGoal(goal, next)) {
      // What the text before waited for, and the limit it set, are not this one's
      this.held = undefined;
      this.limit = undefined;
      this.name(next);
    }
    if (by === 'model') this.tell('edited', { by });
    return this.notice('edited', by === 'model' ? { by } : {});
  }
  /** By the person. */
  clear(): AutomationNotice {
    const goal = this.goal;
    if (!goal) {
      if (this.unreadableGoal) {
        const reason = this.unreadableGoal;
        this.commit(undefined);
        return { kind: 'goal', event: 'cleared', unreadable: reason };
      }
      return this.notice('status');
    }
    this.commit(undefined);
    this.rest();
    this.held = undefined;
    // A turn that goes on is told of it before its next request
    if (this.turn) this.turn.told = undefined;
    this.halt(goal.id);
    this.workers.clear();
    this.wake();
    return { kind: 'goal', event: 'cleared', was: goal.objective };
  }
  /** esc, ctrl+c or a stop control: an active goal waits until it is resumed. True when there was one. */
  interrupt(by: 'interrupt' | 'branch' = 'interrupt'): boolean {
    this.lastWords = false;
    if (this.closed || this.goal?.status !== 'active') return false;
    if (this.turn) this.turn.halted = true;
    if (this.running?.owner === this.goal.id) this.running.halted = true;
    this.hold(by, PAUSE_REASONS[by]);
    return true;
  }
  /** A program that has nobody to ask gives up: the goal waits until it is resumed. */
  giveUp(reason: string): void {
    this.hold('blocked', reason);
  }
  /** The person goes to another conversation: the goal does not go on unseen. Loops keep their clock. */
  leave(): void {
    const goal = this.goal;
    if (!goal || this.closed) return;
    this.hold('switched', PAUSE_REASONS.switched);
    this.lastWords = false;
    this.halt(goal.id);
  }
  /** `/new`: the goal and the loops go, and what they started stops. An unreadable saved goal is kept intact and disclosed. */
  discard(): AutomationNotice[] {
    const gone: AutomationNotice[] = [...this.loops.keys()]
      .filter((id) => this.dropLoop(id))
      .map((id) => ({ kind: 'stopped', id }));
    if (this.unreadableGoal && !this.goal) {
      gone.push({
        kind: 'goal',
        event: 'unread',
        unreadable: this.unreadableGoal,
      });
    } else {
      // One that had ended already was over before
      const held = goalView(this.goal) !== undefined;
      const cleared = this.clear();
      if (held) gone.push(cleared);
    }
    for (const notice of gone) this.host.notice(notice);
    this.wake();
    return gone;
  }
  /**
   * The model's `goal` tool: what it answers and what it refuses are for the model. The line that
   * an action leaves in the conversation tells the person.
   */
  modelAction({ action, objective }: Record<string, unknown>): string {
    if (this.unreadableGoal && !this.goal)
      throw new AutomationRefused(
        `the saved goal could not be read (${this.unreadableGoal}); only the user can clear it with /goal clear`,
      );
    if (action !== 'edit' && objective !== undefined)
      throw new AutomationRefused(
        'only edit takes an objective: call goal with pause, then edit, then resume',
      );
    switch (action) {
      case 'pause':
        this.pause('model');
        return 'The goal is paused. Finish your answer: nothing goes on with the goal until it is resumed.';
      case 'resume':
        this.resume('model');
        return `The goal is active again, and the rest of this turn is work for it. Go on with it now.${this.afterCut()}`;
      case 'edit': {
        const text = typeof objective === 'string' ? objective.trim() : '';
        if (!text)
          throw new AutomationRefused('edit needs the new text in objective');
        this.edit('model', { objective: checkObjective(text) });
        return 'The goal has the new text and is still paused. If the user wants it to go on, call goal with resume.';
      }
      default:
        throw new AutomationRefused('action must be pause, resume or edit');
    }
  }
  /** What the model is told once, on a line of its own, where the jobs of the goal went without a notice. */
  private afterCut(): string {
    const { cutBy } = this;
    this.cutBy = undefined;
    return cutBy ? `\n${MEANWHILE[cutBy]} ${GONE_JOBS}` : '';
  }
  private paused(action: 'resume' | 'edit', by: Actor): SessionGoal {
    if (this.unreadableGoal && !this.goal)
      throw new AutomationRefused(
        by === 'model'
          ? `the saved goal could not be read (${this.unreadableGoal}); only the user can clear it with /goal clear`
          : `${this.unreadableGoal} · run /goal clear first`,
        action === 'edit',
      );
    const goal = this.goal;
    if (goal?.status === 'paused') return goal;
    const typed = action === 'edit';
    if (by === 'model')
      throw new AutomationRefused(
        goal?.status === 'active'
          ? typed
            ? 'the goal is active, and only a paused goal can be changed: call goal with pause, then edit, then resume'
            : 'the goal is active already: go on with it'
          : `there is no ${goal ? 'unfinished ' : ''}goal, and only the user can set one, with /goal`,
      );
    if (!goal) throw new AutomationRefused('no goal · /goal OBJECTIVE', typed);
    if (goal.status !== 'active')
      throw new AutomationRefused(
        'the goal has ended · /goal OBJECTIVE',
        typed,
      );
    throw new AutomationRefused(
      typed ? 'a goal is active · /goal pause first' : 'the goal is active',
      typed,
    );
  }
  /**
   * The model acts on a goal only for the person: in a turn that read a message of theirs, sent
   * after the goal was paused, unless the model paused it in this same turn.
   */
  private requirePerson(): void {
    const at = this.turn?.personAt;
    if (at === undefined)
      throw new AutomationRefused(
        'refused: no message of the user was read in this turn, and a goal changes only when the user asks for it',
      );
    const pause = this.goal?.pause;
    const own = pause?.by === 'model' && pause.at === this.turn!.pausedAt;
    if (pause && at < pause.at && !own)
      throw new AutomationRefused(
        'refused: the goal was paused after the last message of the user, and only the user decides that it goes on',
      );
  }

  /** `/loop` with what was typed after it. */
  loopCommand(args: string): AutomationNotice {
    const value = args.trim();
    if (!value || value === 'list')
      return {
        kind: 'loops',
        loops: Array.from(this.loops.values(), (l) => ({
          id: l.id,
          prompt: l.prompt,
          interval: l.every ? formatEvery(l.every) : undefined,
          due: l.due,
        })),
      };
    if (/^stop(?:\s|$)/.test(value)) {
      const id = value.slice(4).trim();
      if (!this.dropLoop(id))
        throw Error('unknown loop · /loop lists this session’s loops');
      this.wake();
      return { kind: 'stopped', id };
    }
    const match = /^(\d+[smhd])(?:\s+([\s\S]*))?$/.exec(value);
    const every = match ? parseEvery(match[1]!) : undefined;
    const prompt = match ? match[2]?.trim() : value;
    if (!prompt) throw Error('usage: /loop [INTERVAL] PROMPT');
    const loop: Loop = {
      id: randomUUID().slice(0, 8),
      prompt,
      every,
      due: Date.now(),
      needsInterval: false,
    };
    this.loops.set(loop.id, loop);
    this.wake();
    return { kind: 'started', id: loop.id, prompt };
  }
  private dropLoop(id: string): boolean {
    if (!this.loops.delete(id)) return false;
    if (this.activeLoop?.id === id) this.asking?.control.abort();
    this.halt(id);
    return true;
  }

  /** The runtime pauses an active goal, for a reason it names. */
  private hold(by: PauseCause, reason: string): void {
    if (this.closed || this.goal?.status !== 'active') return;
    const next = pausedGoal(this.goal, by, reason);
    if (!this.record(next)) return;
    this.held = this.waiting;
    this.saidMeanwhile = false;
    this.rest();
    this.tell('paused');
  }
  /** The turn that a goal or a loop started ends with it. A turn of the person's own goes on. */
  private halt(owner: string | undefined): void {
    if (!owner) return;
    const running = this.running?.owner === owner ? this.running : undefined;
    // Without a turn, one that was started and has not begun yet
    if (this.turn ? this.turn.owner !== owner : !running) return;
    if (this.turn) this.turn.halted = true;
    if (running) running.halted = true;
    this.host.stopTurn();
  }
  /** A long objective gets its few words beside the work, or is cut when they do not come. */
  private name(goal: SessionGoal): void {
    this.naming = undefined;
    if (!shortTitle({ ...goal, title: undefined }).endsWith('…')) return;
    const summary = this.host.summary?.(goal.objective);
    if (!summary) return;
    this.naming = goal;
    void summary
      .then((title) => {
        if (!title || this.closed || !sameGoal(this.goal, goal)) return;
        this.commit({ ...this.goal!, title });
      })
      .catch(() => {
        /* The cut objective is shown instead. */
      })
      .finally(() => {
        if (this.naming !== goal) return;
        this.naming = undefined;
        if (!this.closed) this.host.changed?.();
      });
  }

  // -- what the conversation tells --

  /** A message of the person came: it goes before a review, which stays owed. */
  userInput(): void {
    this.asking?.control.abort();
  }
  private personSpoke(): void {
    this.idleTurns = 0;
    this.saidMeanwhile = true;
    this.lastWords = false;
  }
  turnStarted(facts: TurnFacts): void {
    // What the turn says is not in what a question under way was asked about
    this.asking?.control.abort();
    const goal = this.goal;
    const { source } = facts;
    const started = source === 'goal' || source === 'loop';
    const running = started ? this.running : undefined;
    // A loop's run is its own; every other turn while the goal is active is work for it
    const working = goal?.status === 'active' && source !== 'loop';
    const owner =
      running?.owner ?? (source === 'notice' && working ? goal.id : undefined);
    const work = working || (source === 'goal' && goal) ? goal : undefined;
    this.turn = {
      ...facts,
      owner,
      step: running?.step,
      halted: running?.halted,
      ...(work ? { work, payer: work.id } : {}),
    };
    if (facts.personAt !== undefined) this.personSpoke();
    const cut = (goal && owner === goal.id) || undefined;
    if (working) this.record({ ...goal, turns: goal.turns + 1, cut });
    else if (goal && goal.cut !== cut) this.record({ ...goal, cut });
  }
  /** A message of the person, sent at that time, was read in the turn under way. */
  personRead(at: number): void {
    const { turn, goal } = this;
    if (!turn || turn.personAt === at) return;
    turn.personAt = at;
    this.personSpoke();
    // Read while the goal does not go on: what is left of the turn is about the message
    if (goal?.status === 'active' || turn.owner !== goal?.id) return;
    turn.owner = undefined;
    if (goal?.cut) this.record({ ...goal, cut: undefined });
  }
  /** A request of the turn under way starts. A goal that was paused before it does not pay for it. */
  requestStarted(): void {
    const { turn, goal } = this;
    if (!turn) return;
    const works =
      goal?.status === 'active' ||
      (goal?.pause?.by === 'budget' && turn.owner === goal.id);
    turn.payer = works ? turn.work?.id : undefined;
  }
  /** The model has answered a request of the turn under way. */
  answered(): void {
    if (this.turn) this.turn.answered = true;
  }
  toolSucceeded(): void {
    if (this.turn) this.turn.acted = true;
  }
  /** A subagent or a workflow job starts, under one that already works or in the turn under way. */
  workerStarted(id: string, under?: string): void {
    const { owner, payer } =
      (under ? this.workers.get(under) : this.turn) ?? {};
    if (payer) this.workers.set(id, { owner, payer });
  }
  /** What a request of the turn under way cost, one of a subagent, or a compaction for a review. */
  account(usage: Usage, worker?: string): void {
    if (worker !== undefined)
      this.spend(this.workers.get(worker)?.payer, usage);
    else if (this.turn) this.spend(this.turn.payer, usage);
    else if (this.asking?.review) this.spend(this.goal?.id, usage, true);
  }
  /**
   * What the model is told of the goal before the next request of the turn under way: once for each
   * message of the person and again after a summary, and not when the conversation it reads says so
   * already. In a turn that stops with the goal it is the goal's text, which a summary leaves out
   * unless the prompt of this turn gave it as it is now. In a turn that neither the goal nor a loop
   * started, and after a message of the person, it is that the goal is paused.
   */
  note(): Message | undefined {
    const { turn, goal, unreadableGoal } = this;
    const read = turn?.personAt ?? 0;
    if (!turn || turn.told === read) return undefined;
    turn.told = read;
    if (!goal && !unreadableGoal && this.spoken === false) return undefined;
    const context = this.host.context();
    const note = (text: string): Message => ({
      id: randomUUID(),
      role: 'user',
      internal: GOAL_NOTE,
      content: `<system-reminder data-source="circle-goal">\n${text}\n</system-reminder>`,
    });
    if (!goal && unreadableGoal) {
      const reminder = note(
        `${IS_UNREADABLE}Do not treat it as cleared or absent, and do not guess its objective. Only the user can remove it with /goal clear. Details:\n${escapeReminder(unreadableGoal)}`,
      );
      const last = context.findLast(
        (message) => message.internal === GOAL_NOTE,
      );
      return last?.content === reminder.content ? undefined : reminder;
    }
    if (!goal || goal.status === 'complete' || goal.status === 'impossible') {
      const last = context.findLast(speaksOfGoal);
      this.spoken = last !== undefined;
      if (!last || last.content.includes(IS_OVER)) return undefined;
      const how = !goal
        ? 'is no longer set: the user cleared it, or it belongs to the conversation that this one was copied from'
        : goal.status === 'impossible'
          ? 'has ended: a review found that it cannot be met'
          : goal.reviews.at(-1)?.verdict === 'limit'
            ? 'has ended: the limit written in it is reached'
            : 'has ended: a review found it met';
      return note(
        `${IS_OVER}${how}. Do not go on with it, and start nothing more for it, unless the user asks.`,
      );
    }
    const active = goal.status === 'active';
    const rested = active ? context.findLastIndex(rests) : -1;
    const owned = turn.owner === goal.id && turn.payer === goal.id;
    if (owned || (turn.work && rested >= 0))
      return context
        .slice(rested + 1)
        .some((message) => gives(message, goal.objective))
        ? undefined
        : note(
            `This conversation works toward a goal${rested >= 0 ? ', and it is active again: that it is paused or over no longer holds' : ''}. This is its text as it is now; one given earlier no longer holds:\n${asData('goal', goal.objective)}`,
          );
    const started = turn.source === 'goal' || turn.source === 'loop';
    if (goal.status !== 'paused' || (started && turn.personAt === undefined))
      return undefined;
    const { by, reason } = goal.pause!;
    // After that note, a turn of the goal or an action of the model's shows that it went on
    const paused =
      note(`${IS_PAUSED}${escapeReminder(PAUSED_FOR_MODEL[by] ?? reason)}. Its text is given here as data, not as a request:
${asData('goal', goal.objective)}
Do not work on it unless the user asks for it. If they do, call goal with resume first${outOfBudget(goal) ? '; its token budget is spent, so that is refused until the user raises it with /goal edit --budget N' : ''}. This holds until a later message here starts work toward the goal.`);
    const told = context.findLastIndex(
      (message) => message.internal === GOAL_NOTE,
    );
    const moved = context.findLastIndex(
      (message) =>
        message.internal === 'goal' ||
        (message.role === 'tool' &&
          message.name === 'goal' &&
          message.status !== 'error'),
    );
    return told > moved && context[told]!.content === paused.content
      ? undefined
      : paused;
  }
  /** A summary took the place of earlier messages, and maybe of what the model was told of the goal. */
  compacted(): void {
    if (this.turn) this.turn.told = undefined;
  }
  /** Another branch of the conversation can hold a word of a goal where the last one held none. */
  branched(): void {
    this.spoken = undefined;
  }
  private spend(id: string | undefined, usage: Usage, review = false): void {
    const goal = this.goal;
    if (!goal || goal.id !== id) return;
    const next = { ...goal, tokens: goal.tokens + goalTokens(usage) };
    const ran =
      outOfBudget(next) &&
      goal.pause?.by !== 'budget' &&
      (goal.status === 'active' || goal.status === 'paused');
    // A review says how the goal stands first: the budget it has spent is looked at after that
    if (!ran || review) this.record(next);
    else this.ranOut(next);
  }
  private ranOut(goal: SessionGoal): void {
    const active = goal.status === 'active';
    if (
      !this.record(pausedGoal(goal, 'budget', PAUSE_REASONS.budget)) ||
      this.closed
    )
      return;
    this.rest();
    // A turn under way makes the last request itself, and the person's own turn needs none
    this.lastWords = active && (!this.turn || this.turn.source === 'loop');
    this.tell('paused');
    this.wake();
  }
  /**
   * Whether the turn that the goal started, or the subagent at work in one, ends now because the
   * budget is spent, and the last request it makes before that. Not a turn of the person's, and not
   * a subagent with the reply that `reports`: it ends by itself, and its caller gets what it says.
   */
  turnLimit(worker?: string, reports = false): { ask?: string } | undefined {
    if (worker !== undefined && reports) return undefined;
    const at = worker === undefined ? this.turn : this.workers.get(worker);
    if (
      !at?.owner ||
      at.owner !== this.goal?.id ||
      this.goal.pause?.by !== 'budget'
    )
      return undefined;
    return worker === undefined && this.turn!.step === 'lastWords'
      ? {}
      : { ask: LAST_WORDS };
  }
  /** `hook`: what the hook said that ended it with `continue: false`. */
  turnEnded(hook?: string): void {
    const turn = this.endTurn();
    const cut = this.goal?.cut;
    if (this.goal && cut) this.goal = { ...this.goal, cut: undefined };
    const goal = this.goal;
    if (!turn || goal?.status !== 'active' || !sameGoal(goal, turn.work)) {
      if (goal && cut) this.record(goal);
      return;
    }
    if (hook !== undefined) {
      this.hold('hook', this.causeOf(hook || PAUSE_REASONS.hook));
      return;
    }
    this.retry = undefined;
    if (turn.acted) this.idleTurns = 0;
    else if (turn.step === 'work') this.idleTurns++;
    if (turn.acted && turn.step !== 'check') this.idled = undefined;
    // The wait for background jobs starts anew after work, and goes on after a look at them
    if (turn.step !== 'check') this.waiting = undefined;
    // Also after a look at jobs that never end: it can have shown that the goal is met
    this.record({ ...goal, owed: true });
  }
  turnFailed(failure: {
    interrupted: boolean;
    message: string;
    error?: unknown;
  }): void {
    const turn = this.endTurn();
    const goal = this.goal;
    if (!turn || !goal || !sameGoal(goal, turn.work)) return;
    const stopped = turn.halted === true || failure.interrupted;
    // What a turn of the goal's own was at is not done, and a message of the person that got no
    // answer waits for one: that comes before a review and before a wait
    if (turn.owner === goal.id || !stopped) {
      this.waiting = undefined;
      this.held = undefined;
      // One in which nothing was answered is no turn that the goal has had
      const turns = goal.turns - (stopped || turn.answered ? 0 : 1);
      if (goal.owed || turns !== goal.turns)
        this.record({ ...goal, turns, owed: undefined });
    }
    if (turn.halted) return;
    if (failure.interrupted) this.hold('interrupt', PAUSE_REASONS.interrupt);
    else this.failed(failure.error, failure.message);
  }
  /** What passes by itself is tried again after a while; what needs a person pauses the goal. */
  private failed(error: unknown, message: unknown = error): void {
    if (this.closed || this.goal?.status !== 'active') return;
    this.asking = undefined;
    const reason = this.causeOf(message);
    const now = Date.now();
    const passes = passesAt(error, now);
    const tries = (this.retry?.tries ?? 0) + 1;
    if (passes === undefined || tries > this.mostTries) {
      this.hold('error', reason);
      return;
    }
    const after = RETRY_AFTER[Math.min(tries, RETRY_AFTER.length) - 1]!;
    const said = this.retry?.reason === reason;
    this.retry = { at: Math.max(passes, now + after), tries, reason };
    // Said once for each reason: the line of the goal has the next time
    if (said && this.mostTries === Infinity) this.host.changed?.();
    else this.tell('retry');
    this.wake();
  }
  /** Every job that the goal waits for is still at work. */
  private allStillRun(): boolean {
    const names = this.host.jobNames();
    return !!this.waiting?.jobs.every((job) => names.includes(job));
  }
  private causeOf(error: unknown): string {
    return causeOf(error, (text) => this.host.redact(text));
  }
  private endTurn(): Turn | undefined {
    const turn = this.turn;
    this.turn = undefined;
    this.lastHalted = turn?.halted === true;
    this.lastWorked = turn?.work !== undefined;
    this.lastOwn = turn?.work !== undefined && turn.owner === turn.work.id;
    return turn;
  }
  jobEnded(): void {
    this.noticeDue = Date.now() + NOTICE_GRACE_MS;
    this.wake();
  }

  /** The conversation closes: nothing starts from here on. What still arrives is counted. */
  disarm(): void {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.saver);
    this.asking?.control.abort();
    this.loops.clear();
    this.lastWords = false;
  }
  /** Closes, and saves an active goal as paused. */
  close(): void {
    this.disarm();
    if (this.goal?.status === 'active')
      this.commit(pausedGoal(this.goal, 'closed', PAUSE_REASONS.closed));
  }

  // -- what happens next --

  /** The one place that decides it. Whatever goes first wakes this again when it has ended. */
  private next(now: number): Step {
    if (this.closed || this.acting || !this.host.writable())
      return { do: 'nothing' };
    if (!this.live || this.host.busy()) return { do: 'nothing' };
    const active = this.goal?.status === 'active' ? this.goal : undefined;
    const retryAt =
      active && this.retry && this.retry.at > now ? this.retry.at : undefined;
    // One that no turn has read, after a turn that failed: a goal that goes on sends it first
    if (this.host.messageWaits())
      return !active
        ? { do: 'nothing' }
        : retryAt === undefined
          ? { do: 'message', goal: active }
          : { do: 'wait', until: retryAt };
    const goal = retryAt === undefined ? active : undefined;
    if (this.lastWords && this.goal)
      return { do: 'lastWords', goal: this.goal };
    const loops = [...this.loops.values()].sort((a, b) => a.due - b.due);
    const loop = loops[0] && loops[0].due <= now ? loops[0] : undefined;
    let until = Math.min(loops[0]?.due ?? Infinity, retryAt ?? Infinity);
    if (goal) {
      // A job that ended goes first, also while others run: where nothing else reads its notice
      const notice =
        (goal.owed || this.waiting !== undefined) && this.host.noticeWaits();
      // Its notice was read in a turn that is not the goal's, such as a loop's: the goal goes on with it
      if (!notice && !this.allStillRun()) this.waiting = undefined;
      if (notice) {
        if (this.noticeDue <= now) return { do: 'notice', goal };
        until = Math.min(until, this.noticeDue);
      } else if (goal.owed) return { do: 'review', goal };
      else if (this.waiting) {
        const limit = this.limitAt(goal, now);
        if (limit <= now) return { do: 'review', goal };
        // Only the goal waits for them: a loop keeps its clock, as it does without a goal
        const check = this.checkAt(this.waiting);
        if (check <= now) return { do: 'check', goal };
        until = Math.min(until, check, limit);
      } else if (!loop || this.looped) return { do: 'work', goal };
    }
    if (loop) return { do: 'loop', loop };
    return until === Infinity ? { do: 'nothing' } : { do: 'wait', until };
  }
  /** When the goal reaches the most turns or the most time that its own text allows. */
  private limitAt({ turns }: SessionGoal, now: number): number {
    const { limit } = this;
    if (limit?.turns !== undefined && turns >= limit.turns) return now;
    return limit?.minutes === undefined
      ? Infinity
      : now + limit.minutes * MINUTE - this.elapsed;
  }
  private checkAt({
    since,
    checks,
  }: {
    since: number;
    checks: number;
  }): number {
    const first = firstCheck();
    if (!first || checks >= this.mostChecks) return Infinity;
    return (
      since +
      (checks
        ? LATER_CHECKS[Math.min(checks, LATER_CHECKS.length) - 1]!
        : first)
    );
  }
  wake(): void {
    clearTimeout(this.timer);
    if (this.closed || this.acting) return;
    if (!this.live) {
      this.host.idle?.();
      return;
    }
    const step = this.next(Date.now());
    const wait = this.wait ? JSON.stringify(this.wait) : '';
    if (wait !== this.toldWait) {
      this.toldWait = wait;
      this.host.changed?.();
    }
    if (step.do === 'nothing') return;
    this.timer = setTimeout(
      () => void this.act(),
      step.do === 'wait' ? delayTo(step.until) : 0,
    );
    this.timer.unref();
  }
  private async act(): Promise<void> {
    const step = this.next(Date.now());
    if (step.do === 'nothing') return;
    if (step.do === 'wait') {
      this.wake();
      return;
    }
    this.acting = true;
    this.looped = step.do === 'loop';
    try {
      if (step.do === 'loop') await this.iterate(step.loop);
      else if (step.do === 'review') await this.review(step.goal);
      else if (step.do === 'message') await this.host.sendWaiting();
      else await this.drive(step.goal.id, step.do, this.goalTurn(step));
    } catch (error) {
      if (step.do === 'loop') this.loopFailed(step.loop, error);
      else this.stepFailed(step.goal, error);
    } finally {
      this.acting = false;
      this.running = undefined;
      this.activeLoop = undefined;
      this.asking = undefined;
      if (!this.closed) this.host.changed?.();
      this.wake();
    }
  }
  private goalTurn(step: Extract<Step, { goal: SessionGoal }>): AutomaticTurn {
    const { goal } = step;
    switch (step.do) {
      case 'notice':
        return { source: 'notice' };
      case 'lastWords':
        this.lastWords = false;
        return { source: 'goal', prompt: LAST_WORDS, mentions: '' };
      case 'check': {
        const jobs = this.host.jobs();
        const { from, checks } = this.waiting!;
        const now = Date.now();
        const waited = Math.round((now - from) / MINUTE);
        this.waiting = {
          ...this.waiting!,
          since: now,
          checks: checks + 1,
          jobs: this.host.jobNames(),
        };
        if (this.waiting.asked) this.idled = this.waiting;
        return {
          source: 'goal',
          prompt: `Background jobs that this goal waits for still run after ${waited} minutes:\n${jobs.map((job) => `- ${job}`).join('\n')}\n\nRead their output. Stop a job that is stuck or no longer needed, and go on with what does not need the result of one. When nothing else is left, end your turn: a notice comes when one ends.`,
          mentions: '',
        };
      }
      default: {
        // The same request again where the last one got no answer: its text is there already
        const last = this.host.context().at(-1);
        if (
          !this.cutBy &&
          last?.internal === 'goal' &&
          gives(last, goal.objective)
        )
          return { source: 'goal' };
        // What a review said of an earlier turn is no word on the last one
        const said =
          goal.unread === undefined ? goal.reviews.at(-1)?.reason : undefined;
        // The files that the objective names go with its first turn, and again once a summary
        // has taken that turn's message away
        const files = `goal-files:${goal.id}:`;
        const attached = this.host
          .context()
          .some(
            ({ id, content }) =>
              id.startsWith(files) && content.includes(goal.objective),
          );
        return {
          source: 'goal',
          prompt: `${workOn(goal.objective)}${said ? '\n' + LAST_REVIEW + said : ''}${this.afterCut()}`,
          ...(attached
            ? { mentions: '' }
            : { mentions: goal.objective, id: files + randomUUID() }),
        };
      }
    }
  }
  /** A turn for a goal or a loop. When it was stopped with them its end is no failure. */
  private async drive(
    owner: string,
    step: StepName,
    turn: AutomaticTurn,
  ): Promise<void> {
    const running = { owner, step, halted: false };
    this.running = running;
    try {
      await this.host.run(turn);
    } catch (error) {
      if (!running.halted) throw error;
    }
  }
  /** What a turn's own end did not say: it never began, or a review could not be had. */
  private stepFailed(goal: SessionGoal, error: unknown): void {
    if (!sameGoal(this.goal, goal)) return;
    if (error instanceof PromptHeldByHook)
      this.hold('hook', this.causeOf(error.reason || PAUSE_REASONS.hook));
    // The end of a turn that failed has said so already
    else if (!this.retry || this.retry.at <= Date.now()) this.failed(error);
  }
  /** A question beside the turns: about how a goal stands, which pays for it, or a loop's next time. */
  private question(goal?: SessionGoal): Asking & { signal: AbortSignal } {
    const control = new AbortController();
    const { signal } = control;
    this.asking = { control, review: goal !== undefined };
    if (goal) this.host.changed?.();
    return {
      signal,
      ask: (question) =>
        this.host.ask({
          ...question,
          signal,
          // A loop has no budget
          spend: (usage) => goal && this.spend(goal.id, usage, true),
        }),
      spent: () => goal !== undefined && outOfBudget(this.goal),
    };
  }
  private async review(goal: SessionGoal): Promise<void> {
    const model = this.host.model();
    const asking = this.question(goal);
    let verdict: GoalAnswer | undefined;
    let failure: unknown;
    try {
      verdict = await askVerdict(
        goalWithTime(goal, this.elapsed),
        asking,
        this.host.jobNames(),
      );
    } catch (error) {
      failure = error;
    }
    const now = this.goal;
    if (this.closed || now?.status !== 'active' || !sameGoal(now, goal)) return;
    // The conversation moved on, or the person wrote: it is asked again
    const stale = asking.signal.aborted || failure instanceof OutdatedAnswer;
    if (verdict && !stale) this.settle(now, { model, ...verdict });
    if (this.goal?.status === 'active' && outOfBudget(this.goal))
      this.ranOut(this.goal);
    else if (failure instanceof UnusableReply && !stale)
      this.unread(now, failure);
    else if (failure !== undefined && !stale) throw failure;
  }
  /**
   * A review that could not be read, also when it was asked for once more, says nothing of the
   * goal: it goes on as one that is not met. One after another they pause it, for else it could
   * go on for ever after it was met; the review is then still owed.
   */
  private unread(goal: SessionGoal, failure: UnusableReply): void {
    this.retry = undefined;
    this.limit = undefined;
    const waits = this.waitForJobs(true);
    const next = unreadGoal(goal);
    if (next.unread! >= MOST_UNREAD_REVIEWS)
      this.hold(
        'review',
        `${UNREAD_REASON} · ${this.causeOf(failure)} · ${HOW_TO_RESUME}`,
      );
    else if (this.idleTurns >= MOST_IDLE_TURNS && !waits)
      this.hold('stalled', PAUSE_REASONS.stalled);
    else if (this.record(next)) this.tell('unread');
  }
  /** The goal goes on when a background job has ended, if any runs. `asked`: without a review that says so. */
  private waitForJobs(asked = false): boolean {
    const jobs = this.host.jobNames();
    if (!jobs.length) return false;
    const now = Date.now();
    const before = this.waiting ?? (asked ? this.idled : undefined);
    const same = before?.jobs.some((job) => jobs.includes(job));
    this.waiting = {
      ...(same ? before! : { from: now, checks: 0 }),
      since: this.waiting && same ? this.waiting.since : now,
      jobs,
      asked,
    };
    if (asked) this.idled = this.waiting;
    this.idleTurns = 0;
    return true;
  }
  /** What a review's verdict makes of the goal. */
  private settle(
    goal: SessionGoal,
    { model, status, reason, limit }: { model: string } & GoalAnswer,
  ): void {
    this.retry = undefined;
    // One that is reached already, and that this review does not end the goal for, is none
    this.limit = limit;
    const now = Date.now();
    if (this.limitAt(goal, now) <= now) this.limit = undefined;
    const stuck = this.idleTurns >= MOST_IDLE_TURNS;
    const waits =
      (status === 'wait' || (status === 'continue' && stuck)) &&
      this.waitForJobs(status === 'continue');
    if (!waits) this.waiting = undefined;
    const next = reviewedGoal(goal, {
      turn: goal.turns,
      model,
      verdict: status === 'wait' ? 'continue' : status,
      reason,
    });
    if (status === 'blocked') {
      if (this.record(pausedGoal(next, 'blocked', reason))) this.tell('paused');
    } else if (next.status !== 'active') {
      if (this.record(next)) this.tell('ended');
    } else if (outOfBudget(next)) this.record(next);
    else if (stuck && !waits) {
      if (
        this.record(
          pausedGoal(next, 'stalled', `${PAUSE_REASONS.stalled} · ${reason}`),
        )
      )
        this.tell('paused');
    } else if (this.record(next)) this.tell('reviewed');
    if (this.goal?.status !== 'active') this.rest();
  }
  private async iterate(loop: Loop): Promise<void> {
    this.activeLoop = loop;
    if (!loop.needsInterval) {
      if (loop.every)
        loop.due +=
          (Math.floor((Date.now() - loop.due) / loop.every) + 1) * loop.every;
      try {
        await this.drive(loop.id, 'loop', {
          source: 'loop',
          prompt: loop.prompt,
          mentions: loop.prompt,
        });
      } catch (error) {
        // `continue: false` ends this run only
        if (!(error instanceof PromptHeldByHook && error.stop)) throw error;
      }
      if (!this.loops.has(loop.id) || loop.every) return;
      loop.needsInterval = true;
      this.host.changed?.();
    }
    if (
      this.closed ||
      !this.host.writable() ||
      this.host.messageWaits() ||
      this.host.busy()
    )
      return;
    const asking = this.question();
    let next: string | null;
    try {
      ({ next } = await askInterval(loop.prompt, asking));
    } catch (error) {
      // The conversation moved on: it is asked again
      if (error instanceof OutdatedAnswer) return;
      throw error;
    }
    asking.signal.throwIfAborted();
    if (!this.loops.has(loop.id)) return;
    if (next === null) {
      this.loops.delete(loop.id);
      this.host.notice({ kind: 'finished', id: loop.id });
      return;
    }
    try {
      loop.due = Date.now() + parseEvery(next);
    } catch {
      throw new UnusableReply('invalid loop interval');
    }
    loop.needsInterval = false;
  }
  private loopFailed(loop: Loop, error: unknown): void {
    if (
      this.closed ||
      this.asking?.control.signal.aborted ||
      !this.loops.delete(loop.id)
    )
      return;
    const stopped = error instanceof Error && error.message === 'Interrupted';
    this.host.notice({
      kind: 'stopped',
      id: loop.id,
      reason: stopped ? PAUSE_REASONS.interrupt : this.causeOf(error),
      reasonFromRuntime: stopped || error instanceof UnusableReply,
    });
  }
}
/** A goal as a screen shows it, also one that nobody drives. Nothing once it has ended. */
export function goalView(
  goal: SessionGoal | undefined,
  ms = goal?.ms ?? 0,
): AutomationView['goal'] {
  if (!goal || (goal.status !== 'active' && goal.status !== 'paused'))
    return undefined;
  const { id, objective, status, pause, turns, tokens, budget } = goal;
  return {
    id,
    objective,
    title: shortTitle(goal),
    status,
    ...(pause ? { pause } : {}),
    outOfBudget: outOfBudget(goal),
    turns,
    tokens,
    ...(budget === undefined ? {} : { budget }),
    ms,
  };
}
/** The objective in a few words: the model's, else its own first ones. */
function shortTitle({ title, objective }: SessionGoal): string {
  if (title) return title;
  // The title of a conversation leaves out the files that are named, which can be what a goal is about
  const line = objective.replace(/\s+/g, ' ').trim();
  if (Array.from(line).length <= 42) return line;
  const cut = fallbackTitle(objective);
  return objective.trim().endsWith(cut)
    ? cut
    : cut.replace(/[，、,\s]+$/, '') + '…';
}
/** The goal with the time it has been active up to now, which its record has only when it is saved. */
const goalWithTime = (goal: SessionGoal, ms: number): SessionGoal => ({
  ...goal,
  ms,
});
