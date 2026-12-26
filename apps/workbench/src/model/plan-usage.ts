import { useCallback, useEffect, useRef } from 'react';
import type { PlanLimit, PlanUsageView } from '../../../../src/plan_usage';
import type { RuntimePort, WorkbenchSnapshot } from './types';

/** The runtime asks the plan's service this often at most. */
const EVERY_MS = 60_000;
/** The service counts a turn a moment after its end. */
const AFTER_TURN_MS = 600;

/** How much of a limit is used, in whole percent: 100 is a limit that is reached, and no other. */
export function usedPercent(limit: PlanLimit): number {
  return limit.reached
    ? 100
    : Math.min(99, Math.max(0, Math.round(limit.percent)));
}
export function limitState(limit: PlanLimit): 'near' | 'over' | undefined {
  return limit.reached ? 'over' : usedPercent(limit) >= 80 ? 'near' : undefined;
}
/** The limit nearest to its end; the shorter period where two are equal (the limits come shortest first). */
export function nearestLimit(
  limits: readonly PlanLimit[],
): PlanLimit | undefined {
  return limits.toSorted((a, b) => usedPercent(b) - usedPercent(a))[0];
}
/** How long until the usage is asked for again: a moment, or until the last reading is a minute old. */
export function nextReading(lastRead: number, now: number): number {
  // A clock that was put back is no reason to wait longer
  const left = Math.min(EVERY_MS, Math.max(0, lastRead + EVERY_MS - now));
  return left + AFTER_TURN_MS;
}
/** The first reset that these numbers do not know of yet. */
export function nextReset(view?: PlanUsageView): number | undefined {
  if (view?.state !== 'read') return undefined;
  const resets = view.limits
    .map(({ resetsAt }) => Date.parse(resetsAt ?? ''))
    .filter((reset) => reset > Date.parse(view.readAt));
  return resets.length ? Math.min(...resets) : undefined;
}

/**
 * How much of the connection's plan is used, kept fresh while what shows it is open: asked for when
 * that opens, when a person asks (`wanted`), for another connection, after a turn has ended and when
 * a limit starts again. Undefined until it is known.
 */
export function usePlanUsage(
  runtime: Pick<RuntimePort, 'mode' | 'request'>,
  snapshot: WorkbenchSnapshot,
  wanted = false,
): PlanUsageView | undefined {
  const view = snapshot.planUsage;
  // A connection without a plan, or with one that is shown elsewhere, has nothing to ask for
  const live =
    runtime.mode === 'live' &&
    !!snapshot.runtime?.connected &&
    view?.state !== 'none' &&
    view?.state !== 'elsewhere';
  const unknown = !view;
  // The plan is one for all conversations: a turn of any of them counts
  const busy = snapshot.sessions
    .filter((session) => session.state !== 'idle')
    .map(({ id }) => id);
  const lastRead = useRef(0);
  if (view?.state === 'read' && !view.problem)
    lastRead.current = Date.parse(view.readAt);
  const asking = useRef(false);
  const ask = useCallback(() => {
    if (asking.current) return;
    asking.current = true;
    lastRead.current = Date.now();
    // An answer that does not come leaves what is shown; the snapshot carries one that does
    void Promise.resolve(runtime.request('plan-usage'))
      .catch(() => {})
      .finally(() => {
        asking.current = false;
      });
  }, [runtime]);
  // One reading waits at a time, and no later turn puts it off: turns may follow each other without a pause
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const askSoon = useCallback(() => {
    if (timer.current) return;
    timer.current = setTimeout(
      () => {
        timer.current = undefined;
        ask();
      },
      nextReading(lastRead.current, Date.now()),
    );
  }, [ask]);
  /** For a person who looks: now, or once the numbers are a minute old. */
  const look = useCallback(() => {
    if (asking.current) return;
    if (nextReading(lastRead.current, Date.now()) > AFTER_TURN_MS) askSoon();
    else ask();
  }, [ask, askSoon]);
  useEffect(() => {
    if (live) look();
  }, [live, look]);
  useEffect(() => {
    if (live && wanted) look();
  }, [live, wanted, look]);
  useEffect(() => {
    if (live && unknown) ask();
  }, [live, unknown, ask]);
  const before = useRef(busy);
  useEffect(() => {
    const ended = before.current.some((id) => !busy.includes(id));
    before.current = busy;
    if (live && ended) askSoon();
  }, [live, busy.join(), askSoon]);
  const reset = nextReset(view);
  useEffect(() => {
    if (!live || !reset || reset <= Date.now()) return;
    let clock: ReturnType<typeof setTimeout>;
    // By steps: a timer stands still while the computer sleeps, and one of more than 24.8 days fires at once
    const wait = () => {
      const left = reset - Date.now();
      if (left > 0) clock = setTimeout(wait, Math.min(left, EVERY_MS));
      else askSoon();
    };
    wait();
    return () => clearTimeout(clock);
  }, [live, reset, askSoon]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    },
    [live, ask],
  );
  // Nothing asks in the preview: what its state has is all there is
  return view ?? (live ? undefined : { state: 'none' });
}
