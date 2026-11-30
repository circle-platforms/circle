import { classifyModelConnectionFailure } from './model_error.js';
import { errorKind, httpStatus } from './model_guard.js';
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

/** Classify turn failures that pause a turn until billing, auth, or model rate limits recover. */
export function classifyRecoverableModelPause(
  message: string,
  status?: number,
  error?: unknown,
): { reason: ModelPauseReason; status?: number } | undefined {
  const code = status ?? (error !== undefined ? httpStatus(error) : undefined);
  if (CONNECTION_DRIFT.test(message)) return undefined;
  const diagnosis = classifyModelConnectionFailure(message, code);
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
    RATE_LIMIT.test(message)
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
