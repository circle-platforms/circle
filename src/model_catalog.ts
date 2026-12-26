import { readFileSync, statSync, mkdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { isRecord, writePrivateJson, type CircleSettings } from './settings.js';
import {
  apiFamily,
  isProtocol,
  OPENCODE_PROTOCOL,
  pricedPerCall,
} from './protocols.js';
import { EFFORT_LEVELS } from './effort.js';
import {
  exactEndpointPreset,
  isModelStudio,
  type ProviderPreset,
} from './providers.js';
import { OpenCodeLists, type OpenCodeModel } from './opencode.js';
import {
  switchWithoutLevels,
  ROUTES_URL,
  slimRoutes,
  validControls,
  validRoutes,
  type CatalogRoutes,
  type ReasoningControls,
} from './catalog_routes.js';
export const CATALOG_SCHEMA = 'circle.models-dev/v2';
export const FALLBACK_WINDOW = 128_000;
export const CATALOG_URL = 'https://models.dev/api.json';
export interface Rates {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  context_over_200k?: Rates;
}
export interface CatalogEntry extends ReasoningControls {
  context?: number;
  input?: number;
  output?: number;
  cost?: Rates;
  /** models.dev lists image among the model's inputs; absent when it lists no inputs. */
  image?: boolean;
  chat?: boolean;
}
export interface CatalogData {
  schema: typeof CATALOG_SCHEMA;
  routes?: CatalogRoutes;
  providers: Record<
    string,
    {
      api: string;
      protocol?: 'openai' | 'anthropic';
      models: Record<string, CatalogEntry>;
    }
  >;
}
export interface ModelFacts extends ReasoningControls {
  model: string;
  contextWindow: number;
  windowKnown: boolean;
  windowSource: 'settings' | 'models.dev' | 'profile' | 'fallback' | 'provider';
  outputLimit?: number;
  inputLimit?: number;
  rates?: Rates;
  provider: string;
  priceProvider: string;
  connectionProvider?: string;
  /** Whether models.dev says the model reads images. */
  imageInput?: boolean;
  /** The model is asked to reason with `thinking: {type: "adaptive"}`, and there is no depth to choose. */
  thinkingSwitch?: boolean;
}
/** A Claude model says itself how it reasons (model_profiles.ts). */
export function isClaude(model: string): boolean {
  return Boolean(model.toLowerCase().split('/').at(-1)?.startsWith('claude'));
}
const SDK_HOSTS: Record<string, string> = {
  'api.anthropic.com': 'anthropic',
  'api.openai.com': 'openai',
  'generativelanguage.googleapis.com': 'google',
  'api.x.ai': 'xai',
  'api.mistral.ai': 'mistral',
  'api.groq.com': 'groq',
  'api.together.xyz': 'togetherai',
  'api.deepinfra.com': 'deepinfra',
  'api.cerebras.ai': 'cerebras',
  'api.perplexity.ai': 'perplexity',
};
const PLAN = /-(?:coding|code|token|step)-plan/;
const TWINS: Record<string, [string, string]> = {
  'kimi-code-plan-cn': ['moonshotai-cn', 'kimi-'],
  'kimi-code-plan-global': ['moonshotai', 'kimi-'],
};
const PRICE_KEYS = ['input', 'output', 'cache_read', 'cache_write'] as const;
const whole = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const price = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
function rates(raw: unknown): Rates | undefined {
  if (!isRecord(raw)) return undefined;
  const result: Rates = {};
  for (const key of PRICE_KEYS) if (price(raw[key])) result[key] = raw[key];
  const rawTier = isRecord(raw.context_over_200k) ? raw.context_over_200k : {};
  const tier = isRecord(raw.context_over_200k)
    ? Object.fromEntries(
        PRICE_KEYS.filter((key) => price(rawTier[key])).map((key) => [
          key,
          rawTier[key],
        ]),
      )
    : {};
  if (Object.keys(tier).length) result.context_over_200k = tier;
  return Object.keys(result).length ? result : undefined;
}
export function slimCatalog(raw: unknown): CatalogData {
  const providers: CatalogData['providers'] = Object.create(null);
  for (const [id, provider] of Object.entries(isRecord(raw) ? raw : {})) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    const models: Record<string, CatalogEntry> = Object.create(null);
    for (const [name, model] of Object.entries(provider.models)) {
      if (!isRecord(model)) continue;
      const limit = isRecord(model.limit) ? model.limit : {};
      const entry: CatalogEntry = {};
      if (whole(limit.context)) entry.context = limit.context;
      if (whole(limit.input)) entry.input = limit.input;
      if (whole(limit.output)) entry.output = limit.output;
      const cost = rates(model.cost);
      if (cost) entry.cost = cost;
      const inputs = isRecord(model.modalities)
        ? model.modalities.input
        : undefined;
      if (Array.isArray(inputs)) entry.image = inputs.includes('image');
      const outputs = isRecord(model.modalities)
        ? model.modalities.output
        : undefined;
      if (Array.isArray(inputs) && Array.isArray(outputs))
        entry.chat =
          (!model.type || model.type === 'chat') &&
          inputs.includes('text') &&
          outputs.includes('text');
      if (model.reasoning === false) {
        entry.effortLevels = [];
        entry.canDisableThinking = false;
      } else if (
        model.reasoning === true &&
        Array.isArray(model.reasoning_options)
      ) {
        const options = model.reasoning_options.filter(isRecord);
        const effort = options.find((option) => option.type === 'effort');
        if (Array.isArray(effort?.values)) {
          const values: unknown[] = effort.values;
          entry.effortLevels = EFFORT_LEVELS.filter((level) =>
            values.includes(level),
          );
          if (values.includes('none')) entry.offEffort = 'none';
          entry.canDisableThinking =
            values.includes('none') ||
            options.some((option) => option.type === 'toggle');
        } else if (
          model.reasoning_options.length === 0 ||
          options.some((option) => option.type === 'toggle')
        ) {
          entry.canDisableThinking = options.some(
            (option) => option.type === 'toggle',
          );
          if (!options.some((option) => option.type === 'budget_tokens'))
            entry.effortLevels = [];
        }
      }
      if (Object.keys(entry).length) models[name] = entry;
    }
    if (Object.keys(models).length)
      providers[id] = {
        api: typeof provider.api === 'string' ? provider.api : '',
        ...(provider.npm === '@ai-sdk/anthropic'
          ? { protocol: 'anthropic' as const }
          : provider.npm === '@ai-sdk/openai-compatible' ||
              provider.npm === '@ai-sdk/openai'
            ? { protocol: 'openai' as const }
            : {}),
        models,
      };
  }
  return { schema: CATALOG_SCHEMA, providers };
}
export function validCatalog(raw: unknown): raw is CatalogData {
  if (
    !isRecord(raw) ||
    raw.schema !== CATALOG_SCHEMA ||
    !isRecord(raw.providers) ||
    (raw.routes !== undefined && !validRoutes(raw.routes)) ||
    !Object.keys(raw.providers).length
  )
    return false;
  for (const provider of Object.values(raw.providers)) {
    if (
      !isRecord(provider) ||
      typeof provider.api !== 'string' ||
      !isRecord(provider.models) ||
      (provider.protocol !== undefined &&
        provider.protocol !== 'openai' &&
        provider.protocol !== 'anthropic')
    )
      return false;
    for (const model of Object.values(provider.models)) {
      if (
        !isRecord(model) ||
        ['context', 'input', 'output'].some(
          (key) => key in model && !whole(model[key]),
        ) ||
        ('image' in model && typeof model.image !== 'boolean') ||
        ('chat' in model && typeof model.chat !== 'boolean') ||
        !validControls(model)
      )
        return false;
      if ('cost' in model) {
        const cost = model.cost;
        if (
          !isRecord(cost) ||
          PRICE_KEYS.some((key) => key in cost && !price(cost[key]))
        )
          return false;
        const tier = cost.context_over_200k;
        if (
          tier !== undefined &&
          (!isRecord(tier) ||
            PRICE_KEYS.some((key) => key in tier && !price(tier[key])))
        )
          return false;
      }
    }
  }
  return true;
}
export function endpointHost(url: string, protocol = ''): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return !isProtocol(protocol)
      ? ''
      : apiFamily(protocol) === 'anthropic'
        ? 'api.anthropic.com'
        : 'api.openai.com';
  }
}
export function windowOverrides(raw: unknown): Record<string, number> {
  return Object.fromEntries(
    Object.entries(isRecord(raw) ? raw : {}).flatMap(([name, entry]) =>
      isRecord(entry) && whole(entry.context_window)
        ? [[name, entry.context_window]]
        : [],
    ),
  );
}
/**
 * On Messages, a model that lists a switch and no levels is asked to reason, and for how long is
 * left to it: a number of tokens would be a limit, under which such a model answers worse.
 */
function withThinkingSwitch(facts: ModelFacts, protocol?: string): ModelFacts {
  return protocol === 'anthropic' &&
    !isClaude(facts.model) &&
    switchWithoutLevels(facts)
    ? { ...facts, effortLevels: [], thinkingSwitch: true }
    : facts;
}
function find(
  models: Record<string, CatalogEntry>,
  name: string,
): CatalogEntry | undefined {
  if (Object.hasOwn(models, name)) return models[name];
  const low = name.toLowerCase(),
    tail = low.split('/').at(-1);
  return Object.entries(models).find(
    ([id]) =>
      id.toLowerCase() === low || id.toLowerCase().split('/').at(-1) === tail,
  )?.[1];
}
type Found = [string, CatalogEntry];
const priced = (entry: CatalogEntry): boolean =>
  Boolean((entry.cost?.input ?? 0) > 0 || (entry.cost?.output ?? 0) > 0);
function ordered(items: Found[], vendorFirst = false): Found[] {
  const vendors = new Set(Object.values(SDK_HOSTS));
  return [...items].sort(
    (a, b) =>
      (vendorFirst
        ? Number(!vendors.has(a[0])) - Number(!vendors.has(b[0]))
        : 0) ||
      Number(PLAN.test(a[0])) - Number(PLAN.test(b[0])) ||
      a[0].localeCompare(b[0], 'en'),
  );
}
export interface CatalogOptions {
  data?: CatalogData;
  snapshotPath?: string;
  request?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}
async function fetchCatalog(
  url: string,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await request(url, {
    signal,
    headers: { Accept: 'application/json', 'User-Agent': 'circle' },
  });
  if (!response.ok) throw Error('catalog unavailable');
  // Stream a bounded body; corrupt or changed remote data never replaces a valid copy.
  const reader = response.body?.getReader();
  if (!reader) throw Error('empty catalog response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = (): void => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 32_000_000) throw new Error('catalog too large');
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}
export class ModelCatalog {
  private data: CatalogData;
  source: 'cache' | 'snapshot' | 'injected' | 'none' = 'none';
  readonly cachePath: string;
  private refreshing?: Promise<boolean>;
  private controller?: AbortController;
  private closed = false;
  private factsCache = new Map<string, ModelFacts>();
  /** Models whose endpoint itself refused pictures, that no catalog lists. */
  private imageRejectors = new Set<string>();
  /** The model lists of OpenCode connections, kept in the data folder. */
  readonly openCode: OpenCodeLists;
  constructor(
    readonly home: string,
    readonly options: CatalogOptions = {},
  ) {
    this.cachePath = join(home, 'cache', 'models-dev.json');
    this.openCode = new OpenCodeLists(home);
    let data: unknown = options.data;
    if (data) this.source = 'injected';
    else {
      try {
        data = JSON.parse(readFileSync(this.cachePath, 'utf8'));
        if (validCatalog(data)) this.source = 'cache';
      } catch {
        /* Fall back to the packaged snapshot. */
      }
      if (!validCatalog(data)) {
        try {
          data = JSON.parse(
            gunzipSync(
              readFileSync(
                options.snapshotPath ??
                  join(import.meta.dirname, 'data', 'models_dev.json.gz'),
              ),
            ).toString('utf8'),
          );
          this.source = 'snapshot';
        } catch {
          data = undefined;
        }
      }
    }
    this.data = validCatalog(data)
      ? structuredClone(data)
      : { schema: CATALOG_SCHEMA, providers: {} };
    if (!validCatalog(data)) this.source = 'none';
  }
  /** The catalog's providers at this very address. A plan and its vendor can share one. */
  private routeProviders(baseUrl: string, protocol: string): string[] {
    const base = baseUrl.replace(/\/+$/, '');
    if (!base) return [];
    const matches = Object.entries(this.data.providers).filter(
      ([, provider]) => {
        const api = provider.api.replace(/\/+$/, '');
        return (
          provider.protocol === protocol &&
          (protocol === 'anthropic'
            ? api.replace(/\/v1$/, '') === base.replace(/\/v1$/, '')
            : api === base)
        );
      },
    );
    return matches.map(([id]) => id);
  }
  /** Wire controls belong to the exact endpoint and protocol. Price fallback is independent. */
  private routeProvider(baseUrl: string, protocol: string): string | undefined {
    const matches = this.routeProviders(baseUrl, protocol);
    return matches.length === 1 ? matches[0] : undefined;
  }
  presetModels(preset: ProviderPreset): string[] {
    const route = this.data.routes?.[preset.id];
    if (route) return Object.keys(route.models);
    const provider = preset.catalogId && this.data.providers[preset.catalogId];
    if (!provider || provider.protocol !== preset.protocol)
      return [...preset.models];
    return Object.entries(provider.models)
      .filter(([, model]) => model.chat === true)
      .map(([name]) => name);
  }
  /** What OpenCode's list says of a model: `listed`, or the kept list's entry of now. */
  private openCodeFacts(
    model: string,
    settings: Pick<CircleSettings, 'auth' | 'models'>,
    profileWindow: number | undefined,
    listed: OpenCodeModel | undefined,
  ): ModelFacts {
    const own = settings.models[model] ?? {};
    const window = this.windowOverride(model, settings);
    const contextWindow =
      window ??
      listed?.context ??
      (whole(profileWindow) ? profileWindow : FALLBACK_WINDOW);
    const windowSource: ModelFacts['windowSource'] =
      window !== undefined
        ? 'settings'
        : listed?.context
          ? 'provider'
          : whole(profileWindow)
            ? 'profile'
            : 'fallback';
    const image =
      typeof own.images === 'boolean'
        ? own.images
        : (listed?.image ??
          (this.imageRejectors.has(model) ? false : undefined));
    return withThinkingSwitch(
      {
        model,
        contextWindow,
        windowKnown: windowSource !== 'fallback',
        windowSource,
        outputLimit: whole(own.output_limit)
          ? own.output_limit
          : listed?.output,
        inputLimit: whole(own.input_limit) ? own.input_limit : listed?.input,
        provider: OPENCODE_PROTOCOL,
        priceProvider: '',
        connectionProvider: OPENCODE_PROTOCOL,
        effortLevels: listed?.effortLevels,
        canDisableThinking: listed?.canDisableThinking,
        offEffort: listed?.offEffort,
        ...(image === undefined ? {} : { imageInput: image }),
      },
      listed?.protocol,
    );
  }
  private windowOverride(
    model: string,
    settings: Pick<CircleSettings, 'models'>,
  ): number | undefined {
    const rawEnv = (
      this.options.env ?? process.env
    ).CIRCLE_MODEL_CTX?.trim().replaceAll('_', '');
    const every = rawEnv && /^\d+$/.test(rawEnv) ? Number(rawEnv) : undefined;
    return (
      windowOverrides(settings.models)[model] ??
      (whole(every) ? every : undefined)
    );
  }
  /** `listed`: the entry of OpenCode's list that a conversation began with. */
  facts(
    model: string,
    settings: Pick<CircleSettings, 'auth' | 'models'>,
    profileWindow?: number,
    listed?: OpenCodeModel,
  ): ModelFacts {
    model = model.trim();
    if (settings.auth.protocol === OPENCODE_PROTOCOL)
      return this.openCodeFacts(
        model,
        settings,
        profileWindow,
        listed ?? this.openCode.model(settings.auth.base_url, model),
      );
    const key = JSON.stringify([
      model,
      settings.auth.base_url,
      settings.auth.protocol,
      settings.models,
      profileWindow,
      (this.options.env ?? process.env).CIRCLE_MODEL_CTX,
    ]);
    const cached = this.factsCache.get(key);
    if (cached) return structuredClone(cached);
    const providers = this.data.providers,
      host = endpointHost(settings.auth.base_url, settings.auth.protocol);
    const ids = Object.keys(providers)
      .filter((id) => endpointHost(providers[id]!.api) === host)
      .sort();
    const sdk = SDK_HOSTS[host];
    if (sdk && providers[sdk] && !ids.includes(sdk)) ids.push(sdk);
    const found: Found[] = ids.flatMap((id) => {
      const entry = find(providers[id]!.models, model);
      return entry ? [[id, entry] as Found] : [];
    });
    const paid = ordered(found.filter((item) => priced(item[1])));
    let windowItem = paid[0] ?? ordered(found)[0],
      priceItem = paid[0];
    if (!priceItem && windowItem) {
      for (const [id] of found)
        if (PLAN.test(id)) {
          const [twin, prefix] = TWINS[id] ?? [id.replace(PLAN, ''), ''];
          const models = providers[twin]?.models ?? {};
          const entry =
            find(models, model) ??
            (prefix ? find(models, prefix + model) : undefined);
          if (entry && priced(entry)) {
            priceItem = [twin, entry];
            break;
          }
        }
      if (!priceItem && !PLAN.test(windowItem[0]) && windowItem[1].cost)
        priceItem = windowItem;
    }
    if (!windowItem || !priceItem) {
      const named: Found[] = Object.entries(providers).flatMap(
        ([id, provider]) => {
          const entry = find(provider.models, model);
          return entry ? [[id, entry] as Found] : [];
        },
      );
      const namedWindow = ordered(
        named.filter((item) => whole(item[1].context)),
        true,
      )[0];
      const namedPrice = ordered(
        named.filter((item) => priced(item[1])),
        true,
      )[0];
      if (!windowItem) windowItem = namedWindow;
      if (
        !priceItem &&
        namedPrice &&
        (!windowItem || PLAN.test(windowItem[0]) || windowItem === namedWindow)
      )
        priceItem = namedPrice;
    }
    const override = this.windowOverride(model, settings);
    const contextWindow =
      override ??
      windowItem?.[1].context ??
      (whole(profileWindow) ? profileWindow : FALLBACK_WINDOW);
    const windowSource: ModelFacts['windowSource'] =
      override !== undefined
        ? 'settings'
        : windowItem?.[1].context
          ? 'models.dev'
          : whole(profileWindow)
            ? 'profile'
            : 'fallback';
    const result: ModelFacts = {
      model,
      contextWindow,
      windowKnown: windowSource !== 'fallback',
      windowSource,
      outputLimit: whole(settings.models[model]?.output_limit)
        ? (settings.models[model]!.output_limit as number)
        : windowItem?.[1].output,
      inputLimit: whole(settings.models[model]?.input_limit)
        ? (settings.models[model]!.input_limit as number)
        : windowItem?.[1].input,
      // A ChatGPT plan is not billed per token: its calls have no price.
      rates:
        priceItem?.[1].cost && pricedPerCall(settings.auth.protocol)
          ? structuredClone(priceItem[1].cost)
          : undefined,
      provider: windowItem?.[0] ?? '',
      priceProvider: pricedPerCall(settings.auth.protocol)
        ? (priceItem?.[0] ?? '')
        : '',
    };
    const preset = exactEndpointPreset(
      settings.auth.base_url,
      settings.auth.protocol,
    );
    const published = preset && this.data.routes?.[preset.id];
    const route =
      published?.provider ??
      this.routeProvider(settings.auth.base_url, settings.auth.protocol);
    if (route) {
      result.connectionProvider = route;
      const models = published?.models ?? providers[route]?.models;
      const entry =
        models && Object.hasOwn(models, model) ? models[model] : undefined;
      result.effortLevels = entry?.effortLevels;
      result.canDisableThinking = entry?.canDisableThinking;
      result.offEffort = entry?.offEffort;
    } else if (settings.auth.protocol === 'anthropic') {
      // Several providers at one address, as for MiniMax: what they all say of a model holds
      const entries = this.routeProviders(
        settings.auth.base_url,
        settings.auth.protocol,
      ).flatMap((id) => {
        const { models } = providers[id]!;
        return Object.hasOwn(models, model) ? [models[model]!] : [];
      });
      if (entries.length && entries.every(switchWithoutLevels))
        result.canDisableThinking = true;
    }
    // Whether it reads images: `"models": {"name": {"images": true}}` in the settings where
    // models.dev is wrong; else what this endpoint's own entries say; else yes when any
    // provider says so, since a reseller that lists only text must not hide a vendor's
    // vision model behind a gateway models.dev does not know
    const said = settings.models[model]?.images;
    const known = (entries: CatalogEntry[]): boolean[] =>
      entries.flatMap((entry) =>
        entry.image === undefined ? [] : [entry.image],
      );
    let reads = known(found.map(([, entry]) => entry));
    if (!reads.length)
      reads = known(
        Object.values(providers).flatMap((provider) => {
          const entry = find(provider.models, model);
          return entry ? [entry] : [];
        }),
      );
    if (typeof said === 'boolean') result.imageInput = said;
    else if (reads.length) result.imageInput = reads.includes(true);
    // The endpoint itself refused pictures for a model no catalog lists
    if (result.imageInput === undefined && this.imageRejectors.has(model))
      result.imageInput = false;
    // Model Studio's Messages takes `enabled` and `disabled`, not `adaptive`
    const facts = isModelStudio(settings.auth.base_url)
      ? result
      : withThinkingSwitch(result, settings.auth.protocol);
    this.factsCache.set(key, facts);
    return structuredClone(facts);
  }
  /** Remember that the endpoint refused pictures for a model no catalog lists. */
  reportUnknownImage(model: string): void {
    this.imageRejectors.add(model);
    this.factsCache.clear();
  }
  refresh(onRefreshed?: () => void): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.refreshing) return this.refreshing;
    this.controller = new AbortController();
    const signal = AbortSignal.any([
      this.controller.signal,
      AbortSignal.timeout(20_000),
    ]);
    this.refreshing = (async () => {
      try {
        const request = this.options.request ?? fetch;
        const [raw, protocols] = await Promise.all([
          fetchCatalog(CATALOG_URL, request, signal).catch(() => undefined),
          fetchCatalog(ROUTES_URL, request, signal).catch(() => undefined),
        ]);
        const data = slimCatalog(raw);
        const routes = slimRoutes(protocols);
        data.routes = Object.keys(routes).length ? routes : this.data.routes;
        if (!validCatalog(data) || signal.aborted || this.closed) return false;
        mkdirSync(join(this.home, 'cache'), { recursive: true });
        writePrivateJson(this.cachePath, data);
        this.data = data;
        this.factsCache.clear();
        this.source = 'cache';
        try {
          onRefreshed?.();
        } catch {
          /* A display failure does not invalidate the data. */
        }
        return true;
      } catch {
        return false;
      }
    })().finally(() => {
      this.refreshing = undefined;
      this.controller = undefined;
    });
    return this.refreshing;
  }
  refreshIfStale(
    onRefreshed?: () => void,
    maxAge = 86_400_000,
  ): Promise<boolean> | undefined {
    if ((this.options.env ?? process.env).CIRCLE_NO_MODELS_REFRESH)
      return undefined;
    try {
      if (
        this.source === 'cache' &&
        Date.now() - statSync(this.cachePath).mtimeMs < maxAge
      )
        return undefined;
    } catch {
      /* No cache yet. */
    }
    return this.refresh(onRefreshed);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.controller?.abort();
    this.openCode.stop();
    await this.refreshing;
  }
}
