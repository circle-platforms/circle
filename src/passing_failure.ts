// Which failures of a model request pass with nobody doing anything: a lost network, a busy endpoint,
// an answer that broke off. A refused key, a plan that is used up and a request that the endpoint
// turns down need a person.
import {
  isContextLimitError,
  ModelCompletionFailure,
} from './model_completion.js';
import {
  errorKind,
  PlanLimitReached,
  RetriesExhausted,
  retryAfterMs,
  TextRepetitionLoop,
} from './model_guard.js';
import { classifyRecoverableModelPause } from './model_pause.js';

/** The answer itself is what is refused: the same request gets the same. */
const REFUSED = new Set(['filtered', 'context_limit']);

/** When to ask again at the earliest, or nothing for a failure that needs a person. */
export function passesAt(error: unknown, now = Date.now()): number | undefined {
  const last = error instanceof RetriesExhausted ? error.last : error;
  if (last instanceof PlanLimitReached) return last.resetsAt;
  if (isContextLimitError(last)) return undefined;
  if (last instanceof ModelCompletionFailure)
    return REFUSED.has(last.code) ? undefined : now;
  if (last instanceof TextRepetitionLoop) return now;
  const paused = classifyRecoverableModelPause(
    last instanceof Error ? last.message : String(last),
    undefined,
    last,
  );
  if (paused && paused.reason !== 'rate_limit') return undefined;
  return errorKind(last) ? now + (retryAfterMs(last, now) ?? 0) : undefined;
}
