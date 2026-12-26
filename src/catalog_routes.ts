import { EFFORT_LEVELS, isEffortLevel, type EffortLevel } from './effort.js';
import { exactEndpointPreset } from './providers.js';
import { isRecord } from './settings.js';

export const ROUTES_URL = 'https://models.dev/experimental/v2.0/api.json';
export type ReasoningControls = {
  effortLevels?: EffortLevel[];
  canDisableThinking?: boolean;
  offEffort?: 'none';
};
export type CatalogRoutes = Record<
  string,
  { provider: string; models: Record<string, ReasoningControls> }
>;

const protocols = {
  'chat-completions': 'openai',
  messages: 'anthropic',
  responses: 'responses',
} as const;

/** What a list of models.dev's form says of a model's reasoning; `override` is what one API of it says otherwise. */
export function reasoningControls(
  base: unknown,
  override?: unknown,
): ReasoningControls {
  const reasoning = {
    ...(isRecord(base) ? base : {}),
    ...(isRecord(override) ? override : {}),
  };
  const controls: ReasoningControls = {};
  if (typeof reasoning.supported !== 'boolean') return controls;
  const levels = Array.isArray(reasoning.effort) ? reasoning.effort : [];
  if (reasoning.supported && levels.includes('none'))
    controls.offEffort = 'none';
  controls.canDisableThinking =
    reasoning.supported &&
    (reasoning.toggle === true || levels.includes('none'));
  if (!reasoning.supported || levels.length || !isRecord(reasoning.budget))
    controls.effortLevels = reasoning.supported
      ? EFFORT_LEVELS.filter((level) => levels.includes(level))
      : [];
  return controls;
}
/**
 * Whether a model's list names a switch for reasoning and no levels. Some of them reason only
 * where a request says so. (`none` among the levels is a level.)
 */
export function switchWithoutLevels(controls: ReasoningControls): boolean {
  return (
    controls.canDisableThinking === true &&
    !controls.offEffort &&
    !controls.effortLevels?.length
  );
}

/** Provider model defaults may be overridden on a particular API protocol. */
export function slimRoutes(raw: unknown): CatalogRoutes {
  const routes: CatalogRoutes = Object.create(null);
  const ambiguous = new Set<string>();
  for (const [provider, data] of Object.entries(isRecord(raw) ? raw : {})) {
    if (!isRecord(data) || !isRecord(data.models)) continue;
    for (const [id, model] of Object.entries(data.models)) {
      if (
        !isRecord(model) ||
        model.type !== 'chat' ||
        !isRecord(model.api) ||
        !isRecord(model.modalities) ||
        !Array.isArray(model.modalities.input) ||
        !model.modalities.input.includes('text') ||
        !Array.isArray(model.modalities.output) ||
        !model.modalities.output.includes('text')
      )
        continue;
      for (const [api, protocol] of Object.entries(protocols)) {
        const wire = model.api[api];
        if (!isRecord(wire) || typeof wire.base_url !== 'string') continue;
        const preset = exactEndpointPreset(wire.base_url, protocol);
        if (
          !preset ||
          (preset.catalogId && preset.catalogId !== provider) ||
          ambiguous.has(preset.id)
        )
          continue;
        if (routes[preset.id] && routes[preset.id]!.provider !== provider) {
          delete routes[preset.id];
          ambiguous.add(preset.id);
          continue;
        }
        const route = (routes[preset.id] ??= {
          provider,
          models: Object.create(null),
        });
        const base = isRecord(model.capabilities)
          ? model.capabilities.reasoning
          : undefined;
        const override = isRecord(wire.capabilities)
          ? wire.capabilities.reasoning
          : undefined;
        route.models[id] = reasoningControls(base, override);
      }
    }
  }
  return routes;
}

export function validControls(value: unknown): value is ReasoningControls {
  return (
    isRecord(value) &&
    (value.offEffort === undefined || value.offEffort === 'none') &&
    (value.canDisableThinking === undefined ||
      typeof value.canDisableThinking === 'boolean') &&
    (value.effortLevels === undefined ||
      (Array.isArray(value.effortLevels) &&
        value.effortLevels.every(isEffortLevel)))
  );
}
export function validRoutes(value: unknown): value is CatalogRoutes {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (route) =>
        isRecord(route) &&
        typeof route.provider === 'string' &&
        isRecord(route.models) &&
        Object.values(route.models).every(validControls),
    )
  );
}
