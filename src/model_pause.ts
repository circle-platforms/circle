import {
  classifyModelConnectionFailure,
  endpointWords,
} from './model_error.js';
import { errorCodes, errorKind, httpStatus } from './model_guard.js';
import type { CheckpointStore } from './checkpoint_store.js';

export type ModelPauseReason = 'quota' | 'auth' | 'rate_limit';

export interface ModelPauseState {
  sessionId: string;
  head: string | null;
  reason: ModelPauseReason;
  message: string;
  status?: number;
  model: string;
  pausedAt: number;
}

const CONNECTION_DRIFT =
  /saved connection changed|reconnect before (?:continuing|sending)/i;
const RATE_LIMIT = /\brate[_\s-]?limit(?:ed)?\b|\btoo many requests\b/i;
// Words a conversation can hold as well, and a refused request may quote it: each counts only where the endpoint or
// Circle would say it. A used-up plan is also said inside an accepted stream, where no status comes with it
const USED_UP_PLAN = /\busage limit reached\b/i;
// A ChatGPT sign-in that is missing or over is found before a request
const SIGNED_OUT = /^(?:not signed in to ChatGPT|ChatGPT sign-in has ended)\b/i;
const SPENT_LIMIT =
  /^(?:(?:key|budget) limit exceeded|you have reached your (?:specified )?(?:workspace )?API usage limits)\b/i;

/** Whether the endpoint says that a limit someone set on spending is reached, which comes as a 400, a 403 or a 429. */
export function isSpentLimit(message: string): boolean {
  return SPENT_LIMIT.test(endpointWords(message));
}

/**
 * Classify turn failures that pause a turn until billing, auth, or model rate limits recover. `codes` are the
 * registered codes the failing error carried, as the failed turn's `run_error` event hands them over.
 */
export function classifyRecoverableModelPause(
  message: string,
  status?: number,
  error?: unknown,
  codes: readonly string[] = [],
): { reason: ModelPauseReason; status?: number } | undefined {
  const code = status ?? (error !== undefined ? httpStatus(error) : undefined);
  if (CONNECTION_DRIFT.test(message)) return undefined;
  if (isSpentLimit(message))
    return { reason: 'quota', ...(code !== undefined ? { status: code } : {}) };
  if (code === undefined && SIGNED_OUT.test(message)) return { reason: 'auth' };
  const diagnosis = classifyModelConnectionFailure(message, code, [
    ...codes,
    ...(error !== undefined ? errorCodes(error) : []),
  ]);
  if (diagnosis?.kind === 'quota' || diagnosis?.kind === 'auth') {
    const resolved = diagnosis.status ?? code;
    return resolved !== undefined
      ? { reason: diagnosis.kind, status: resolved }
      : { reason: diagnosis.kind };
  }
  if (code === 402) return { reason: 'quota', status: 402 };
  if (code === 401 || code === 403) return { reason: 'auth', status: code };
  if (
    code === 429 ||
    (error !== undefined && errorKind(error) === 'rate_limit') ||
    RATE_LIMIT.test(message) ||
    ((code === undefined || code === 200) && USED_UP_PLAN.test(message))
  )
    return { reason: 'rate_limit', status: code ?? 429 };
  return undefined;
}

/** Whether the active branch ends on an unanswered prompt or completed tool batch with no saved reply. */
export function hasResumableBranchTip(
  store: CheckpointStore,
  sessionId: string,
): boolean {
  const last = store
    .messages(sessionId)
    .findLast((message) => !message.internal);
  return Boolean(
    last && ((last.role === 'user' && !last.shell) || last.role === 'tool'),
  );
}

/** Whether a recorded pause still matches an idle writable session tip that can be resumed directly. */
export function canAutoResumePausedTurn(
  store: CheckpointStore,
  pause: ModelPauseState | undefined,
  sessionId: string,
  options: { viewOnly?: boolean; busy?: boolean; closing?: boolean } = {},
): boolean {
  if (!pause || pause.sessionId !== sessionId) return false;
  if (options.viewOnly || options.busy || options.closing) return false;
  const session = store.get(sessionId);
  if (!session || session.head !== pause.head) return false;
  return hasResumableBranchTip(store, sessionId);
}
