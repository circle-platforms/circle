// Local-only knowledge sync object definitions owned by Circle.
// The mirrored Hub schemas under src/data/knowledge-sync/v1/ cover only the
// wire object kinds (bytes, pack_manifest, inventory_page, snapshot, deletion).
import {
  isObjectId,
  requireRule,
  sortedUnique,
  SYNC_PROTOCOL,
  validateSync,
} from './protocol.js';
import { wellFormedText } from './unicode.js';

const UUID =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const PARSER = /^[a-z][a-z0-9_.-]*@(?:0|[1-9][0-9]{0,15})$/;
// Same canonical reference grammar as f3cbbdc3 personal-sync-result.v1.schema.json (16-digit parser major, no maxLength).
const REFERENCE_URI =
  /^(?:src:[0-9a-f]{64}(?:\/[a-z][a-z0-9_.-]*@(?:0|[1-9][0-9]{0,15})\/(?:[^%/:\u0000-\u0020\u007F-\u00A0\u00AD\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u206F\u3000\uFEFF\uFFF9-\uFFFB]|%[0-9A-F]{2})+(?:\/(?:[^%/:\u0000-\u0020\u007F-\u00A0\u00AD\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u206F\u3000\uFEFF\uFFF9-\uFFFB]|%[0-9A-F]{2})+)*(?::(?:0|[1-9][0-9]{0,15})-(?:0|[1-9][0-9]{0,15}))?)?|tree:[0-9a-f]{64}\/(?:(?:[^%/@\u0000-\u0020\u007F-\u00A0\u00AD\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u206F\u3000\uFEFF\uFFF9-\uFFFB]|%[0-9A-F]{2})+(?:\/(?:[^%/@\u0000-\u0020\u007F-\u00A0\u00AD\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u206F\u3000\uFEFF\uFFF9-\uFFFB]|%[0-9A-F]{2})+)*)?(?:@[0-9a-f]{64})?|rec:[0-9a-f]{64}(?:#(?:\/(?:[^%~/#\u0000-\u0020\u007F-\u00A0\u00AD\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u206F\u3000\uFEFF\uFFF9-\uFFFB]|%[0-9A-F]{2}|~[01])*)+)?)$/;

const LOCAL_ITEM_KINDS = new Set([
  'source_revision',
  'entry_revision',
  'directory_revision',
  'memory_revision',
  'pack_manifest',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(
  value: unknown,
  keys: readonly string[],
  rule: string,
): Record<string, unknown> {
  requireRule(isPlainRecord(value), rule);
  const actual = Object.keys(value);
  requireRule(
    actual.length === keys.length && keys.every((k) => Object.hasOwn(value, k)),
    rule,
  );
  return value;
}

function requireUuid(value: unknown, rule: string): asserts value is string {
  requireRule(typeof value === 'string' && UUID.test(value), rule);
}

function requireHash(value: unknown, rule: string): asserts value is string {
  requireRule(typeof value === 'string' && isObjectId(value), rule);
}

function requireHashList(value: unknown, rule: string): string[] {
  requireRule(Array.isArray(value), rule);
  for (const item of value) requireHash(item, rule);
  return value;
}

function requireParents(value: unknown): string[] {
  const parents = requireHashList(value, 'parents');
  requireRule(sortedUnique(parents), 'ordered unique parents');
  return parents;
}

function requireNonEmptyString(value: unknown, rule: string): string {
  requireRule(typeof value === 'string' && value.length >= 1, rule);
  return value;
}

function requireSafeNonNegInt(value: unknown, rule: string): void {
  requireRule(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    rule,
  );
}

function validateGround(value: unknown): void {
  requireRule(isPlainRecord(value), 'entry ground');
  if (Object.hasOwn(value, 'source')) {
    const g = exactKeys(
      value,
      ['source', 'parser', 'selector', 'quotation'],
      'source ground',
    );
    requireHash(g.source, 'ground source');
    requireRule(
      typeof g.parser === 'string' && PARSER.test(g.parser),
      'ground parser',
    );
    const selector = requireNonEmptyString(g.selector, 'ground selector');
    requireRule(wellFormedText(selector), 'selector Unicode');
    requireHash(g.quotation, 'ground quotation');
    return;
  }
  if (Object.hasOwn(value, 'reference')) {
    const g = exactKeys(value, ['reference', 'quotation'], 'reference ground');
    requireRule(
      typeof g.reference === 'string' && REFERENCE_URI.test(g.reference),
      'ground reference',
    );
    requireHash(g.quotation, 'ground quotation');
    return;
  }
  const g = exactKeys(value, ['entry', 'quotation'], 'entry ground');
  requireHash(g.entry, 'ground entry');
  requireHash(g.quotation, 'ground quotation');
}

function isWireSyncObject(value: unknown): boolean {
  if (!isPlainRecord(value) || typeof value.kind !== 'string') return false;
  return (
    value.kind === 'bytes' ||
    value.kind === 'pack_manifest' ||
    value.kind === 'snapshot'
  );
}

/** Validate any local Circle object: wire kinds use the unmodified Hub schema mirror; local-only kinds use Circle's definitions. */
export function validateLocalSyncObject(value: unknown): void {
  if (isWireSyncObject(value)) {
    validateSync('personal-sync-object@1', value);
    return;
  }
  const env = exactKeys(value, ['schema', 'kind', 'body'], 'local object');
  requireRule(env.schema === 'personal-sync-object@1', 'local object schema');
  switch (env.kind) {
    case 'source_revision': {
      const body = exactKeys(
        env.body,
        [
          'item_id',
          'parents',
          'directory_id',
          'name',
          'media_type',
          'raw_sha256',
          'size',
          'chunks',
        ],
        'source_revision body',
      );
      requireUuid(body.item_id, 'source item_id');
      requireParents(body.parents);
      requireUuid(body.directory_id, 'source directory_id');
      if (body.name !== null) {
        const name = requireNonEmptyString(body.name, 'source name');
        requireRule(wellFormedText(name), 'source name Unicode');
      }
      requireNonEmptyString(body.media_type, 'source media_type');
      requireHash(body.raw_sha256, 'source raw_sha256');
      requireSafeNonNegInt(body.size, 'source size');
      requireHashList(body.chunks, 'source chunks');
      return;
    }
    case 'entry_revision': {
      const body = exactKeys(
        env.body,
        ['item_id', 'parents', 'directory_id', 'content', 'grounds'],
        'entry_revision body',
      );
      requireUuid(body.item_id, 'entry item_id');
      requireParents(body.parents);
      requireUuid(body.directory_id, 'entry directory_id');
      const content = exactKeys(
        body.content,
        ['kind', 'statement', 'data', 'applicability'],
        'entry content',
      );
      requireRule(
        typeof content.kind === 'string' &&
          SYNC_PROTOCOL.entryKinds.includes(content.kind),
        'entry kind',
      );
      requireNonEmptyString(content.statement, 'entry statement');
      requireRule(isPlainRecord(content.data), 'entry data');
      requireRule(
        content.applicability === null || isPlainRecord(content.applicability),
        'entry applicability',
      );
      requireRule(Array.isArray(body.grounds), 'entry grounds');
      for (const ground of body.grounds) validateGround(ground);
      return;
    }
    case 'directory_revision': {
      const body = exactKeys(
        env.body,
        ['item_id', 'parents', 'parent_directory', 'name'],
        'directory_revision body',
      );
      requireUuid(body.item_id, 'directory item_id');
      requireParents(body.parents);
      if (body.parent_directory !== null)
        requireUuid(body.parent_directory, 'directory parent_directory');
      requireRule(typeof body.name === 'string', 'directory name');
      requireRule(wellFormedText(body.name), 'directory Unicode');
      return;
    }
    case 'memory_revision': {
      const body = exactKeys(
        env.body,
        ['item_id', 'parents', 'directory_id', 'title', 'markdown', 'state'],
        'memory_revision body',
      );
      requireUuid(body.item_id, 'memory item_id');
      requireParents(body.parents);
      requireUuid(body.directory_id, 'memory directory_id');
      const title = requireNonEmptyString(body.title, 'memory title');
      requireRule(typeof body.markdown === 'string', 'memory markdown');
      requireRule(
        wellFormedText(title) && wellFormedText(body.markdown),
        'memory Unicode',
      );
      requireRule(
        body.state === 'enabled' || body.state === 'disabled',
        'memory state',
      );
      return;
    }
    case 'inventory_page': {
      const body = exactKeys(env.body, ['items'], 'inventory_page body');
      requireRule(Array.isArray(body.items), 'inventory items');
      const keys: string[] = [];
      for (const item of body.items) {
        const entry = exactKeys(
          item,
          ['kind', 'item_id', 'heads'],
          'inventory item',
        );
        requireRule(
          typeof entry.kind === 'string' && LOCAL_ITEM_KINDS.has(entry.kind),
          'inventory item kind',
        );
        requireUuid(entry.item_id, 'inventory item_id');
        const heads = requireHashList(entry.heads, 'inventory heads');
        requireRule(
          sortedUnique(heads) && heads.length > 0,
          'ordered nonempty heads',
        );
        keys.push(`${entry.kind}:${entry.item_id}`);
      }
      requireRule(sortedUnique(keys), 'ordered unique inventory');
      return;
    }
    case 'deletion': {
      const body = exactKeys(
        env.body,
        ['item_id', 'parents', 'target_kind'],
        'deletion body',
      );
      requireUuid(body.item_id, 'deletion item_id');
      const parents = requireParents(body.parents);
      requireRule(parents.length > 0, 'deletion parents');
      requireRule(
        typeof body.target_kind === 'string' &&
          LOCAL_ITEM_KINDS.has(body.target_kind),
        'deletion target_kind',
      );
      return;
    }
    default:
      requireRule(false, 'local object kind');
  }
}
