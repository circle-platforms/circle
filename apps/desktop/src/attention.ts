import {
  pauseReason,
  type AutomationNotice,
} from '../../../src/session_automation_text.js';
import { pausedItself } from '../../../src/session_goal.js';
import type { RuntimeUpdate } from './runtime-protocol';

export interface Attention {
  /** Requests waiting for a person, for the dock badge. */
  badge: number;
  /** Whether any session is working, for the taskbar's progress bar. */
  busy: boolean;
  /** System notifications to show while the window is in the background. */
  notices: { title: string; body: string; sessionId: string }[];
}

/**
 * What the app shows outside its window for one runtime update: a badge for the requests
 * that wait, a busy bar, and a notification for a new request, a turn that ended, or a goal
 * that ended or paused by itself. A goal goes on from turn to turn: those are not announced.
 * `seen` keeps the request ids already announced, so each is announced once; `text`
 * gives the words in the window's language (native-text.ts).
 */
export function attention(
  update: RuntimeUpdate,
  seen: Set<string>,
  text: (english: string) => string,
): Attention {
  const snapshot = update.snapshot;
  const pending = snapshot.interactions.filter(
    (item) => item.status === 'pending',
  );
  const notices: Attention['notices'] = [];
  for (const item of pending) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const detail = item.command ?? item.target ?? '';
    const approval = item.kind === 'approval';
    notices.push({
      title: approval
        ? text('Circle needs your approval')
        : item.kind === 'secret'
          ? text('Circle needs a secret')
          : text('Circle has a question'),
      body: approval
        ? [item.tool, detail].filter(Boolean).join(' · ')
        : item.title,
      sessionId: item.sessionId,
    });
  }
  for (const id of seen)
    if (!pending.some((item) => item.id === id)) seen.delete(id);
  const event = update.event;
  // A subagent's run ends inside its parent's turn; only the session you talk to counts.
  const session = snapshot.sessions.find((row) => row.id === event?.sessionId);
  if (
    session &&
    (event?.kind === 'run_end' || event?.kind === 'run_error') &&
    !event.payload.interrupted &&
    !event.goalTells
  )
    notices.push({
      title:
        event.kind === 'run_end'
          ? text('Circle finished')
          : text('Circle stopped with an error'),
      body: session.title,
      sessionId: session.id,
    });
  const goal =
    session && event?.kind === 'info'
      ? goalNotice(
          event.payload.automation_notice as AutomationNotice | undefined,
          text,
        )
      : undefined;
  if (goal) notices.push({ ...goal, sessionId: session!.id });
  return {
    badge: pending.length,
    busy: snapshot.sessions.some((row) => row.state === 'waiting'),
    notices,
  };
}
/** What is said of a goal that has ended, or that stands still without the person having paused it. */
function goalNotice(
  notice: AutomationNotice | undefined,
  text: (english: string) => string,
): { title: string; body: string } | undefined {
  if (notice?.kind !== 'goal' || !notice.goal) return undefined;
  const { event, goal } = notice;
  const paused = event === 'paused' && pausedItself(goal.pause);
  if (event !== 'ended' && !paused) return undefined;
  const title = paused
    ? 'Goal paused'
    : goal.status === 'impossible'
      ? 'Goal impossible'
      : 'Goal complete';
  const reason = paused ? pauseReason(goal.pause!, text) : goal.review?.reason;
  return {
    title: text(title),
    body: [goal.title || goal.objective, reason].filter(Boolean).join(' · '),
  };
}
