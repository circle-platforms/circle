import { decodeBase64 } from './protocol.js';
import { textParser } from './portable/parsers/text.js';
import { jsonParser } from './portable/parsers/json.js';
import { markdownParser } from './portable/parsers/markdown.js';
import {
  ParseError,
  QUOTATION_UNITS,
  type Parser,
  type ParsedDocument,
  type QuotationUnit,
} from './portable/parser.js';
import type { SnapshotGraph } from './graph.js';
import type { SyncObject } from './types.js';
import { wellFormedText } from './unicode.js';

export const LOCAL_VERIFIER = 'circle-local-verification@1';
export const WORKSPACE_VERIFIER = 'circle-workspace-verification@1';
export interface Verification {
  object: string;
  rule: typeof LOCAL_VERIFIER;
  scanner: string;
  status: 'verified' | 'unverified';
  outcome: 'matched' | 'mismatch' | 'incomplete';
  reasons: { ground: number | null; code: string }[];
  parsers: string[];
}
const parsers = new Map<string, Parser>(
  [textParser, jsonParser, markdownParser].map((p) => [
    `${p.id}@${p.version}`,
    p,
  ]),
);
export function matchTextQuote(text: string, quote: string): boolean {
  if (
    !wellFormedText(quote) ||
    !/[^\p{White_Space}]/u.test(quote) ||
    !text.includes(quote)
  )
    return false;
  if (!/^[A-Za-z0-9_]+$/.test(quote)) return true;
  let index = text.indexOf(quote);
  while (index !== -1) {
    const before = index > 0 ? text[index - 1]! : '';
    const after =
      index + quote.length < text.length ? text[index + quote.length]! : '';
    if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after))
      return true;
    index = text.indexOf(quote, index + 1);
  }
  return false;
}
export function refineSelectorWithQuote(
  document: ParsedDocument,
  selector: string,
  quotation: string,
): { fragment: { selector: string; text: string }; relocated: boolean } | null {
  const direct = document.locate(selector);
  if (
    !(direct instanceof Promise) &&
    direct &&
    matchTextQuote(direct.text, quotation)
  )
    return {
      fragment: { selector: direct.selector, text: direct.text },
      relocated: false,
    };
  const source = (
    document as {
      [QUOTATION_UNITS]?: (options: { properties: boolean }) => {
        units: readonly QuotationUnit[];
      };
    }
  )[QUOTATION_UNITS]?.({ properties: true });
  if (!source) return null;
  const { units } = source;
  const matchedIndices = new Set<number>();
  for (let i = 0; i < units.length; i++) {
    if (matchTextQuote(units[i]!.text, quotation)) matchedIndices.add(i);
  }
  const hasMatchedDescendant = new Set<number>();
  for (const idx of matchedIndices) {
    let p = units[idx]!.parent;
    while (p >= 0) {
      if (matchedIndices.has(p)) hasMatchedDescendant.add(p);
      p = units[p]!.parent;
    }
  }
  const leaves = [...matchedIndices].filter(
    (idx) => !hasMatchedDescendant.has(idx),
  );
  if (leaves.length !== 1) return null;
  const unit = units[leaves[0]!]!;
  return {
    fragment: { selector: unit.selector, text: unit.text },
    relocated: true,
  };
}

export function verifyLocal(
  graph: SnapshotGraph,
  priorObservations?: ReadonlyMap<string, Verification>,
): Verification[] {
  const results = new Map<string, Verification>();
  const documents = new Map<string, ParsedDocument>();
  const visiting = new Set<string>();
  const current = new Set(
    graph.items.filter((i) => i.heads.length === 1).flatMap((i) => i.heads),
  );
  const conflictedItems = new Set(graph.conflicts.map((c) => c.item_id));
  const sourceBytes = (source: SyncObject<'source_revision'>): Buffer => {
    const bytes = Buffer.concat(
      source.body.chunks.map((id) => {
        const object = graph.objects.get(id);
        if (object?.kind !== 'bytes') throw Error('source unavailable');
        return decodeBase64(object.body.bytes_base64);
      }),
    );
    if (bytes.length !== source.body.size) throw Error('source unavailable');
    return bytes;
  };
  const verify = (id: string): Verification => {
    const kept = results.get(id);
    if (kept) return kept;
    const entry = graph.objects.get(id);
    if (
      priorObservations &&
      entry?.kind === 'entry_revision' &&
      !conflictedItems.has(entry.body.item_id) &&
      graph.paths.get(entry.body.directory_id) != null &&
      entry.body.grounds.length > 0 &&
      entry.body.grounds.every((g) => {
        if (!('source' in g) || !current.has(g.source)) return false;
        const src = graph.objects.get(g.source);
        return (
          src?.kind === 'source_revision' &&
          graph.paths.get(src.body.directory_id) !== null
        );
      })
    ) {
      const prior = priorObservations.get(id);
      if (
        prior &&
        prior.rule === LOCAL_VERIFIER &&
        prior.scanner === 'none' &&
        !prior.reasons.some(
          (r) =>
            r.code === 'source unavailable or conflicted' ||
            r.code === 'entry conflicted' ||
            r.code === 'entry directory unresolved',
        )
      ) {
        results.set(id, prior);
        return prior;
      }
    }
    const observation: Verification = {
      object: id,
      rule: LOCAL_VERIFIER,
      scanner: 'none',
      status: 'unverified',
      outcome: 'incomplete',
      reasons: [],
      parsers: [],
    };
    results.set(id, observation);
    if (entry?.kind !== 'entry_revision' || visiting.has(id)) {
      observation.reasons.push({ ground: null, code: 'entry unavailable' });
      return observation;
    }
    visiting.add(id);
    try {
      let incomplete = false;
      const reason = (ground: number | null, code: string, missing = false) => {
        observation.reasons.push({ ground, code });
        incomplete ||= missing;
      };
      if (conflictedItems.has(entry.body.item_id))
        reason(null, 'entry conflicted', true);
      if (graph.paths.get(entry.body.directory_id) == null)
        reason(null, 'entry directory unresolved', true);
      if (!entry.body.grounds.length) reason(null, 'no grounds', true);
      for (const [position, ground] of entry.body.grounds.entries()) {
        try {
          const quote = graph.objects.get(ground.quotation);
          if (quote?.kind !== 'bytes') {
            reason(position, 'quotation unavailable', true);
            continue;
          }
          const quoteBytes = decodeBase64(quote.body.bytes_base64);
          const quotation = new TextDecoder('utf-8', {
            fatal: true,
            ignoreBOM: true,
          }).decode(quoteBytes);
          if ('reference' in ground) {
            reason(position, 'authorized remote resolver unavailable', true);
            continue;
          }
          if ('entry' in ground) {
            const parent = graph.objects.get(ground.entry);
            if (
              !current.has(ground.entry) ||
              parent?.kind !== 'entry_revision' ||
              verify(ground.entry).status !== 'verified'
            )
              reason(position, 'cited entry unavailable or unverified', true);
            else if (!matchTextQuote(parent.body.content.statement, quotation))
              reason(position, 'quotation mismatch');
            continue;
          }
          observation.parsers.push(ground.parser);
          const parser = parsers.get(ground.parser);
          if (!parser) {
            reason(position, 'parser unavailable', true);
            continue;
          }
          const source = graph.objects.get(ground.source);
          if (
            source?.kind !== 'source_revision' ||
            !current.has(ground.source) ||
            graph.paths.get(source.body.directory_id) === null
          ) {
            reason(position, 'source unavailable or conflicted', true);
            continue;
          }
          const key = ground.source + '/' + ground.parser;
          let document = documents.get(key);
          if (!document) {
            const bytes = sourceBytes(source);
            document = parser.parse(bytes, {
              mediaType: source.body.media_type,
              maxNodes: Number.MAX_SAFE_INTEGER,
            });
            documents.set(key, document);
          }
          const direct = document.locate(ground.selector);
          if (direct instanceof Promise) {
            reason(position, 'parser unavailable', true);
            continue;
          }
          if (!refineSelectorWithQuote(document, ground.selector, quotation))
            reason(position, 'quotation mismatch');
        } catch (error) {
          reason(
            position,
            error instanceof ParseError
              ? 'source unparseable'
              : 'source read incomplete',
            true,
          );
        }
      }
      observation.parsers = [...new Set(observation.parsers)].sort();
      if (!observation.reasons.length) {
        observation.status = 'verified';
        observation.outcome = 'matched';
      } else observation.outcome = incomplete ? 'incomplete' : 'mismatch';
      return observation;
    } finally {
      visiting.delete(id);
    }
  };
  for (const item of graph.items)
    if (item.kind === 'entry_revision' && item.heads.length === 1)
      verify(item.heads[0]!);
  return [...results.values()];
}
