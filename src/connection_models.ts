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
export type ConnectionModels = Omit<ProbeResult, 'status'> & {
  status: ProbeResult['status'] | 'preset';
};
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
    const data =
      catalog instanceof ModelCatalog
        ? catalog
        : new ModelCatalog(circleHome(catalog));
    const ids = data.presetModels(route);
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
