import { desktopText } from './locale.js';
import { isNetworkFailure, networkError } from './net.js';
import { apiFamily, isProtocol, OPENCODE_PROTOCOL } from './protocols.js';
import { chatgptModels } from './chatgpt_plan.js';
import { USER_AGENT } from './version.js';
export interface ProbeResult {
  protocol: string;
  models: string[];
  inferred: boolean;
  base_url: string;
  status: 'discovered' | 'empty' | 'failed';
  detail: string;
}
const PROTOCOL_ERROR = 'protocol must be openai, anthropic or responses';
const BAD_URL =
  'use an http(s) API base URL without credentials, query or fragment';
export function normalizeBaseUrl(baseUrl: string, protocol: string): string {
  if (!isProtocol(protocol)) throw new Error(PROTOCOL_ERROR);
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    // Not a URL at all: the same words as a URL of the wrong kind
    throw new Error(BAD_URL);
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.port === '0' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(BAD_URL);
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (apiFamily(protocol) === 'anthropic')
    url.pathname = url.pathname.replace(/\/v1$/, '');
  // The root stands above the paths of the single APIs, which the service's list adds.
  if (protocol === OPENCODE_PROTOCOL)
    url.pathname = url.pathname.replace(
      /\/(?:openai|anthropic)(?:\/v1)?$|\/v1$/,
      '',
    );
  return url.toString().replace(/\/+$/, '');
}
/** An address and nothing else, which may stand on the screen: one with a key pasted behind it may not. */
export function addressAlone(text: string): boolean {
  return /^https?:\/\/\S*$/i.test(text.trim()) && !/sk[_-]/i.test(text);
}
// What setup says the endpoint answered.
export function probeSummary(found: ProbeResult): string {
  if (found.status === 'failed' || found.inferred)
    return (
      'model discovery failed' +
      (found.inferred ? '; protocol is unverified' : '') +
      (found.detail ? ` (${found.detail})` : '')
    );
  if (!found.models.length)
    return `endpoint returned an empty model list (${found.protocol})`;
  return `discovered ${found.models.length} models (${found.protocol})`;
}
// Long enough for a distant endpoint on a slow network: a model list answered after 2.5 s
// was reported as a failure. A request that runs out of it ends discovery, because the same
// host does not answer the next candidate URL any sooner.
export const DISCOVERY_TIMEOUT = 10_000;
export function inferProtocolHint(base: string): string | undefined {
  if (/anthropic/i.test(base)) return 'anthropic';
  if (/openai|compatible-mode|openrouter|\/v1\/chat|azure/i.test(base))
    return 'openai';
  return undefined;
}
export async function resolveEndpoint(
  baseUrl: string,
  apiKey: string,
  options: { timeout?: number; protocol?: string } = {},
): Promise<ProbeResult> {
  if (options.protocol && !isProtocol(options.protocol))
    throw new Error(PROTOCOL_ERROR);
  // A ChatGPT plan lists the account's models in its own shape.
  if (options.protocol === 'chatgpt') {
    const base = baseUrl.trim().replace(/\/+$/, '');
    try {
      const models = await chatgptModels(base, apiKey, options.timeout);
      return {
        protocol: 'chatgpt',
        models,
        inferred: false,
        base_url: base,
        status: models.length ? 'discovered' : 'empty',
        detail: '',
      };
    } catch (error) {
      return {
        protocol: 'chatgpt',
        models: [],
        inferred: false,
        base_url: base,
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  // A Responses endpoint lists its models where an OpenAI one does.
  if (options.protocol === 'responses')
    return {
      ...(await resolveEndpoint(baseUrl, apiKey, {
        ...options,
        protocol: 'openai',
      })),
      protocol: 'responses',
    };
  const preferred = options.protocol || inferProtocolHint(baseUrl) || 'openai';
  const failures: string[] = [];
  let empty: ProbeResult | undefined;
  let base: string;
  try {
    base = normalizeBaseUrl(baseUrl, 'openai');
  } catch {
    return {
      protocol: preferred,
      models: [],
      inferred: !options.protocol,
      base_url: '',
      status: 'failed',
      detail: 'invalid API base URL',
    };
  }
  if (!apiKey)
    return {
      protocol: preferred,
      models: [],
      inferred: !options.protocol,
      base_url: base,
      status: 'failed',
      detail: desktopText('missing API key'),
    };
  search: for (const protocol of options.protocol
    ? [options.protocol]
    : [preferred, preferred === 'openai' ? 'anthropic' : 'openai']) {
    const bases =
      protocol === 'anthropic'
        ? [normalizeBaseUrl(base, 'anthropic')]
        : /\/v\d+(beta\d*)?(?:\/|$)/.test(new URL(base).pathname)
          ? [base]
          : [base, base + '/v1'];
    for (const resolved of bases) {
      try {
        const headers: Record<string, string> =
          protocol === 'anthropic'
            ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
            : { Authorization: `Bearer ${apiKey}` };
        headers['User-Agent'] = USER_AGENT;
        const url = new URL(
          resolved + (protocol === 'anthropic' ? '/v1/models' : '/models'),
        );
        const ids: string[] = [];
        const cursors = new Set<string>();
        let problem = '';
        // Keep the default page size for compatible gateways; follow every has_more page.
        // A failed later page must not be reported as a complete online list.
        for (let page = 0; ; page++) {
          if (page === 1000) {
            problem = 'model pagination limit exceeded';
            break;
          }
          const response = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(options.timeout ?? DISCOVERY_TIMEOUT),
          });
          if (!response.ok) {
            problem = `http ${response.status}`;
            break;
          }
          const body: unknown = await response.json();
          const data =
            body && typeof body === 'object'
              ? (body as {
                  data?: unknown;
                  has_more?: unknown;
                  last_id?: unknown;
                })
              : undefined;
          const items =
            protocol === 'openai' && Array.isArray(body) ? body : data?.data;
          if (
            !Array.isArray(items) ||
            items.some(
              (item) => typeof item?.id !== 'string' || !item.id.trim(),
            )
          ) {
            problem = 'invalid model list';
            break;
          }
          ids.push(...items.map((item) => String(item.id)));
          if (protocol !== 'anthropic' || !data?.has_more) break;
          const cursor = data.last_id;
          if (
            data.has_more !== true ||
            !items.length ||
            typeof cursor !== 'string' ||
            !cursor.trim() ||
            cursors.has(cursor)
          ) {
            problem = 'invalid model pagination';
            break;
          }
          cursors.add(cursor);
          url.searchParams.set('after_id', cursor);
        }
        if (problem) {
          failures.push(problem);
          continue;
        }
        const models = [...new Set(ids)];
        const result: ProbeResult = {
          protocol,
          models,
          inferred: false,
          base_url: resolved,
          status: models.length ? 'discovered' : 'empty',
          detail: '',
        };
        if (models.length) return result;
        empty ??= result;
      } catch (error) {
        failures.push(
          isNetworkFailure(error)
            ? networkError(error, resolved).message
            : 'connection failed or invalid JSON',
        );
        if ((error as { name?: unknown })?.name === 'TimeoutError')
          break search;
      }
    }
  }
  return (
    empty ?? {
      protocol: preferred,
      models: [],
      inferred: !options.protocol,
      base_url: base,
      status: 'failed',
      detail: [...new Set(failures)].join(', '),
    }
  );
}
