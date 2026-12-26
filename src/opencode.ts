// OpenCode's inference service: the models it lists, the limits of its plan, and what its refusals
// mean to a person. The list says through which API each model is asked, so Circle keeps it in the
// data folder: a model client is made without waiting for the network, and a list that has changed
// moves no conversation under way to another API.
// Sources: docs/development/provider-presets.md.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  reasoningControls,
  validControls,
  type ReasoningControls,
} from './catalog_routes.js';
import { isEffortLevel, type EffortLevel } from './effort.js';
import { isNetworkFailure, networkError } from './net.js';
import { providerPreset } from './providers.js';
import { isRecord, withPrivateJsonLock, writePrivateJson } from './settings.js';
import { USER_AGENT } from './version.js';

const SCHEMA = 'circle.opencode-models/v1';
const TIMEOUT = 10_000;
const DAY = 86_400_000;
/** The APIs of the list that Circle speaks, by the names the list gives them. */
const APIS = {
  'chat-completions': 'openai',
  messages: 'anthropic',
  responses: 'responses',
} as const;
export type OpenCodeApi = (typeof APIS)[keyof typeof APIS];
const API_NAMES: Record<OpenCodeApi, string> = {
  openai: 'Chat Completions',
  anthropic: 'Messages',
  responses: 'Responses',
};
export const openCodeApiName = (api: OpenCodeApi): string => API_NAMES[api];

export interface OpenCodeModel extends ReasoningControls {
  id: string;
  name: string;
  /** The API it is asked through, and where that is under the root. */
  protocol: OpenCodeApi;
  path: string;
  context?: number;
  /** The most a request may hold, where that is less than the context. */
  input?: number;
  output?: number;
  image?: boolean;
  /** The depth it reasons at where a request names none. */
  startEffort?: EffortLevel;
  /** It trains on what it is sent. */
  training?: boolean;
  /** Not every region may use it. */
  limited?: boolean;
  beta?: boolean;
  /** It costs nothing and draws on no limit of the plan. */
  free?: boolean;
}
export interface OpenCodeList {
  readAt: string;
  models: OpenCodeModel[];
  /** Ids that only OpenCode's own client may use. */
  reserved: string[];
  /** Ids an older list had and this one has not. */
  gone: string[];
}

export type PlanLimitKind = 'rolling' | 'weekly' | 'monthly';
export interface PlanLimit {
  kind: PlanLimitKind;
  status: string;
  percent: number;
  /** ISO time. */
  resetsAt?: string;
  reached: boolean;
}

/** Two keys at one address are two accounts. The key itself is kept nowhere but where it is used. */
const connectionOf = (root: string, key: string): string =>
  createHash('sha256')
    .update(JSON.stringify([root, key]))
    .digest('hex');
const rootOf = (root: string): string => root.trim().replace(/\/+$/, '');
/** Whether `at` lies less than `age` milliseconds back. A clock that was set back puts it ahead: then nobody knows. */
export const within = (at: number, age: number, now: number): boolean =>
  now >= at && now - at < age;
/** The plan and pay as you go differ by their root alone, also behind a relay. */
export function isOpenCodePlan(root: string): boolean {
  return /\/go$/.test(rootOf(root));
}
export function openCodeName(root: string): string {
  return isOpenCodePlan(root) ? 'OpenCode Go' : 'OpenCode';
}
const KEY_PAGE = 'https://opencode.ai/console';

/** Where an API is under the root, unless the list says otherwise. */
export const usualPath = (api: OpenCodeApi): string =>
  api === 'anthropic' ? '/anthropic' : '/openai/v1';
export const OPENCODE_APIS: readonly OpenCodeApi[] = Object.values(APIS);
/** What stands in a list as a model's base, as a path under the root that the key is for: a key goes to no other address. */
function pathUnder(root: string, base: unknown, api: OpenCodeApi): string {
  const usual = usualPath(api);
  if (typeof base !== 'string') return usual;
  const said = rootOf(base);
  for (const known of [
    rootOf(root),
    providerPreset('opencode-go').baseUrl,
    providerPreset('opencode').baseUrl,
  ])
    if (said.startsWith(known + '/')) {
      const path = said.slice(known.length);
      if (!/^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/.test(path)) return usual;
      return api === 'anthropic' ? path.replace(/\/v1$/, '') : path;
    }
  return usual;
}
const whole = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** The chat models of the service's answer, those that train on what they are sent last. */
export function parseOpenCodeModels(
  raw: unknown,
  root: string,
): Pick<OpenCodeList, 'models' | 'reserved'> {
  const rows = isRecord(raw) ? raw.data : raw;
  if (!Array.isArray(rows))
    throw new OpenCodeError(
      "This address did not answer with OpenCode's model list. Check the address, and whether your network asks you to sign in.",
    );
  const models = new Map<string, OpenCodeModel>();
  const reserved: string[] = [];
  for (const row of rows) {
    if (
      !isRecord(row) ||
      typeof row.id !== 'string' ||
      !row.id.trim() ||
      row.type !== 'chat'
    )
      continue;
    const text =
      isRecord(row.cost) && isRecord(row.cost.text) ? row.cost.text : {};
    const free = isRecord(text.input) && text.input.price === 0;
    if (row.id.endsWith('-free') && free) {
      reserved.push(row.id);
      continue;
    }
    const wanted = String(row.recommended_api ?? '');
    const known = Object.hasOwn(APIS, wanted);
    // Another API than the three (Gemini's own): the service translates Responses for it.
    const protocol = known ? APIS[wanted as keyof typeof APIS] : 'responses';
    const api =
      known && isRecord(row.api) && isRecord(row.api[wanted])
        ? row.api[wanted]
        : {};
    const reasoning = isRecord(row.capabilities)
      ? row.capabilities.reasoning
      : undefined;
    const override = isRecord(api.capabilities)
      ? api.capabilities.reasoning
      : undefined;
    const said = {
      ...(isRecord(reasoning) ? reasoning : {}),
      ...(isRecord(override) ? override : {}),
    } as Record<string, unknown>;
    const start = isRecord(said.default) ? said.default.value : said.default;
    const limit = isRecord(row.limit) ? row.limit : {};
    const inputs = isRecord(row.modalities) ? row.modalities.input : undefined;
    const go = isRecord(row.go) ? row.go : {};
    models.set(row.id, {
      id: row.id,
      name: typeof row.name === 'string' && row.name.trim() ? row.name : row.id,
      protocol,
      path: pathUnder(root, api.base_url, protocol),
      ...reasoningControls(reasoning, override),
      ...(whole(limit.context) ? { context: limit.context } : {}),
      ...(whole(limit.input) ? { input: limit.input } : {}),
      ...(whole(limit.output) ? { output: limit.output } : {}),
      ...(Array.isArray(inputs)
        ? { image: inputs.some((kind) => /^image(?:\/|$)/.test(String(kind))) }
        : {}),
      ...(isEffortLevel(start) ? { startEffort: start } : {}),
      ...(go.training === true ? { training: true } : {}),
      ...(go.limited_regions === true ? { limited: true } : {}),
      ...(row.status === 'beta' ? { beta: true } : {}),
      ...(free ? { free } : {}),
    });
  }
  const all = [...models.values()];
  return {
    models: [
      ...all.filter((model) => !model.training),
      ...all.filter((model) => model.training),
    ],
    reserved,
  };
}
export const OPENCODE_TRAINS = 'trains on what it is sent';
/** What a person should know of a model before choosing it. */
export function openCodeNote(model: OpenCodeModel): string {
  return [
    model.training ? OPENCODE_TRAINS : '',
    model.limited ? 'not in every region' : '',
    model.beta ? 'beta' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** A refusal of the service in words of its own; `status` is its HTTP status. */
export class OpenCodeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'OpenCodeError';
  }
}
/** An id that the service's list does not have. The message is for a conversation, where `/models` shows the list. */
export class NotListedError extends OpenCodeError {
  constructor(
    readonly refusal: string,
    private readonly offered: string,
  ) {
    super(`${refusal} · /models lists ${offered}`);
    this.name = 'NotListedError';
  }
  /** The same for a run that takes no commands. */
  get outside(): string {
    return `${this.refusal} · circle --list-models lists ${this.offered}`;
  }
}
/**
 * What a refusal of the service tells the person, one sentence for each that has a way out of its
 * own; undefined for anything else, which keeps its own message. `records` are the refusal's bodies.
 */
export function openCodeFailure(
  records: readonly Record<string, unknown>[],
  status: number | undefined,
  root: string,
  model?: string,
): string | undefined {
  const kinds = records.flatMap(({ type }) =>
    typeof type === 'string' && type !== 'error' ? [type] : [],
  );
  if (![401, 402, 403].includes(status ?? 0)) return undefined;
  // The innermost record has the service's own words; the outer one an SDK's, with the status before them.
  const said = records
    .map((row) => (typeof row.message === 'string' ? row.message.trim() : ''))
    .filter(Boolean)
    .at(-1)
    ?.replace(/^\d{3}\s+/, '')
    .slice(0, 400);
  // An empty balance is a 402, and a 401 of another kind is not about the key: the service says what is
  const aboutKey = !said || !kinds.length || kinds.some((k) => /auth/i.test(k));
  if (status === 402)
    return said
      ? `OpenCode refused this: ${said}`
      : `OpenCode wants a balance for this: see ${KEY_PAGE}.`;
  if (status === 401)
    return aboutKey
      ? `OpenCode did not accept this key: make one at ${KEY_PAGE}, under API keys.`
      : `OpenCode refused this: ${said}`;
  if (kinds.includes('EntitlementError')) {
    if (isOpenCodePlan(root))
      return said && !/\bsubscri/i.test(said)
        ? `OpenCode Go does not take this key: ${said} · subscribe at ${KEY_PAGE}, or connect with OpenCode pay as you go.`
        : `This key has no OpenCode Go plan: subscribe at ${KEY_PAGE}, or connect with OpenCode pay as you go.`;
    if (!said)
      return `OpenCode does not let this key use the service: see ${KEY_PAGE}.`;
  }
  return `OpenCode does not let this key use ${model ?? 'the service'}${said ? `: ${said}` : '.'}`;
}
/** Every record in a refusal's body, as the SDK's errors are read. */
function recordsOf(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body)) return [];
  return [body, ...(isRecord(body.error) ? [body.error] : [])];
}
async function ask(
  root: string,
  path: string,
  key: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  key = key.trim();
  if (!key) throw new OpenCodeError('missing API key');
  // One that was copied in its shortened form, or with a sign that is not to be seen, cannot be sent
  if (!/^[\x21-\x7e]+$/.test(key))
    throw new OpenCodeError(
      `This key has a character that no key has: copy it whole from ${KEY_PAGE}, under API keys.`,
    );
  const timeout = AbortSignal.timeout(TIMEOUT);
  let response: Response;
  let text: string;
  try {
    response = await fetch(rootOf(root) + path, {
      headers: { Authorization: `Bearer ${key}`, 'User-Agent': USER_AGENT },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      // The key is for this address alone
      redirect: 'error',
    });
    text = await response.text();
  } catch (error) {
    signal?.throwIfAborted();
    // Said of the wait, not of the network: the address was reached
    if (timeout.aborted)
      throw new OpenCodeError(
        `OpenCode did not answer within ${TIMEOUT / 1000} seconds.`,
      );
    throw isNetworkFailure(error)
      ? networkError(error, root)
      : new OpenCodeError('OpenCode could not be asked.');
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

const KINDS: readonly PlanLimitKind[] = ['rolling', 'weekly', 'monthly'];
/** The limits of an answer of `/v1/usage`; undefined where it has none. */
export function parseOpenCodeUsage(raw: unknown): PlanLimit[] | undefined {
  const usage = isRecord(raw) && isRecord(raw.usage) ? raw.usage : raw;
  if (!isRecord(usage)) return undefined;
  const limits = KINDS.flatMap((kind): PlanLimit[] => {
    const row = usage[kind];
    if (!isRecord(row)) return [];
    const percent = Number(row.percent);
    if (row.percent === null || !Number.isFinite(percent)) return [];
    const status = typeof row.status === 'string' ? row.status : '';
    const at =
      typeof row.resetsAt === 'string' ? Date.parse(row.resetsAt) : NaN;
    return [
      {
        kind,
        status,
        percent,
        ...(Number.isFinite(at)
          ? { resetsAt: new Date(at).toISOString() }
          : {}),
        reached:
          percent >= 100 ||
          /\b(?:limited|exceeded|reached|exhausted)\b/i.test(status),
      },
    ];
  });
  return limits.length ? limits : undefined;
}
/**
 * The limits of the key's plan and how much of each is used. Undefined where the connection has
 * none: pay as you go. Asked for a person who wants to see it, and when a request is refused.
 */
export async function readOpenCodeUsage(
  root: string,
  key: string,
  signal?: AbortSignal,
): Promise<PlanLimit[] | undefined> {
  const { status, body } = await ask(root, '/v1/usage', key, signal);
  if (status === 200) return parseOpenCodeUsage(body);
  if (status === 404 || (status === 403 && !isOpenCodePlan(root)))
    return undefined;
  throw new OpenCodeError(
    openCodeFailure(recordsOf(body), status, root) ??
      `OpenCode did not say what is used (http ${status}).`,
    status,
  );
}
/** Whether a key may use the root, asked before anything is saved and without a model call. */
export async function checkOpenCodeKey(
  root: string,
  key: string,
  signal?: AbortSignal,
): Promise<PlanLimit[] | undefined> {
  const limits = await readOpenCodeUsage(root, key, signal);
  if (!limits && isOpenCodePlan(root))
    throw new OpenCodeError(
      'OpenCode did not say what this key may use. Check the address, or try again later.',
    );
  return limits;
}

export const LIMIT_NAMES: Record<PlanLimitKind, string> = {
  rolling: '5-hour',
  weekly: 'weekly',
  monthly: 'monthly',
};
/** A time as the person's clock has it, to the minute. */
export function localMinute(at: string | number | Date): string {
  const time = new Date(at);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())} ${two(time.getHours())}:${two(time.getMinutes())}`;
}
/** A limit that stands in the way: what a person is told, and when it resets, in milliseconds. */
export interface ReachedLimit {
  said: string;
  resetsAt?: number;
}
/** Which limit stands in the way: the last of them to reset, where there are several. */
export function reachedLimit(
  limits: readonly PlanLimit[] | undefined,
  root: string,
  now = Date.now(),
): ReachedLimit | undefined {
  const last = limits
    ?.filter(
      ({ reached, resetsAt }) =>
        reached && !(resetsAt && Date.parse(resetsAt) <= now),
    )
    .toSorted((a, b) => (b.resetsAt ?? '').localeCompare(a.resetsAt ?? ''))[0];
  if (!last) return undefined;
  const { resetsAt } = last;
  return {
    said:
      `Usage limit reached · the ${LIMIT_NAMES[last.kind]} limit of your ${openCodeName(root)} plan` +
      (resetsAt ? ` · resets ${localMinute(resetsAt)}` : ''),
    ...(resetsAt ? { resetsAt: Date.parse(resetsAt) } : {}),
  };
}

function validModel(value: unknown): value is OpenCodeModel {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    Object.values(APIS).includes(value.protocol as OpenCodeApi) &&
    typeof value.path === 'string' &&
    value.path.startsWith('/') &&
    validControls(value)
  );
}
const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];

/** The lists kept in the data folder, one for each root. */
export class OpenCodeLists {
  private kept?: { stamp: string; lists: Record<string, OpenCodeList> };
  /** Ends the reads under way: nobody wants their answer after a logout or once Circle closes. */
  private stopping = new AbortController();
  private readonly reading = new Map<string, Promise<OpenCodeList>>();
  private readonly asked = new Map<
    string,
    { at: number; limits: Promise<PlanLimit[] | undefined> }
  >();
  constructor(readonly home: string) {}
  private get path(): string {
    return join(this.home, 'cache', 'opencode-models.json');
  }
  private load(): Record<string, OpenCodeList> {
    let stamp: string;
    try {
      const { mtimeMs, size, ino } = statSync(this.path);
      stamp = `${mtimeMs}:${size}:${ino}`;
    } catch {
      this.kept = undefined;
      return {};
    }
    if (this.kept?.stamp === stamp) return this.kept.lists;
    const lists: Record<string, OpenCodeList> = Object.create(null);
    try {
      const raw: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      if (isRecord(raw) && raw.schema === SCHEMA && isRecord(raw.lists))
        for (const [root, list] of Object.entries(raw.lists))
          if (isRecord(list) && Array.isArray(list.models))
            lists[root] = {
              readAt: String(list.readAt ?? ''),
              models: list.models.filter(validModel),
              reserved: strings(list.reserved),
              gone: strings(list.gone),
            };
    } catch {
      /* A file that cannot be read is as good as none: the service is asked again. */
    }
    this.kept = { stamp, lists };
    return lists;
  }
  private change(edit: (lists: Record<string, OpenCodeList>) => void): void {
    mkdirSync(join(this.home, 'cache'), { recursive: true });
    withPrivateJsonLock(this.path, () => {
      this.kept = undefined;
      const lists = { ...this.load() };
      edit(lists);
      writePrivateJson(this.path, { schema: SCHEMA, lists });
      this.kept = undefined;
    });
  }
  list(root: string): OpenCodeList | undefined {
    return this.load()[rootOf(root)];
  }
  model(root: string, id: string): OpenCodeModel | undefined {
    return this.list(root)?.models.find((model) => model.id === id);
  }
  /** Ask the service and keep what it answers. Those who ask together with one key share a read. */
  read(root: string, key: string): Promise<OpenCodeList> {
    const at = rootOf(root);
    const connection = connectionOf(at, key);
    const running = this.reading.get(connection);
    if (running) return running;
    const { signal } = this.stopping;
    const reading = (async () => {
      const { status, body } = await ask(at, '/v1/models', key, signal);
      if (status !== 200)
        throw new OpenCodeError(
          openCodeFailure(recordsOf(body), status, at) ??
            `OpenCode did not list its models (http ${status}).`,
          status,
        );
      const found = parseOpenCodeModels(body, at);
      if (!found.models.length)
        throw new OpenCodeError('OpenCode listed no model to talk to.');
      signal.throwIfAborted();
      let list: OpenCodeList | undefined;
      this.change((lists) => {
        const before = lists[at];
        const ids = new Set(found.models.map(({ id }) => id));
        list = lists[at] = {
          readAt: new Date().toISOString(),
          reserved: found.reserved,
          models: found.models,
          gone: [
            ...new Set([
              ...(before?.gone ?? []),
              ...(before?.models.map(({ id }) => id) ?? []),
            ]),
          ].filter((id) => !ids.has(id)),
        };
      });
      return list!;
    })().finally(() => {
      if (this.reading.get(connection) === reading)
        this.reading.delete(connection);
    });
    this.reading.set(connection, reading);
    return reading;
  }
  /** Ask again when the kept list is a day old. Its conversations go on as they are. */
  refreshIfStale(root: string, key: string, maxAge = DAY): void {
    const at = Date.parse(this.list(root)?.readAt ?? '');
    if (within(at, maxAge, Date.now())) return;
    void this.read(root, key).catch(() => {});
  }
  /**
   * The model an id names: from the kept list, else from the service's list of this moment. An id
   * in neither is refused, for nothing says through which API it is asked.
   */
  async find(root: string, id: string, key: string): Promise<OpenCodeModel> {
    const known = this.model(root, id);
    if (known) return known;
    await this.read(root, key);
    const found = this.model(root, id);
    if (found) return found;
    throw this.notListed(root, id);
  }
  notListed(root: string, id: string): NotListedError {
    const list = this.list(root);
    const whose = `${openCodeName(root)}'s model list`;
    if (list?.reserved.includes(id))
      return new NotListedError(
        `Only OpenCode's own client may use ${id}`,
        'the others',
      );
    return new NotListedError(
      list?.gone.includes(id)
        ? `${id} is no longer in ${whose}`
        : `${id} is not in ${whose}`,
      'what it offers',
    );
  }
  /**
   * Which limit a refused request met, by the service's own account of the plan; undefined when none
   * is reached, and the refusal is a short one. Seventy agents refused together ask once.
   */
  async limitInTheWay(
    root: string,
    key: string,
  ): Promise<ReachedLimit | undefined> {
    const at = rootOf(root);
    const connection = connectionOf(at, key);
    const recent = this.asked.get(connection);
    const limits =
      recent && within(recent.at, 10_000, Date.now())
        ? recent.limits
        : readOpenCodeUsage(at, key, this.stopping.signal);
    if (limits !== recent?.limits)
      this.asked.set(connection, { at: Date.now(), limits });
    return reachedLimit(await limits.catch(() => undefined), at);
  }
  /** End the reads under way; later ones are answered as before. */
  stop(): void {
    this.stopping.abort();
    this.stopping = new AbortController();
    this.reading.clear();
  }
  /** Signing out takes the lists too: they are what an account was offered. */
  forget(): void {
    this.stop();
    this.kept = undefined;
    this.asked.clear();
    rmSync(this.path, { force: true });
  }
}
