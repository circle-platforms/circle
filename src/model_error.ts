/** Classified cause of a model request or endpoint connection failure. */
export type ModelErrorKind =
  'quota' | 'dns' | 'proxy' | 'timeout' | 'tls' | 'network' | 'auth' | 'model';

export interface ModelErrorDiagnosis {
  kind: ModelErrorKind;
  detail: string;
  status?: number;
}

interface ParsedErrorPayload {
  raw: string;
  text: string;
  detail: string;
  codes: string[];
  param?: string;
}

const QUOTA_CODE_TERMS = [
  'insufficient_quota',
  'quota_exceeded',
  'billing',
  'credit_balance',
  'insufficient_balance',
  'payment_required',
];

/**
 * A refusal worded like a used-up quota that is a rate limit. Alibaba Cloud Model Studio answers a request
 * that goes over the tokens a model is allocated a minute with 429 "Allocated quota exceeded, please increase
 * your quota limit": Throttling.AllocationQuota, and the code insufficient_quota on its OpenAI-compatible
 * endpoints, where the code is the one of a used-up plan too. The same request goes through within the minute,
 * so it is retried as a rate limit; on 2026-12-14, 49 subagents ended on it in three hours, each without a
 * retry. Only a message that begins with these words, on a 429, is meant: the Coding Plan's "hour allocated quota
 * exceeded", "week …" and "month …" say that an allowance is used up until hours or days later, and "Free
 * allocated quota exceeded" says it of the free tier.
 */
const ALLOCATION_THROTTLE_PATTERN = /^(?:\d{3}\s+)?allocated quota exceeded\b/i;

const QUOTA_TEXT_PATTERN =
  /insufficient[_\s-]?quota|quota[_\s-]?exceeded|exceeded your current quota|credit balance is too low|insufficient[_\s-]?(?:balance|credits?|funds)|out of credits?|billing[_\s-]?(?:hard[_\s-]?limit|not[_\s-]?active|error|disabled)|payment required|subscription_sharing_usage_limit_exceeded/i;

const AUTH_CODE_TERMS = new Set([
  'invalid_api_key',
  'incorrect_api_key',
  'authentication_error',
  'permission_error',
  'unauthorized',
  'invalid_x_api_key',
]);

const AUTH_TEXT_PATTERN =
  /\bhttp 40[13]\b|invalid[_\s-]?api[_\s-]?key|incorrect[_\s-]?api[_\s-]?key|api[_\s-]?key[_\s-]?(?:not[_\s-]?valid|invalid|expired|revoked|missing|rejected)|invalid[_\s-]?x-api-key|authentication[_\s-]?(?:failed|error)|unauthorized/i;

function parseErrorPayload(message: string): ParsedErrorPayload {
  const raw = message.trim();
  const text = raw.replace(/\s+/g, ' ');
  let detail = text;
  const codes: string[] = [];
  let param: string | undefined;
  const jsonAt = message.indexOf('{');
  if (jsonAt >= 0) {
    try {
      const body = JSON.parse(message.slice(jsonAt)) as {
        error?:
          | {
              message?: unknown;
              type?: unknown;
              code?: unknown;
              param?: unknown;
            }
          | string;
        message?: unknown;
        detail?: unknown;
        code?: unknown;
        type?: unknown;
        param?: unknown;
      };
      const error = body.error;
      const inner =
        typeof error === 'string'
          ? error
          : typeof error?.message === 'string'
            ? error.message
            : typeof body.message === 'string'
              ? body.message
              : typeof body.detail === 'string'
                ? body.detail
                : '';
      if (inner) detail = inner;
      for (const candidate of [
        typeof error === 'object' && error ? error.code : undefined,
        typeof error === 'object' && error ? error.type : undefined,
        body.code,
        body.type,
      ]) {
        if (typeof candidate === 'string' && candidate.trim())
          codes.push(candidate.trim().toLowerCase());
      }
      const rawParam =
        typeof error === 'object' && error && typeof error.param === 'string'
          ? error.param
          : typeof body.param === 'string'
            ? body.param
            : undefined;
      if (rawParam?.trim()) param = rawParam.trim().toLowerCase();
    } catch {
      /* Not JSON; keep raw message intact. */
    }
  }
  return { raw, text, detail, codes, ...(param ? { param } : {}) };
}

/** Whether an endpoint failure reports quota or balance exhaustion rather than transient rate limits. */
export function isQuotaFailureText(
  message: string,
  status?: number,
  extraCodes: readonly string[] = [],
  extraMessages: readonly string[] = [],
): boolean {
  if (status === 402) return true;
  const parsed = parseErrorPayload(message);
  const allCodes = [
    ...parsed.codes,
    ...extraCodes.map((value) => value.toLowerCase()),
  ];
  const said = [parsed.text, parsed.detail, ...extraMessages];
  if (
    allCodes.includes('throttling.allocationquota') ||
    ((status === undefined || status === 429) &&
      said.some((value) => ALLOCATION_THROTTLE_PATTERN.test(value)))
  )
    return false;
  if (
    allCodes.some((code) =>
      QUOTA_CODE_TERMS.some((term) => code.includes(term)),
    )
  )
    return true;
  return said.some(
    (value) =>
      QUOTA_TEXT_PATTERN.test(value) ||
      (status === 429 && value.includes('余额不足或无可用资源包')),
  );
}

/** The registered `code` and `type` fields a failed turn's `run_error` event carries, as its error held them. */
export function runErrorCodes(payload: Record<string, unknown>): string[] {
  const codes = payload.error_codes;
  return Array.isArray(codes)
    ? codes.filter((code): code is string => typeof code === 'string')
    : [];
}

/** What the endpoint itself said, without the status before it or the JSON around it. */
export function endpointWords(message: string): string {
  return parseErrorPayload(message).detail.replace(/^\d{3}\s+/, '');
}

function conciseDetail(detail: string, text: string): string {
  return detail || text;
}

/**
 * Classify quota, network, DNS, proxy, timeout, TLS, and auth failures for actionable user guidance.
 * `extraCodes` are the registered codes the failing error carried, which a message may leave out.
 */
export function classifyModelConnectionFailure(
  message: string,
  status?: number,
  extraCodes: readonly string[] = [],
): ModelErrorDiagnosis | undefined {
  const code =
    typeof status === 'number' && Number.isFinite(status) ? status : undefined;
  const parsed = parseErrorPayload(message);
  const { text, detail, codes } = parsed;
  if (isQuotaFailureText(message, code, extraCodes))
    return { kind: 'quota', detail: conciseDetail(detail, text), status: code };
  if (
    /TLS failure|ERR_(?:TLS|SSL)_[A-Z0-9_]+|SELF_SIGNED|UNABLE_TO_VERIFY|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|untrusted certificate|certificate verify failed/i.test(
      text,
    )
  )
    return { kind: 'tls', detail: conciseDetail(detail, text), status: code };
  if (/DNS failure|\b(?:ENOTFOUND|EAI_AGAIN)\b/i.test(text))
    return { kind: 'dns', detail: conciseDetail(detail, text), status: code };
  if (
    code === 407 ||
    /proxy failure|Proxy response|\(407\)|\bHTTP 407\b|\bERR_PROXY\w*/i.test(
      text,
    )
  )
    return { kind: 'proxy', detail: conciseDetail(detail, text), status: code };
  if (
    code === 408 ||
    code === 504 ||
    code === 524 ||
    /timeout failure|\b(?:ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)\b|TimeoutError|APIConnectionTimeoutError|timed? ?out|no content from the model for \d+s/i.test(
      text,
    )
  )
    return {
      kind: 'timeout',
      detail: conciseDetail(detail, text),
      status: code,
    };
  if (
    /connection failure|\b(?:ECONNREFUSED|ECONNRESET|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|EPIPE|UND_ERR_SOCKET)\b|fetch failed|Connection error|APIConnectionError|socket hang up|network error/i.test(
      text,
    )
  )
    return {
      kind: 'network',
      detail: conciseDetail(detail, text),
      status: code,
    };
  if (
    code === 401 ||
    code === 403 ||
    codes.some((entry) => AUTH_CODE_TERMS.has(entry)) ||
    [text, detail].some((value) => AUTH_TEXT_PATTERN.test(value))
  )
    return { kind: 'auth', detail: conciseDetail(detail, text), status: code };
  return undefined;
}

const OWN_WORDS =
  /^(?:OpenCode did not accept this key|OpenCode refused this|OpenCode wants a balance|OpenCode does not let this key use|OpenCode Go does not take this key|This key has no OpenCode Go plan)\b/;

const MODEL_NOT_FOUND_CODES = new Set([
  'model_not_found',
  'unknown_model',
  'invalid_model',
  'modelnotfound',
  'deploymentnotfound',
]);

interface ModelErrorParts {
  full: string;
  folded?: string;
}

function formatModelErrorParts(
  message: string,
  status?: number,
  extraCodes: readonly string[] = [],
): ModelErrorParts {
  const code =
    typeof status === 'number' && Number.isFinite(status) ? status : undefined;
  const parsed = parseErrorPayload(message);
  const { raw, text, codes } = parsed;
  const allCodes = [
    ...codes,
    ...extraCodes.map((entry) => entry.trim().toLowerCase()),
  ];
  // These say themselves what is wrong and what to do (opencode.ts)
  if (OWN_WORDS.test(text)) return { full: raw };
  const diagnosis = classifyModelConnectionFailure(message, code, extraCodes);
  const suffix = raw ? ` · ${raw}` : '';
  const withFolded = (
    shortReason: string,
    tail: string,
    extraDetail: string,
  ): ModelErrorParts => ({
    full: `${shortReason}${extraDetail ? ` · ${extraDetail}` : ''}${tail}`,
    folded: extraDetail ? `${shortReason}${tail} · ctrl+o` : undefined,
  });
  if (diagnosis?.kind === 'quota')
    return withFolded(
      'Quota or credit balance exhausted',
      '. Top up your account or switch key/model via /login or /models.',
      raw,
    );
  if (diagnosis?.kind === 'dns')
    return withFolded(
      'Could not resolve endpoint address (DNS)',
      '. Check network, VPN/HTTPS_PROXY, or endpoint URL via /login.',
      raw,
    );
  if (diagnosis?.kind === 'proxy')
    return withFolded(
      'Proxy failed to reach model endpoint',
      '. Check HTTPS_PROXY / HTTP_PROXY, proxy credentials, or VPN, then /login if URL changed.',
      raw,
    );
  if (diagnosis?.kind === 'timeout')
    return withFolded(
      'Model endpoint timed out',
      '. Check network stability, VPN/HTTPS_PROXY, or switch endpoint via /login.',
      raw,
    );
  if (diagnosis?.kind === 'tls')
    return withFolded(
      'TLS connection to endpoint failed',
      '. Check certificates, proxy/MITM, or endpoint URL via /login.',
      raw,
    );
  if (diagnosis?.kind === 'network')
    return withFolded(
      'Could not connect to model endpoint',
      '. Check network, VPN/HTTPS_PROXY, and endpoint base URL via /login.',
      raw,
    );
  if (diagnosis?.kind === 'auth')
    return {
      full: `API key or authentication rejected${suffix} · /login to change the key`,
      folded: raw
        ? 'API key or authentication rejected · /login to change the key · ctrl+o'
        : undefined,
    };
  const notFound = code === 404 || allCodes.includes('not_found_error');
  const modelProblem =
    allCodes.some((entry) => MODEL_NOT_FOUND_CODES.has(entry)) ||
    (notFound && parsed.param === 'model');
  if (modelProblem)
    return withFolded(
      'Unknown model',
      '. /models lists what this endpoint offers.',
      raw,
    );
  if (notFound)
    return withFolded(
      `Endpoint or resource not found${code ? ` (HTTP ${code})` : ''}`,
      '. Check the endpoint URL or model name via /login or /models.',
      raw,
    );
  if (text.includes('{'))
    return withFolded(
      `The endpoint rejected the request${code ? ` (${code})` : ''}`,
      '.',
      raw,
    );
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine && raw.includes('\n'))
    return { full: raw, folded: `${firstLine} · ctrl+o` };
  return { full: raw };
}

/**
 * A short one-line reason with `ctrl+o` when the full endpoint or runtime error
 * carries extra detail. Returns undefined when there is nothing folded away.
 */
export function modelErrorFolded(
  message: string,
  status?: number,
  extraCodes: readonly string[] = [],
): string | undefined {
  return formatModelErrorParts(message, status, extraCodes).folded;
}

/**
 * A model failure as the terminal should say it. Endpoints often answer with a JSON body;
 * quota, network, auth and bad model names explain both the cause and how to recover.
 * Endpoint and runtime words are kept whole without truncating.
 */
export function friendlyModelError(
  message: string,
  status?: number,
  extraCodes: readonly string[] = [],
): string {
  return formatModelErrorParts(message, status, extraCodes).full;
}
