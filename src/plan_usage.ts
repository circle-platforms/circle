// How much of a plan is used, for every place that shows it: the terminal's /usage, /login and
// /models, and the desktop. One function reads it, from the service of the connection in use.
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { MANAGE_USAGE_URL } from './chatgpt_plan.js';
import {
  checkOpenCodeKey,
  isOpenCodePlan,
  localMinute,
  openCodeName,
  readOpenCodeUsage,
  within,
  type PlanLimit,
  type PlanLimitKind,
} from './opencode.js';
import { CHATGPT_PROTOCOL, OPENCODE_PROTOCOL } from './protocols.js';
import { credentialsPath } from './paths.js';
import {
  loadCredentials,
  savedConnectionKey,
  type CircleSettings,
} from './settings.js';
export type { PlanLimit, PlanLimitKind } from './opencode.js';

export interface PlanUsage {
  plan: string;
  limits: PlanLimit[];
  /** ISO time of the reading. */
  readAt: string;
}
export type PlanUsageView =
  /** The connection has no plan: nothing is shown for it. */
  | { state: 'none' }
  /** The plan's service offers no way to ask; its own page shows it. */
  | { state: 'elsewhere'; plan: string; url: string }
  /** `problem`: why the newest reading failed; the numbers are those of `readAt`. */
  | ({ state: 'read'; problem?: string } & PlanUsage)
  /** Never read since Circle started. */
  | { state: 'unavailable'; plan: string; problem: string };

/** The usage of the saved connection's plan, read from its service now; undefined where it has none to read. */
export async function readPlanUsage(
  settings: Pick<CircleSettings, 'auth' | 'initialized'>,
  home: string,
  signal?: AbortSignal,
): Promise<PlanUsage | undefined> {
  const { auth } = settings;
  if (auth.protocol !== OPENCODE_PROTOCOL || !auth.base_url) return undefined;
  const key = savedConnectionKey(settings, home);
  if (!key) return undefined;
  // A plan's root has a usage: an answer without one is a reading that failed
  const limits = isOpenCodePlan(auth.base_url)
    ? await checkOpenCodeKey(auth.base_url, key, signal)
    : await readOpenCodeUsage(auth.base_url, key, signal);
  return limits
    ? {
        plan: openCodeName(auth.base_url),
        limits,
        readAt: new Date().toISOString(),
      }
    : undefined;
}

/** Keeps the last reading of one data folder's connection, for when the next one fails. */
export class PlanUsageReader {
  private last?: { connection: string; usage: PlanUsage | undefined };
  private current = '';
  private problem = '';
  private at = 0;
  private stopping = new AbortController();
  private reading?: { connection: string; done: Promise<PlanUsageView> };
  constructor(
    private readonly home: string,
    private readonly now: () => number = Date.now,
  ) {}
  /**
   * What is known without asking; undefined while nothing has been asked of this connection yet.
   */
  view(
    settings: Pick<CircleSettings, 'auth' | 'initialized'>,
  ): PlanUsageView | undefined {
    const { auth } = settings;
    if (auth.protocol === CHATGPT_PROTOCOL)
      return { state: 'elsewhere', plan: 'ChatGPT', url: MANAGE_USAGE_URL };
    if (auth.protocol !== OPENCODE_PROTOCOL || !settings.initialized)
      return { state: 'none' };
    const connection = this.connection(settings);
    // What went wrong with another connection says nothing of this one
    if (this.current !== connection) return undefined;
    if (this.last?.connection === connection) {
      if (!this.last.usage) return { state: 'none' };
      return {
        state: 'read',
        ...this.last.usage,
        ...(this.problem ? { problem: this.problem } : {}),
      };
    }
    // Of another connection than this one, the reading that failed says nothing
    return this.problem && this.current === this.connection(settings)
      ? {
          state: 'unavailable',
          plan: openCodeName(auth.base_url),
          problem: this.problem,
        }
      : undefined;
  }
  /** Read it now, unless a reading younger than `maxAge` milliseconds is there. Never throws. */
  read(
    settings: Pick<CircleSettings, 'auth' | 'initialized'>,
    maxAge = 0,
  ): Promise<PlanUsageView> {
    const { auth } = settings;
    if (auth.protocol !== OPENCODE_PROTOCOL || !settings.initialized)
      return Promise.resolve(this.view(settings)!);
    const connection = this.connection(settings);
    if (this.reading?.connection === connection) return this.reading.done;
    if (this.current !== connection) {
      this.current = connection;
      this.problem = '';
      this.at = -Infinity;
    }
    const known = this.view(settings);
    if (known && within(this.at, maxAge, this.now()))
      return Promise.resolve(known);
    this.at = this.now();
    const done: Promise<PlanUsageView> = readPlanUsage(
      settings,
      this.home,
      this.stopping.signal,
    )
      .then(
        (usage) => {
          if (this.current !== connection) return;
          this.last = { connection, usage };
          this.problem = '';
        },
        (error: unknown) => {
          if (this.current !== connection) return;
          this.problem = error instanceof Error ? error.message : String(error);
        },
      )
      .then((): PlanUsageView => {
        if (this.reading?.done === done) this.reading = undefined;
        return this.view(settings) ?? { state: 'none' };
      });
    this.reading = { connection, done };
    return done;
  }
  /** End the reading under way: Circle closes, and nobody waits for its answer. */
  stop(): void {
    this.stopping.abort();
    this.stopping = new AbortController();
  }
  // Asked with every snapshot of the desktop: the key is read again only when its file has changed
  private known = { of: '', connection: '' };
  private connection(settings: Pick<CircleSettings, 'auth'>): string {
    const { auth } = settings;
    let stamp = '';
    try {
      const { mtimeMs, size, ino } = statSync(credentialsPath(this.home));
      stamp = `${mtimeMs}:${size}:${ino}`;
    } catch {
      /* No file of keys: another connection than one with a key. */
    }
    const of = JSON.stringify([auth, stamp]);
    if (this.known.of !== of) {
      let key = '';
      try {
        const credentials = loadCredentials(this.home);
        key = credentials[auth.api_key_ref] || credentials.api_key || '';
      } catch {
        /* As above. */
      }
      const connection = createHash('sha256')
        .update(JSON.stringify([auth.protocol, auth.base_url, key]))
        .digest('hex');
      this.known = { of, connection };
    }
    return this.known.connection;
  }
}

export const LIMIT_WORDS: Record<PlanLimitKind, string> = {
  rolling: '5 hours',
  weekly: 'week',
  monthly: 'month',
};
/** In whole percent: 100 is a limit that is reached, and no other. */
export function usedPercent(limit: PlanLimit): number {
  return limit.reached
    ? 100
    : Math.min(99, Math.max(0, Math.round(limit.percent)));
}
/** `23:25` today, `Dec 28 09:00` on another day, as the person's clock has it. */
export function clock(at: string): string {
  const [day, minute] = localMinute(at).split(' ') as [string, string];
  return day === localMinute(Date.now()).split(' ')[0]
    ? minute
    : `${new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric' })} ${minute}`;
}
/** One line of it: `5 hours used up until 20:43 · week 4% · month 2%`; empty while nothing has been read. */
export function planUsageLine(view: PlanUsageView | undefined): string {
  if (view?.state !== 'read') return '';
  return (
    view.limits
      .map(
        (limit) =>
          `${LIMIT_WORDS[limit.kind]} ` +
          (limit.reached
            ? 'used up' +
              (limit.resetsAt ? ` until ${clock(limit.resetsAt)}` : '')
            : `${usedPercent(limit)}%`),
      )
      .join(' · ') + (view.problem ? ` · as of ${clock(view.readAt)}` : '')
  );
}
