import { ModelCatalog } from './model_catalog.js';
import { circleHome } from './paths.js';
import { desktopText } from './locale.js';
import {
  normalizeBaseUrl,
  probeSummary,
  resolveEndpoint,
  type ProbeResult,
} from './probe.js';
import {
  inferredPresetProvider,
  exactEndpointPreset,
  PROVIDER_PRESETS,
  providerPreset,
} from './providers.js';
import type { ModelAuth } from './settings.js';
import { OPENCODE_PROTOCOL } from './protocols.js';
import {
  checkOpenCodeKey,
  localMinute,
  OPENCODE_TRAINS,
  openCodeName,
  openCodeNote,
  type OpenCodeList,
} from './opencode.js';
import { planUsageLine } from './plan_usage.js';
export type ConnectionModels = Omit<ProbeResult, 'status'> & {
  status: ProbeResult['status'] | 'preset';
  /** What the service calls a model, and what to know of it before choosing it. */
  named?: Record<string, { name: string; note: string }>;
  /** The service did not answer: this is the list kept from before. */
  kept?: string;
  /** How much of the plan is used, in one line, as the check of the key read it. */
  usage?: string;
};
/** A model as a row shows it: the service's name for it, and beside that its id and what to know of it. */
export function modelRow(
  id: string,
  named?: ConnectionModels['named'],
): { label: string; about: string } {
  const known = named?.[id];
  if (!known) return { label: id, about: '' };
  const beside = known.name === id ? '' : id;
  // In a narrow window the end of the row is cut: never that a model trains on what it is sent
  const about = known.note.startsWith(OPENCODE_TRAINS)
    ? [known.note, beside]
    : [beside, known.note];
  return { label: known.name, about: about.filter(Boolean).join(' · ') };
}
const catalogOf = (catalog?: ModelCatalog | string): ModelCatalog =>
  catalog instanceof ModelCatalog
    ? catalog
    : new ModelCatalog(circleHome(catalog));
/** A list of OpenCode as every caller of this file gets one. */
function listedModels(root: string, list: OpenCodeList): ConnectionModels {
  return {
    protocol: OPENCODE_PROTOCOL,
    models: list.models.map(({ id }) => id),
    named: Object.fromEntries(
      list.models.map((model) => [
        model.id,
        { name: model.name, note: openCodeNote(model) },
      ]),
    ),
    inferred: false,
    base_url: root,
    status: 'discovered',
    detail: '',
  };
}
/** The models known without asking anybody: the list that Circle keeps of a connection to OpenCode. */
export function keptModels(
  auth: Pick<ModelAuth, 'base_url' | 'protocol'>,
  catalog: ModelCatalog,
): ConnectionModels | undefined {
  if (auth.protocol !== OPENCODE_PROTOCOL) return undefined;
  const list = catalog.openCode.list(auth.base_url);
  return list?.models.length ? listedModels(auth.base_url, list) : undefined;
}
/**
 * OpenCode's list, asked now; the kept one, with its date, while the service does not answer.
 * `asked`: only an answer of now will do.
 */
async function openCodeModels(
  root: string,
  apiKey: string,
  catalog?: ModelCatalog | string,
  asked = false,
): Promise<ConnectionModels> {
  const lists = catalogOf(catalog).openCode;
  let list: OpenCodeList;
  let kept = '';
  try {
    list = await lists.read(root, apiKey);
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    const before = asked ? undefined : lists.list(root);
    if (!before?.models.length)
      return {
        protocol: OPENCODE_PROTOCOL,
        models: [],
        inferred: false,
        base_url: root,
        status: 'failed',
        detail: said,
      };
    list = before;
    kept = `the list of ${localMinute(before.readAt)} · ${said}`;
  }
  return { ...listedModels(root, list), ...(kept ? { kept } : {}) };
}
export function presetModelIds(
  auth: Pick<ModelAuth, 'base_url' | 'provider' | 'protocol'>,
  catalog?: ModelCatalog | string,
): string[] {
  const provider = auth.provider
    ? PROVIDER_PRESETS.find((item) => item.id === auth.provider)
    : inferredPresetProvider(auth.base_url, auth.protocol);
  if (
    !provider ||
    provider.id === 'custom' ||
    provider.protocol !== auth.protocol
  )
    return [];
  const exact = exactEndpointPreset(auth.base_url, auth.protocol);
  const route = exact ?? provider;
  if (route.source !== 'preset') return [];
  if (route.catalogId && route === exact) {
    const ids = catalogOf(catalog).presetModels(route);
    if (ids.length)
      return [
        ...route.models.filter((id) => ids.includes(id)),
        ...ids.filter((id) => !route.models.includes(id)),
      ];
  }
  return [...route.models];
}
/** Explicit provider selection chooses the source before any request, never on failure. */
export async function connectionModels(
  baseUrl: string,
  apiKey: string,
  providerId = 'custom',
  probe: typeof resolveEndpoint = resolveEndpoint,
  catalog?: ModelCatalog | string,
): Promise<ConnectionModels> {
  const provider = providerPreset(providerId);
  const base = normalizeBaseUrl(baseUrl, provider.protocol ?? 'openai');
  if (!apiKey) throw new Error(desktopText('missing API key'));
  // The key is checked first, and without a model call. A refusal, or a list that cannot be read,
  // is thrown in a sentence of its own: without the list no model can be asked.
  if (provider.protocol === OPENCODE_PROTOCOL) {
    const limits = await checkOpenCodeKey(base, apiKey);
    // Where the root has no usage to tell, the list is what the key is checked by
    const found = await openCodeModels(base, apiKey, catalog, !limits);
    if (found.status === 'failed') throw new Error(found.detail);
    return {
      ...found,
      ...(limits
        ? {
            usage: planUsageLine({
              state: 'read',
              plan: openCodeName(base),
              limits,
              readAt: new Date().toISOString(),
            }),
          }
        : {}),
    };
  }
  const destination = provider.protocol
    ? exactEndpointPreset(base, provider.protocol)
    : undefined;
  const source = destination ?? provider;
  if (source.source === 'endpoint')
    return probe(base, apiKey, { protocol: provider.protocol });
  return {
    protocol: provider.protocol!,
    models: presetModelIds(
      { base_url: base, protocol: provider.protocol!, provider: source.id },
      catalog,
    ),
    inferred: false,
    base_url: base,
    status: 'preset',
    detail: '',
  };
}

/** Runtime model lists use the connection's selected source, never a failure fallback. */
export async function availableModels(
  auth: ModelAuth,
  apiKey: string,
  probe: typeof resolveEndpoint = resolveEndpoint,
  catalog?: ModelCatalog | string,
): Promise<ConnectionModels> {
  if (auth.protocol === OPENCODE_PROTOCOL) {
    if (!apiKey) throw new Error(desktopText('missing API key'));
    return openCodeModels(
      normalizeBaseUrl(auth.base_url, auth.protocol),
      apiKey,
      catalog,
    );
  }
  const selected = auth.provider
    ? PROVIDER_PRESETS.find((item) => item.id === auth.provider)
    : inferredPresetProvider(auth.base_url, auth.protocol);
  if (
    selected &&
    selected.id !== 'custom' &&
    selected.source !== 'signin' &&
    (selected.protocol ?? 'openai') === auth.protocol
  )
    return connectionModels(auth.base_url, apiKey, selected.id, probe, catalog);
  const base = normalizeBaseUrl(auth.base_url, auth.protocol);
  if (!apiKey) throw new Error(desktopText('missing API key'));
  return probe(base, apiKey, { protocol: auth.protocol });
}

export function connectionSummary(found: ConnectionModels): string {
  if (found.status === 'preset')
    return 'provider presets; model and key are unverified';
  return probeSummary({ ...found, status: found.status });
}
