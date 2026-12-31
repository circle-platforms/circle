import { setTimeout as delay } from 'node:timers/promises';
import { isRecord } from './settings.js';

export interface ToolPage {
  next_cursor: string | null;
  has_more: boolean;
  snapshot?: string;
  full_ref?: string;
}

export interface ToolOperation {
  operation_id: string;
  run_id?: string;
  phase: string;
  poll_after_ms?: number;
}

export interface ToolChoice {
  value: string;
  label?: string;
  source?: string;
}

export interface ToolErrorDetail {
  code: string;
  message: string;
  pointer?: string;
  choices?: ToolChoice[];
  choices_ref?: string;
  needs?: string[];
  conflicts?: string[];
  source_ref?: string;
  operation_id?: string;
  run_id?: string;
  retry_at?: string;
  can_retry?: boolean;
  [key: string]: unknown;
}

export type ToolReplyResult =
  | {
      kind: 'complete';
      trace_id: string;
      value: Record<string, unknown>;
      page?: ToolPage;
      isError: false;
    }
  | {
      kind: 'pending';
      trace_id: string;
      operation: ToolOperation;
      isError: false;
    }
  | {
      kind: 'error';
      trace_id?: string;
      isError: true;
      error?: ToolErrorDetail;
      value?: Record<string, unknown>;
      message: string;
    }
  | {
      kind: 'invalid';
      isError: boolean;
      message: string;
      raw?: Record<string, unknown>;
    };

export const DEFAULT_OPERATION_POLL_MS = 250;
export const MAX_OPERATION_POLL_MS = 30_000;

function firstTextBlock(response: unknown): string | undefined {
  if (!isRecord(response) || !Array.isArray(response.content)) return undefined;
  for (const block of response.content) {
    if (
      isRecord(block) &&
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.length > 0
    )
      return block.text;
  }
  return undefined;
}

function extractPayload(
  response: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(response)) return undefined;
  if (isRecord(response.structuredContent)) return response.structuredContent;
  if (!Array.isArray(response.content)) return undefined;
  for (const block of response.content) {
    if (
      !isRecord(block) ||
      block.type !== 'text' ||
      typeof block.text !== 'string'
    )
      continue;
    try {
      const parsed: unknown = JSON.parse(block.text);
      if (isRecord(parsed)) return parsed;
    } catch {
      /* Non-JSON text block; keep scanning. */
    }
  }
  return undefined;
}

function firstDomainErrorMessage(
  value: Record<string, unknown> | undefined,
): string | undefined {
  if (!value || !Array.isArray(value.errors) || value.errors.length === 0)
    return undefined;
  const first = value.errors[0];
  if (typeof first === 'string' && first.length > 0) return first;
  if (isRecord(first) && typeof first.message === 'string' && first.message)
    return first.message;
  return undefined;
}

function parsePage(raw: unknown): ToolPage | null {
  if (!isRecord(raw) || typeof raw.has_more !== 'boolean') return null;
  const next = raw.next_cursor;
  if (next !== null && (typeof next !== 'string' || next.length === 0))
    return null;
  if ((raw.has_more && next === null) || (!raw.has_more && next !== null))
    return null;
  if (
    raw.snapshot !== undefined &&
    (typeof raw.snapshot !== 'string' || raw.snapshot.length === 0)
  )
    return null;
  if (
    raw.full_ref !== undefined &&
    (typeof raw.full_ref !== 'string' || raw.full_ref.length === 0)
  )
    return null;
  return {
    next_cursor: next,
    has_more: raw.has_more,
    ...(raw.snapshot !== undefined ? { snapshot: raw.snapshot } : {}),
    ...(raw.full_ref !== undefined ? { full_ref: raw.full_ref } : {}),
  };
}

function parseOperation(raw: unknown): ToolOperation | null {
  if (
    !isRecord(raw) ||
    typeof raw.operation_id !== 'string' ||
    raw.operation_id.length === 0 ||
    typeof raw.phase !== 'string' ||
    raw.phase.length === 0
  )
    return null;
  if (
    raw.run_id !== undefined &&
    (typeof raw.run_id !== 'string' || raw.run_id.length === 0)
  )
    return null;
  if (
    raw.poll_after_ms !== undefined &&
    (typeof raw.poll_after_ms !== 'number' ||
      !Number.isInteger(raw.poll_after_ms) ||
      raw.poll_after_ms < 0)
  )
    return null;
  const pollAfterMs = raw.poll_after_ms;
  return {
    operation_id: raw.operation_id,
    phase: raw.phase,
    ...(raw.run_id !== undefined ? { run_id: raw.run_id } : {}),
    ...(pollAfterMs !== undefined ? { poll_after_ms: pollAfterMs } : {}),
  };
}

/**
 * Parses a Hub three-state ToolReply envelope (`complete` / `pending` / `error`),
 * preserving `isError` and all structured error and value fields verbatim.
 */
export function parseToolReply(response: unknown): ToolReplyResult {
  const isError = isRecord(response) && response.isError === true;
  const payload = extractPayload(response);
  const text = firstTextBlock(response);

  if (payload?.state === 'error') {
    const traceId =
      typeof payload.trace_id === 'string' && payload.trace_id.length > 0
        ? payload.trace_id
        : undefined;
    const error = isRecord(payload.error)
      ? (payload.error as ToolErrorDetail)
      : undefined;
    const value = isRecord(payload.value) ? payload.value : undefined;
    if (
      payload.operation !== undefined ||
      payload.page !== undefined ||
      value?.call_result === 'ok' ||
      value?.acceptance === 'accepted'
    ) {
      return {
        kind: 'invalid',
        isError,
        message: 'contradictory error tool reply',
        raw: payload,
      };
    }
    const message =
      (typeof error?.message === 'string' && error.message) ||
      firstDomainErrorMessage(value) ||
      text ||
      'the server answered an error';
    return {
      kind: 'error',
      isError: true,
      ...(traceId !== undefined ? { trace_id: traceId } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(value !== undefined ? { value } : {}),
      message,
    };
  }

  if (isError) {
    const message =
      (payload && typeof payload.message === 'string' && payload.message) ||
      firstDomainErrorMessage(payload) ||
      text ||
      'the server answered an error';
    return {
      kind: 'error',
      isError: true,
      ...(payload !== undefined ? { value: payload } : {}),
      message,
    };
  }

  if (payload?.state === 'pending') {
    const traceId =
      typeof payload.trace_id === 'string' && payload.trace_id.length > 0
        ? payload.trace_id
        : undefined;
    const operation = parseOperation(payload.operation);
    if (
      !traceId ||
      !operation ||
      payload.value !== undefined ||
      payload.error !== undefined ||
      payload.page !== undefined
    ) {
      return {
        kind: 'invalid',
        isError: false,
        message: 'invalid pending tool reply',
        raw: payload,
      };
    }
    return {
      kind: 'pending',
      trace_id: traceId,
      operation,
      isError: false,
    };
  }

  if (payload?.state === 'complete') {
    const traceId =
      typeof payload.trace_id === 'string' && payload.trace_id.length > 0
        ? payload.trace_id
        : undefined;
    if (
      !traceId ||
      !isRecord(payload.value) ||
      payload.operation !== undefined ||
      payload.error !== undefined ||
      (payload.value.acceptance !== undefined &&
        payload.value.acceptance !== 'accepted')
    ) {
      return {
        kind: 'invalid',
        isError: false,
        message: 'invalid complete tool reply',
        raw: payload,
      };
    }
    let page: ToolPage | undefined;
    if (payload.page !== undefined) {
      const parsed = parsePage(payload.page);
      if (!parsed) {
        return {
          kind: 'invalid',
          isError: false,
          message: 'invalid pagination metadata in tool reply',
          raw: payload,
        };
      }
      page = parsed;
    }
    if (
      payload.value.call_result !== undefined &&
      payload.value.call_result !== 'ok'
    ) {
      return {
        kind: 'invalid',
        isError: false,
        message: `contradictory call_result ${JSON.stringify(payload.value.call_result)} on complete tool reply`,
        raw: payload,
      };
    }
    return {
      kind: 'complete',
      trace_id: traceId,
      value: payload.value,
      ...(page !== undefined ? { page } : {}),
      isError: false,
    };
  }

  return {
    kind: 'invalid',
    isError: false,
    message: 'unrecognized tool reply envelope',
    ...(payload !== undefined ? { raw: payload } : {}),
  };
}

/**
 * Resolves an initial ToolReply to a terminal `complete`, `error`, or `invalid` outcome.
 * A `pending` reply is polled strictly via `readOperation(operation_id)` and never re-invokes the original tool.
 */
export async function resolveToolReply(
  initial: unknown,
  options: {
    readOperation?: (
      operationId: string,
      signal: AbortSignal,
    ) => Promise<unknown>;
    signal: AbortSignal;
    maxPolls?: number;
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  },
): Promise<Exclude<ToolReplyResult, { kind: 'pending' }>> {
  let reply = parseToolReply(initial);
  if (reply.kind !== 'pending') return reply;
  if (!options.readOperation) {
    return {
      kind: 'invalid',
      isError: false,
      message: `operation ${reply.operation.operation_id} is pending (${reply.operation.phase}) and get_operation is unavailable`,
    };
  }
  const operationId = reply.operation.operation_id;
  const maxPolls = options.maxPolls;
  const wait =
    options.wait ??
    ((ms: number, signal: AbortSignal) =>
      delay(ms, undefined, { signal }).then(() => undefined));
  for (let poll = 0; maxPolls === undefined || poll < maxPolls; poll++) {
    options.signal.throwIfAborted();
    const requestedMs = reply.operation.poll_after_ms;
    const waitMs = Math.min(
      requestedMs !== undefined && requestedMs > 0
        ? requestedMs
        : DEFAULT_OPERATION_POLL_MS,
      MAX_OPERATION_POLL_MS,
    );
    await wait(waitMs, options.signal);
    const next = await options.readOperation(operationId, options.signal);
    reply = parseToolReply(next);
    if (reply.kind !== 'pending') return reply;
    if (reply.operation.operation_id !== operationId) {
      return {
        kind: 'invalid',
        isError: false,
        message: `get_operation returned mismatched operation_id ${reply.operation.operation_id} (expected ${operationId})`,
      };
    }
  }
  return {
    kind: 'invalid',
    isError: false,
    message: `operation ${operationId} remained pending (${reply.operation.phase}) after ${maxPolls} polls`,
  };
}
