import { compareVersions, validVersion, VERSION } from './version.js';

/** Strict MAJOR.MINOR.PATCH pattern shared with Hub contracts (no ranges or pre-releases). */
export const STRICT_MIN_CIRCLE_VERSION =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

export type CircleVersionRequirementSource = 'hub-discovery' | 'task-pack';

export interface CircleVersionRequirement {
  currentVersion: string;
  requiredVersion: string;
  source: CircleVersionRequirementSource;
  sourceName: string;
}

export interface TerminalUpgradeResult {
  status: 'upgraded' | 'unmanaged' | 'failed';
  cancelled?: boolean;
  message: string;
  restartRequired: boolean;
}

export function parseMinCircleVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!STRICT_MIN_CIRCLE_VERSION.test(trimmed)) return undefined;
  return validVersion(trimmed) ? trimmed : undefined;
}

export function isCircleVersionOutdated(
  requiredVersion: string,
  currentVersion = VERSION,
): boolean {
  const required = parseMinCircleVersion(requiredVersion);
  if (!required || !validVersion(currentVersion)) return false;
  return compareVersions(currentVersion, required) < 0;
}

export function requirementFromDiscovery(
  discovery: { origin: string; minCircleVersion?: string },
  currentVersion = VERSION,
): CircleVersionRequirement | undefined {
  const required = parseMinCircleVersion(discovery.minCircleVersion);
  if (!required || !isCircleVersionOutdated(required, currentVersion))
    return undefined;
  return {
    currentVersion,
    requiredVersion: required,
    source: 'hub-discovery',
    sourceName: discovery.origin,
  };
}

function packItems(candidate: unknown): Record<string, unknown>[] {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
    return [];
  const record = candidate as Record<string, unknown>;
  if (typeof record.state === 'string') {
    if (record.state !== 'complete') return [];
    return packItems(record.value);
  }
  if (Array.isArray(record.packs))
    return record.packs.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    );
  if (
    record.pack &&
    typeof record.pack === 'object' &&
    !Array.isArray(record.pack)
  )
    return [record.pack as Record<string, unknown>];
  if ('engines' in record) return [record];
  return [];
}

function extractPackPayloads(result: {
  isError?: boolean;
  content?: unknown;
  structuredContent?: unknown;
}): Record<string, unknown>[] {
  if (result.isError === true) return [];
  if (
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent) &&
    typeof (result.structuredContent as Record<string, unknown>).state ===
      'string'
  ) {
    return packItems(result.structuredContent);
  }
  const structured = packItems(result.structuredContent);
  if (structured.length) return structured;
  if (!Array.isArray(result.content)) return [];
  const items: Record<string, unknown>[] = [];
  for (const part of result.content) {
    if (
      !part ||
      typeof part !== 'object' ||
      (part as { type?: unknown }).type !== 'text' ||
      typeof (part as { text?: unknown }).text !== 'string'
    )
      continue;
    try {
      const parsed = JSON.parse((part as { text: string }).text) as unknown;
      items.push(...packItems(parsed));
    } catch {
      /* prose tool output carries no JSON payload */
    }
  }
  return items;
}

export function requirementFromTaskPacksResult(
  result: { isError?: boolean; content?: unknown; structuredContent?: unknown },
  serverName: string,
  currentVersion = VERSION,
): CircleVersionRequirement | undefined {
  const items = extractPackPayloads(result);
  let highest: CircleVersionRequirement | undefined;
  for (const item of items) {
    const engines = item.engines;
    if (!engines || typeof engines !== 'object' || Array.isArray(engines))
      continue;
    const required = parseMinCircleVersion(
      (engines as Record<string, unknown>).circle,
    );
    if (!required || !isCircleVersionOutdated(required, currentVersion))
      continue;
    if (!highest || compareVersions(required, highest.requiredVersion) > 0) {
      const label =
        (typeof item.title === 'string' && item.title) ||
        (typeof item.pack === 'string' && item.pack) ||
        (typeof item.id === 'string' && item.id) ||
        serverName;
      highest = {
        currentVersion,
        requiredVersion: required,
        source: 'task-pack',
        sourceName: label,
      };
    }
  }
  return highest;
}

export function formatVersionRequirementMessage(
  req: CircleVersionRequirement,
): string {
  return `Circle ${req.currentVersion} is older than minimum version ${req.requiredVersion} required by ${req.sourceName}. Run \`circle update\` and restart Circle to use the new version.`;
}
