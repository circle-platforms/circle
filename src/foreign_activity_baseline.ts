// What the person last confirmed about the other systems that run on a host, kept in his own Circle home so that a later scan of the
// same host asks him only about what is new. It is written only where he confirmed a scan that read the host, from what that scan
// read, and never from a call's arguments; a file that cannot be read counts as no listing at all, so the scan tells everything.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ForeignActivityBaseline,
  ForeignActivityKind,
  ReadActivity,
} from './foreign_activity.js';
import { normalizeBedEndpoint } from './onboarding_checkpoint.js';
import { isRecord, readJson, writePrivateJson } from './settings.js';

export const FOREIGN_BASELINE_SCHEMA = 'foreign-activity-baseline@1' as const;

const KINDS: readonly ForeignActivityKind[] = [
  'process',
  'session',
  'lock',
  'gateway',
];
const SHA256_HEX = /^[0-9a-f]{64}$/;
// A real host lists hundreds of processes; this is the most a listing keeps
const MAX_ITEMS = 10_000;

export interface ForeignBaselineRecord {
  schema: typeof FOREIGN_BASELINE_SCHEMA;
  /** The host the listing is of, as `host:port` where a console named it. */
  host: string;
  /** When he confirmed it, in milliseconds since the epoch. */
  confirmed_at: number;
  /** What he was shown and agreed to go on beside: identities and short descriptions, never what a program was started with. */
  items: ReadActivity[];
}

export function foreignBaselineDir(home: string): string {
  return join(home, 'foreign-activity-baselines');
}

export function foreignBaselinePath(host: string, home: string): string {
  const digest = createHash('sha256')
    .update(normalizeBedEndpoint(host))
    .digest('hex');
  return join(foreignBaselineDir(home), `${digest}.json`);
}

/** The listing he last confirmed for `host`; none where he confirmed nothing, or where the file is damaged. */
export function loadForeignBaseline(
  host: string,
  home: string,
): ForeignBaselineRecord | undefined {
  try {
    const raw = readJson(foreignBaselinePath(host, home));
    if (
      !isRecord(raw) ||
      raw.schema !== FOREIGN_BASELINE_SCHEMA ||
      typeof raw.host !== 'string' ||
      typeof raw.confirmed_at !== 'number' ||
      !Number.isFinite(raw.confirmed_at) ||
      !Array.isArray(raw.items)
    )
      return undefined;
    const items: ReadActivity[] = [];
    for (const item of raw.items) {
      if (
        !isRecord(item) ||
        typeof item.digest !== 'string' ||
        !SHA256_HEX.test(item.digest) ||
        !KINDS.includes(item.kind as ForeignActivityKind) ||
        typeof item.summary !== 'string'
      )
        return undefined;
      items.push({
        digest: item.digest,
        kind: item.kind as ForeignActivityKind,
        ...(typeof item.user === 'string' ? { user: item.user } : {}),
        summary: item.summary,
      });
    }
    return {
      schema: FOREIGN_BASELINE_SCHEMA,
      host: raw.host,
      confirmed_at: raw.confirmed_at,
      items,
    };
  } catch {
    return undefined;
  }
}

/**
 * Keeps what a scan read as the listing he confirmed for `host`, in place of the one he confirmed before: it is the listing he
 * last confirmed, and what is no longer there is asked about again if it comes back.
 */
export function saveForeignBaseline(
  host: string,
  read: readonly ReadActivity[],
  home: string,
  confirmedAt = Date.now(),
): ForeignBaselineRecord {
  const record: ForeignBaselineRecord = {
    schema: FOREIGN_BASELINE_SCHEMA,
    host: normalizeBedEndpoint(host),
    confirmed_at: confirmedAt,
    items: read.slice(0, MAX_ITEMS).map((item) => ({
      digest: item.digest,
      kind: item.kind,
      ...(item.user ? { user: item.user } : {}),
      summary: item.summary,
    })),
  };
  mkdirSync(foreignBaselineDir(home), { recursive: true, mode: 0o700 });
  writePrivateJson(foreignBaselinePath(host, home), record);
  return record;
}

/** What a scan is given of the listing he confirmed. */
export function baselineOf(
  record: ForeignBaselineRecord,
): ForeignActivityBaseline {
  return {
    confirmed_at: record.confirmed_at,
    digests: new Set(record.items.map((item) => item.digest)),
  };
}
