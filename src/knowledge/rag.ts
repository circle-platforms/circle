import { createHash } from 'node:crypto';
import { tlsAwareFetch } from '../tls_trust.js';
import { computeObjectDigest } from './canonical.js';
import { KnowledgeService } from './service.js';
import {
  bm25LexicalScore,
  knowledgeTokens,
  lexicalTermFrequencies,
  normalizeBm25Score,
} from './search.js';
import type { SyncObject } from './types.js';
import { wellFormedText } from './unicode.js';

export type KnowledgeSpaceKind = 'personal' | 'public' | 'product';
export type RawKnowledgeSpaceKind = KnowledgeSpaceKind | 'team';

export type RagReferenceForm =
  'src' | 'tree' | 'rec' | 'node' | 'entry' | 'reference';

export interface RagSourceReference {
  form: RagReferenceForm;
  /** Exact verbatim pointer (for example `src:...`, `tree:...`, `rec:...`, or node id). */
  pointer: string;
  source?: string;
  parser?: string;
  selector?: string;
  quotation?: string;
}

export type RagProvenanceGrade =
  'system_observed' | 'verified_entry' | 'declared_supplement' | 'local';

export interface RagDocumentInput {
  id: string;
  space: RawKnowledgeSpaceKind;
  ownerId?: string;
  productLine?: string;
  version?: string;
  path: string;
  title?: string;
  text: string;
  kind?: string;
  status?: 'verified' | 'unverified';
  provenanceGrade?: RagProvenanceGrade;
  references?: readonly RagSourceReference[];
  updatedAt?: string;
}

export interface NormalizedRagDocument {
  id: string;
  space: KnowledgeSpaceKind;
  ownerId?: string;
  productLine?: string;
  version?: string;
  path: string;
  title?: string;
  text: string;
  kind?: string;
  status?: 'verified' | 'unverified';
  provenanceGrade?: RagProvenanceGrade;
  references: RagSourceReference[];
  updatedAt?: string;
}

export interface KnowledgeChunk {
  chunkId: string;
  documentId: string;
  chunkIndex: number;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  heading?: string;
  text: string;
  textSha256: string;
}

export interface ChunkOptions {
  maxChunkChars?: number;
  overlapChars?: number;
}

export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  embed(
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<Float32Array[]>;
}

export interface RagViewerContext {
  ownerId?: string;
  spaces?: readonly RawKnowledgeSpaceKind[];
  productLine?: string;
  version?: string;
}

export interface RagSearchOptions {
  query: string;
  viewer: RagViewerContext;
  path?: string;
  kind?: string;
  status?: 'verified' | 'unverified';
  limit?: number;
  lexicalWeight?: number;
  vectorWeight?: number;
  minScore?: number;
  /** Strips inline `[src:...]` / `[tree:...]` / `[rec:...]` tags from `excerpt` while preserving `references` and `auditReferences`. */
  stripInlineReferences?: boolean;
}

export interface RagSearchHit {
  chunkId: string;
  documentId: string;
  space: KnowledgeSpaceKind;
  path: string;
  title?: string;
  kind?: string;
  status?: 'verified' | 'unverified';
  provenanceGrade?: RagProvenanceGrade;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  textSha256: string;
  excerpt: string;
  score: number;
  lexicalScore: number;
  vectorScore: number;
  references: RagSourceReference[];
  auditReferences: RagSourceReference[];
}

export interface RagSerializedChunk {
  chunk: KnowledgeChunk;
  vector: number[];
}

export interface RagSerializedState {
  schema: 'circle-knowledge-rag@1';
  model: string;
  dimensions: number;
  documents: NormalizedRagDocument[];
  chunks: RagSerializedChunk[];
}

export class RagAccessError extends Error {
  constructor(
    readonly code: 'SOURCE_UNAVAILABLE' | 'SOURCE_NOT_PERMITTED',
    message: string,
  ) {
    super(message);
    this.name = 'RagAccessError';
  }
}

const DEFAULT_MAX_CHUNK_CHARS = 800;
const DEFAULT_OVERLAP_CHARS = 120;
const INLINE_REF_PATTERN = /\[\s*(?:src|tree|rec|node):[^\]\r\n]+\]/gi;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Normalizes Hub's internal `team` space identifier to `public` without mutating unknown callers. */
export function normalizeKnowledgeSpace(
  space: RawKnowledgeSpaceKind,
): KnowledgeSpaceKind {
  return space === 'team' ? 'public' : space;
}

function validatePath(path: string): string {
  if (!path.startsWith('/') || path.includes('\0') || path.length > 4000)
    throw new TypeError(`invalid knowledge path: ${path}`);
  return path;
}

function cloneReference(ref: RagSourceReference): RagSourceReference {
  if (!ref || typeof ref !== 'object')
    throw new TypeError('invalid knowledge reference');
  if (
    typeof ref.pointer !== 'string' ||
    !ref.pointer.length ||
    ref.pointer.length > 4000 ||
    !wellFormedText(ref.pointer)
  ) {
    throw new TypeError('invalid verbatim reference pointer');
  }
  return {
    form: ref.form,
    pointer: ref.pointer,
    ...(ref.source !== undefined ? { source: ref.source } : {}),
    ...(ref.parser !== undefined ? { parser: ref.parser } : {}),
    ...(ref.selector !== undefined ? { selector: ref.selector } : {}),
    ...(ref.quotation !== undefined ? { quotation: ref.quotation } : {}),
  };
}

/** Removes inline bracketed reference tags from chat excerpts while leaving audit references intact. */
export function stripInlineReferenceMarkers(text: string): string {
  return text
    .replace(INLINE_REF_PATTERN, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.;:!?])/g, '$1')
    .trim();
}

export function normalizeRagDocument(
  input: RagDocumentInput,
): NormalizedRagDocument {
  if (!input.id || typeof input.id !== 'string')
    throw new TypeError('knowledge document id is required');
  if (!wellFormedText(input.text))
    throw new TypeError('knowledge document text contains invalid UTF-16');
  const space = normalizeKnowledgeSpace(input.space);
  if (!['personal', 'public', 'product'].includes(space))
    throw new TypeError(`unsupported knowledge space: ${String(input.space)}`);
  return {
    id: input.id,
    space,
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    ...(input.productLine !== undefined
      ? { productLine: input.productLine }
      : {}),
    ...(input.version !== undefined ? { version: input.version } : {}),
    path: validatePath(input.path),
    ...(input.title !== undefined ? { title: input.title } : {}),
    text: input.text,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.provenanceGrade !== undefined
      ? { provenanceGrade: input.provenanceGrade }
      : {}),
    references: (input.references ?? []).map(cloneReference),
    ...(input.updatedAt !== undefined ? { updatedAt: input.updatedAt } : {}),
  };
}

function allowedViewerSpaces(
  viewer: RagViewerContext,
): Set<KnowledgeSpaceKind> {
  const list = viewer.spaces ?? ['personal', 'public', 'product'];
  return new Set(list.map(normalizeKnowledgeSpace));
}

export function authorizeSpaceDocument(
  doc: Pick<
    NormalizedRagDocument,
    'space' | 'ownerId' | 'productLine' | 'version'
  >,
  viewer: RagViewerContext,
): boolean {
  const spaces = allowedViewerSpaces(viewer);
  if (!spaces.has(doc.space)) return false;
  if (doc.space === 'personal') {
    if (doc.ownerId !== undefined) {
      if (!viewer.ownerId || viewer.ownerId !== doc.ownerId) return false;
    }
    return true;
  }
  if (doc.space === 'product') {
    if (
      viewer.productLine !== undefined &&
      doc.productLine !== viewer.productLine
    )
      return false;
    if (viewer.version !== undefined && doc.version !== viewer.version)
      return false;
  }
  return true;
}

export function assertDocumentReadable(
  doc: Pick<
    NormalizedRagDocument,
    'space' | 'ownerId' | 'productLine' | 'version'
  >,
  viewer: RagViewerContext,
): void {
  if (authorizeSpaceDocument(doc, viewer)) return;
  if (doc.space === 'personal') {
    // Cross-member personal space access must stay neutral (`SOURCE_UNAVAILABLE`).
    throw new RagAccessError(
      'SOURCE_UNAVAILABLE',
      'personal knowledge source is unavailable',
    );
  }
  throw new RagAccessError(
    'SOURCE_NOT_PERMITTED',
    'knowledge source is outside authorized scope',
  );
}

function lineNumberAt(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** Splits text deterministically along markdown headings/paragraphs with exact line and offset spans. */
export function chunkKnowledgeDocument(
  doc: Pick<NormalizedRagDocument, 'id' | 'text' | 'title'>,
  options: ChunkOptions = {},
): KnowledgeChunk[] {
  const maxChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const overlapChars = options.overlapChars ?? DEFAULT_OVERLAP_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 32)
    throw new RangeError('maxChunkChars must be an integer >= 32');
  if (
    !Number.isInteger(overlapChars) ||
    overlapChars < 0 ||
    overlapChars >= maxChars
  ) {
    throw new RangeError('overlapChars must be >= 0 and < maxChunkChars');
  }

  const text = doc.text;
  if (!text.length) return [];
  const lineStarts = computeLineStarts(text);

  type Span = { start: number; end: number; heading?: string };
  const spans: Span[] = [];
  let currentHeading = doc.title;

  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(cursor + maxChars, text.length);
    if (end < text.length) {
      const window = text.slice(cursor, end);
      const paragraphBreak = window.lastIndexOf('\n\n');
      const lineBreak = window.lastIndexOf('\n');
      const headingBreak = window.lastIndexOf('\n#');
      const minAcceptable = Math.floor(maxChars * 0.35);
      if (headingBreak > minAcceptable) end = cursor + headingBreak;
      else if (paragraphBreak > minAcceptable) end = cursor + paragraphBreak;
      else if (lineBreak > minAcceptable) end = cursor + lineBreak;
    }

    const slice = text.slice(cursor, end);
    const headingMatch = slice.match(/^#{1,6}\s+(.+)$/m);
    if (headingMatch?.[1]) currentHeading = headingMatch[1].trim();
    spans.push({ start: cursor, end, heading: currentHeading });

    if (end >= text.length) break;
    const nextStart = Math.max(cursor + 1, end - overlapChars);
    // Align overlap start to a line boundary when one sits right nearby so excerpts stay clean.
    const nlAfter = text.indexOf('\n', nextStart);
    cursor =
      nlAfter !== -1 && nlAfter < end - Math.floor(overlapChars / 3)
        ? nlAfter + 1
        : nextStart;
  }

  return spans.map((span, chunkIndex) => {
    const chunkText = text.slice(span.start, span.end);
    const textSha256 = sha256Hex(chunkText);
    const endPos = Math.max(span.start, span.end - 1);
    return {
      chunkId: sha256Hex(JSON.stringify([doc.id, chunkIndex, textSha256])),
      documentId: doc.id,
      chunkIndex,
      startOffset: span.start,
      endOffset: span.end,
      startLine: lineNumberAt(lineStarts, span.start),
      endLine: lineNumberAt(lineStarts, endPos),
      ...(span.heading ? { heading: span.heading } : {}),
      text: chunkText,
      textSha256,
    };
  });
}

export function l2Normalize(
  vector: readonly number[] | Float32Array,
): Float32Array {
  const out = new Float32Array(vector.length);
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i]!;
    if (!Number.isFinite(v))
      throw new RangeError('embedding vector contains non-finite value');
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return out;
  for (let i = 0; i < vector.length; i++) {
    out[i] = vector[i]! / norm;
  }
  return out;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length)
    throw new RangeError(
      `embedding dimension mismatch: expected ${a.length}, got ${b.length}`,
    );
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function fnv1a32(text: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Deterministic zero-network local embedding provider using signed feature hashing over
 * NFKC-normalized Unicode tokens, words, and character trigrams.
 */
export class LocalDeterministicEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;

  constructor(dimensions = 128, model = 'circle-local-hash-v1') {
    if (!Number.isInteger(dimensions) || dimensions < 16 || dimensions > 4096)
      throw new RangeError('dimensions must be between 16 and 4096');
    this.dimensions = dimensions;
    this.model = model;
  }

  async embed(
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    signal?.throwIfAborted();
    return texts.map((text) => this.embedOne(text));
  }

  private embedOne(text: string): Float32Array {
    const vec = new Float32Array(this.dimensions);
    const normalized = text.normalize('NFKC').toLowerCase();
    const { counts } = lexicalTermFrequencies(normalized);
    for (const [token, count] of counts) {
      const weight = 1 + Math.log(count);
      const index = fnv1a32(token, 0x811c9dc5) % this.dimensions;
      const sign = (fnv1a32(token, 0x9e3779b1) & 1) === 0 ? 1 : -1;
      vec[index] = vec[index]! + sign * weight;
    }
    for (const word of normalized.match(/[\p{L}\p{N}_]{3,}/gu) ?? []) {
      const index = fnv1a32(`w:${word}`, 0x811c9dc5) % this.dimensions;
      const sign = (fnv1a32(`w:${word}`, 0x517cc1b7) & 1) === 0 ? 1 : -1;
      vec[index] = vec[index]! + sign * 1.4;
      for (let i = 0; i <= word.length - 3; i++) {
        const tri = word.slice(i, i + 3);
        const triIdx = fnv1a32(`3:${tri}`, 0x811c9dc5) % this.dimensions;
        const triSign = (fnv1a32(`3:${tri}`, 0x27d4eb2f) & 1) === 0 ? 1 : -1;
        vec[triIdx] = vec[triIdx]! + triSign * 0.5;
      }
    }
    return l2Normalize(vec);
  }
}

export interface OpenAICompatibleEmbeddingOptions {
  endpoint: string;
  model: string;
  apiKey?: string;
  dimensions?: number;
  home?: string;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

/**
 * Client-side OpenAI-compatible `/embeddings` provider. Credentials stay on the Circle client
 * or bot host; Hub never invokes embedding models.
 */
export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  private readonly endpointUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;
  private resolvedDimensions: number;

  constructor(options: OpenAICompatibleEmbeddingOptions) {
    const trimmed = options.endpoint.trim().replace(/\/+$/, '');
    if (!trimmed) throw new TypeError('embedding endpoint is required');
    this.endpointUrl = trimmed.endsWith('/embeddings')
      ? trimmed
      : `${trimmed}/embeddings`;
    this.model = options.model.trim();
    if (!this.model) throw new TypeError('embedding model is required');
    this.apiKey = options.apiKey;
    this.resolvedDimensions = options.dimensions ?? 0;
    this.dimensions = this.resolvedDimensions;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetcher = options.fetcher ?? tlsAwareFetch({ home: options.home });
  }

  async embed(
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    if (!texts.length) return [];
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
      const body: Record<string, unknown> = {
        model: this.model,
        input: [...texts],
      };
      if (this.resolvedDimensions > 0)
        body.dimensions = this.resolvedDimensions;

      const response = await this.fetcher(this.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const raw = await response.text().catch(() => '');
        const safeSnippet = raw.slice(0, 200).replace(/\s+/g, ' ').trim();
        // Never retry auth/quota failures cleanly and never echo Bearer keys.
        throw Error(
          `embedding request failed (${response.status})${safeSnippet ? `: ${safeSnippet}` : ''}`,
        );
      }
      const json = (await response.json()) as {
        data?: { index?: number; embedding?: unknown }[];
      };
      if (!Array.isArray(json.data) || json.data.length !== texts.length) {
        throw Error(
          `embedding response length mismatch: expected ${texts.length}, got ${Array.isArray(json.data) ? json.data.length : 0}`,
        );
      }
      const ordered = [...json.data].sort(
        (a, b) => (a.index ?? 0) - (b.index ?? 0),
      );
      return ordered.map((item, expectedIndex) => {
        if (item.index !== undefined && item.index !== expectedIndex) {
          throw Error(
            `embedding response index mismatch: expected ${expectedIndex}, got ${item.index}`,
          );
        }
        if (!Array.isArray(item.embedding) || !item.embedding.length) {
          throw Error('embedding response missing numeric vector');
        }
        const rawVec = item.embedding as number[];
        if (this.resolvedDimensions === 0) {
          this.resolvedDimensions = rawVec.length;
        } else if (rawVec.length !== this.resolvedDimensions) {
          throw new RangeError(
            `embedding dimension mismatch: expected ${this.resolvedDimensions}, got ${rawVec.length}`,
          );
        }
        return l2Normalize(rawVec);
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

interface IndexedChunkRecord {
  chunk: KnowledgeChunk;
  vector: Float32Array;
  counts: Map<string, number>;
  length: number;
}

export interface KnowledgeServiceIndexOptions {
  ownerId?: string;
  space?: RawKnowledgeSpaceKind;
  path?: string;
  includeSources?: boolean;
  includeMemories?: boolean;
}

function groundToReference(
  ground:
    | { source: string; parser: string; selector: string; quotation: string }
    | { reference: string; quotation: string }
    | { entry: string; quotation: string },
  quotations: ReadonlyMap<string, string>,
): RagSourceReference {
  const quotation = quotations.get(ground.quotation);
  if ('source' in ground) {
    return {
      form: 'src',
      pointer: `src:${ground.source}#${ground.selector}`,
      source: ground.source,
      parser: ground.parser,
      selector: ground.selector,
      ...(quotation !== undefined ? { quotation } : {}),
    };
  }
  if ('reference' in ground) {
    return {
      form: 'reference',
      pointer: ground.reference,
      ...(quotation !== undefined ? { quotation } : {}),
    };
  }
  return {
    form: 'entry',
    pointer: `entry:${ground.entry}`,
    ...(quotation !== undefined ? { quotation } : {}),
  };
}

/**
 * Client-side hybrid RAG index combining BM25 lexical scoring (`src/knowledge/search.ts`)
 * and vector cosine similarity with strict space/owner isolation and verbatim reference preservation.
 */
export class KnowledgeRagIndex {
  private readonly embeddings: EmbeddingProvider;
  private readonly maxChunkChars: number;
  private readonly overlapChars: number;
  private readonly defaultSpace: KnowledgeSpaceKind;
  private readonly documents = new Map<string, NormalizedRagDocument>();
  private readonly chunksByDoc = new Map<string, IndexedChunkRecord[]>();
  private expectedDimensions: number;

  constructor(
    options: {
      embeddings?: EmbeddingProvider;
      maxChunkChars?: number;
      overlapChars?: number;
      defaultSpace?: RawKnowledgeSpaceKind;
    } = {},
  ) {
    this.embeddings =
      options.embeddings ?? new LocalDeterministicEmbeddingProvider();
    this.maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
    this.overlapChars = options.overlapChars ?? DEFAULT_OVERLAP_CHARS;
    this.defaultSpace = normalizeKnowledgeSpace(
      options.defaultSpace ?? 'personal',
    );
    this.expectedDimensions = this.embeddings.dimensions;
  }

  get size(): { documents: number; chunks: number } {
    let chunks = 0;
    for (const list of this.chunksByDoc.values()) chunks += list.length;
    return { documents: this.documents.size, chunks };
  }

  async indexDocuments(
    inputs: readonly RagDocumentInput[],
    signal?: AbortSignal,
  ): Promise<{ documents: number; chunks: number }> {
    signal?.throwIfAborted();
    if (!inputs.length) return { documents: 0, chunks: 0 };
    const normalized = inputs.map((doc) => normalizeRagDocument(doc));
    const prepared = normalized.map((doc) => ({
      doc,
      chunks: chunkKnowledgeDocument(doc, {
        maxChunkChars: this.maxChunkChars,
        overlapChars: this.overlapChars,
      }),
    }));
    const textsToEmbed: string[] = [];
    for (const item of prepared) {
      for (const chunk of item.chunks) {
        const prefix = [item.doc.title, chunk.heading]
          .filter(Boolean)
          .join(' — ');
        textsToEmbed.push(prefix ? `${prefix}\n${chunk.text}` : chunk.text);
      }
    }
    const vectors = await this.embeddings.embed(textsToEmbed, signal);
    let cursor = 0;
    let totalChunks = 0;
    for (const item of prepared) {
      const records: IndexedChunkRecord[] = item.chunks.map((chunk) => {
        const vector = vectors[cursor++]!;
        if (this.expectedDimensions === 0) {
          this.expectedDimensions = vector.length;
        } else if (vector.length !== this.expectedDimensions) {
          throw new RangeError(
            `embedding dimension mismatch: expected ${this.expectedDimensions}, got ${vector.length}`,
          );
        }
        const { counts, length } = lexicalTermFrequencies(
          [item.doc.title ?? '', chunk.heading ?? '', chunk.text].join('\n'),
        );
        totalChunks++;
        return { chunk, vector, counts, length };
      });
      this.documents.set(item.doc.id, item.doc);
      this.chunksByDoc.set(item.doc.id, records);
    }
    return { documents: normalized.length, chunks: totalChunks };
  }

  removeDocument(id: string): boolean {
    const deleted = this.documents.delete(id);
    this.chunksByDoc.delete(id);
    return deleted;
  }

  clearSpace(space: RawKnowledgeSpaceKind, ownerId?: string): number {
    const target = normalizeKnowledgeSpace(space);
    let removed = 0;
    for (const [id, doc] of [...this.documents.entries()]) {
      if (doc.space !== target) continue;
      if (ownerId !== undefined && doc.ownerId !== ownerId) continue;
      this.removeDocument(id);
      removed++;
    }
    return removed;
  }

  getDocument(id: string, viewer: RagViewerContext): NormalizedRagDocument {
    const doc = this.documents.get(id);
    if (!doc) {
      throw new RagAccessError(
        'SOURCE_UNAVAILABLE',
        `knowledge document not found: ${id}`,
      );
    }
    assertDocumentReadable(doc, viewer);
    return {
      ...doc,
      references: doc.references.map(cloneReference),
    };
  }

  async search(
    options: RagSearchOptions,
    signal?: AbortSignal,
  ): Promise<{ totalMatchedChunks: number; hits: RagSearchHit[] }> {
    signal?.throwIfAborted();
    if (
      !wellFormedText(options.query) ||
      Buffer.byteLength(options.query) > 4096
    )
      throw new RangeError('knowledge query limit');
    const path = validatePath(options.path ?? '/');
    const limit = options.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError('knowledge page limit');

    const lexicalWeight = options.lexicalWeight ?? 0.45;
    const vectorWeight = options.vectorWeight ?? 0.55;
    const minScore = options.minScore ?? 0.05;

    const authorizedRecords: {
      doc: NormalizedRagDocument;
      rec: IndexedChunkRecord;
    }[] = [];
    for (const doc of this.documents.values()) {
      if (!authorizeSpaceDocument(doc, options.viewer)) continue;
      if (
        path !== '/' &&
        doc.path !== path &&
        !doc.path.startsWith(path + '/')
      ) {
        continue;
      }
      if (options.kind && doc.kind !== options.kind) continue;
      if (options.status && doc.status !== options.status) continue;
      for (const rec of this.chunksByDoc.get(doc.id) ?? []) {
        authorizedRecords.push({ doc, rec });
      }
    }
    if (!authorizedRecords.length) return { totalMatchedChunks: 0, hits: [] };

    const queryTokens = knowledgeTokens(options.query, 16_384);
    const [queryVector] = await this.embeddings.embed([options.query], signal);
    if (!queryVector) return { totalMatchedChunks: 0, hits: [] };
    if (
      this.expectedDimensions > 0 &&
      queryVector.length !== this.expectedDimensions
    ) {
      throw new RangeError(
        `embedding dimension mismatch: expected ${this.expectedDimensions}, got ${queryVector.length}`,
      );
    }

    const totalDocs = authorizedRecords.length;
    let sumLength = 0;
    const docFreqs = new Map<string, number>();
    for (const { rec } of authorizedRecords) {
      sumLength += rec.length;
      for (const term of queryTokens) {
        if (rec.counts.has(term))
          docFreqs.set(term, (docFreqs.get(term) ?? 0) + 1);
      }
    }
    const avgLen = sumLength / totalDocs;

    const scored: RagSearchHit[] = [];
    for (const { doc, rec } of authorizedRecords) {
      const rawBm25 = bm25LexicalScore(
        queryTokens,
        rec.counts,
        rec.length,
        docFreqs,
        totalDocs,
        avgLen,
      );
      const lexicalScore = normalizeBm25Score(rawBm25);
      const rawCosine = cosineSimilarity(queryVector, rec.vector);
      const vectorScore = Math.max(0, rawCosine);
      const weightSum = lexicalWeight + vectorWeight;
      const combined =
        weightSum > 0
          ? (lexicalWeight * lexicalScore + vectorWeight * vectorScore) /
            weightSum
          : 0;
      if (combined < minScore && lexicalScore === 0) continue;

      const refs = doc.references.map(cloneReference);
      const excerpt = options.stripInlineReferences
        ? stripInlineReferenceMarkers(rec.chunk.text)
        : rec.chunk.text;
      scored.push({
        chunkId: rec.chunk.chunkId,
        documentId: doc.id,
        space: doc.space,
        path: doc.path,
        ...(doc.title !== undefined ? { title: doc.title } : {}),
        ...(doc.kind !== undefined ? { kind: doc.kind } : {}),
        ...(doc.status !== undefined ? { status: doc.status } : {}),
        ...(doc.provenanceGrade !== undefined
          ? { provenanceGrade: doc.provenanceGrade }
          : {}),
        chunkIndex: rec.chunk.chunkIndex,
        startLine: rec.chunk.startLine,
        endLine: rec.chunk.endLine,
        startOffset: rec.chunk.startOffset,
        endOffset: rec.chunk.endOffset,
        textSha256: rec.chunk.textSha256,
        excerpt,
        score: Number(combined.toFixed(6)),
        lexicalScore: Number(lexicalScore.toFixed(6)),
        vectorScore: Number(vectorScore.toFixed(6)),
        references: refs,
        auditReferences: refs.map(cloneReference),
      });
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.lexicalScore - a.lexicalScore ||
        a.documentId.localeCompare(b.documentId) ||
        a.chunkIndex - b.chunkIndex,
    );
    return {
      totalMatchedChunks: scored.length,
      hits: scored.slice(0, limit),
    };
  }

  /**
   * Indexes cached entries, sources, and enabled memories from a local `KnowledgeService`
   * snapshot without mutating its store or inventing external reference strings.
   */
  async indexFromKnowledgeService(
    service: KnowledgeService,
    options: KnowledgeServiceIndexOptions = {},
    signal?: AbortSignal,
  ): Promise<{ snapshot: string | null; documents: number; chunks: number }> {
    const space = normalizeKnowledgeSpace(options.space ?? this.defaultSpace);
    const docs: RagDocumentInput[] = [];
    const snapshot = service.withStore((store) => {
      const head = store.head;
      if (!head) return null;
      const graph = store.graph(head);
      const observations = new Map(
        store.observations(head).map((row) => [row.object, row.status]),
      );
      const quotations = new Map<string, string>();
      for (const [id, object] of graph.objects) {
        if (object.kind !== 'bytes') continue;
        try {
          quotations.set(
            id,
            new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
              Buffer.from(object.body.bytes_base64, 'base64'),
            ),
          );
        } catch {
          // Non-UTF8 binary byte blocks are skipped cleanly.
        }
      }

      for (const item of graph.items) {
        if (item.heads.length !== 1) continue;
        const objectId = item.heads[0]!;
        const object = graph.objects.get(objectId);
        if (!object) continue;

        if (object.kind === 'entry_revision') {
          const path = graph.paths.get(object.body.directory_id) ?? '/';
          if (
            options.path &&
            options.path !== '/' &&
            path !== options.path &&
            !path.startsWith(options.path + '/')
          ) {
            continue;
          }
          const references = object.body.grounds.map((g) =>
            groundToReference(g, quotations),
          );
          if (!references.length) {
            references.push({
              form: 'entry',
              pointer: `entry:${item.item_id}@${computeObjectDigest(object)}`,
            });
          }
          const status =
            observations.get(objectId) === 'verified'
              ? 'verified'
              : 'unverified';
          const textParts = [
            object.body.content.statement,
            Object.keys(object.body.content.data).length
              ? JSON.stringify(object.body.content.data)
              : '',
            ...references
              .map((ref) => ref.quotation ?? '')
              .filter((q) => q.length > 0),
          ].filter(Boolean);
          docs.push({
            id: `entry:${item.item_id}`,
            space,
            ...(options.ownerId !== undefined
              ? { ownerId: options.ownerId }
              : {}),
            path,
            title: object.body.content.statement.slice(0, 120),
            text: textParts.join('\n\n'),
            kind: object.body.content.kind,
            status,
            provenanceGrade: status === 'verified' ? 'verified_entry' : 'local',
            references,
          });
        } else if (
          options.includeMemories !== false &&
          object.kind === 'memory_revision' &&
          object.body.state === 'enabled'
        ) {
          const path = graph.paths.get(object.body.directory_id) ?? '/';
          docs.push({
            id: `memory:${item.item_id}`,
            space,
            ...(options.ownerId !== undefined
              ? { ownerId: options.ownerId }
              : {}),
            path,
            title: object.body.title,
            text: `${object.body.title}\n\n${object.body.markdown}`,
            kind: 'memory',
            status: 'verified',
            provenanceGrade: 'declared_supplement',
            references: [{ form: 'entry', pointer: `memory:${item.item_id}` }],
          });
        } else if (
          options.includeSources &&
          object.kind === 'source_revision'
        ) {
          const path = graph.paths.get(object.body.directory_id) ?? '/';
          try {
            const raw = store.sourceBytes(objectId);
            const text = new TextDecoder('utf-8', {
              fatal: true,
              ignoreBOM: true,
            }).decode(raw);
            docs.push({
              id: `source:${item.item_id}`,
              space,
              ...(options.ownerId !== undefined
                ? { ownerId: options.ownerId }
                : {}),
              path,
              title: object.body.name ?? item.item_id,
              text,
              kind: 'source',
              status: 'verified',
              provenanceGrade: 'local',
              references: [{ form: 'src', pointer: `src:${objectId}` }],
            });
          } catch {
            // Non-UTF8 or oversized sources remain addressable without breaking indexing.
          }
        }
      }
      return head;
    });

    if (!snapshot) return { snapshot: null, documents: 0, chunks: 0 };
    const indexed = await this.indexDocuments(docs, signal);
    return { snapshot, ...indexed };
  }

  exportState(): RagSerializedState {
    const chunks: RagSerializedChunk[] = [];
    for (const doc of this.documents.values()) {
      for (const rec of this.chunksByDoc.get(doc.id) ?? []) {
        chunks.push({
          chunk: { ...rec.chunk },
          vector: Array.from(rec.vector),
        });
      }
    }
    return {
      schema: 'circle-knowledge-rag@1',
      model: this.embeddings.model,
      dimensions: this.expectedDimensions,
      documents: [...this.documents.values()].map((doc) => ({
        ...doc,
        references: doc.references.map(cloneReference),
      })),
      chunks,
    };
  }

  importState(state: RagSerializedState): void {
    if (state.schema !== 'circle-knowledge-rag@1')
      throw new TypeError(`unsupported RAG state schema: ${state.schema}`);
    if (
      this.expectedDimensions > 0 &&
      state.dimensions > 0 &&
      state.dimensions !== this.expectedDimensions
    ) {
      throw new RangeError(
        `embedding dimension mismatch: expected ${this.expectedDimensions}, got ${state.dimensions}`,
      );
    }
    this.documents.clear();
    this.chunksByDoc.clear();
    if (state.dimensions > 0) this.expectedDimensions = state.dimensions;

    for (const rawDoc of state.documents) {
      const doc = normalizeRagDocument(rawDoc);
      this.documents.set(doc.id, doc);
      this.chunksByDoc.set(doc.id, []);
    }
    for (const entry of state.chunks) {
      const list = this.chunksByDoc.get(entry.chunk.documentId);
      if (!list)
        throw new TypeError(
          `orphan chunk references missing document ${entry.chunk.documentId}`,
        );
      if (
        this.expectedDimensions > 0 &&
        entry.vector.length !== this.expectedDimensions
      ) {
        throw new RangeError(
          `embedding dimension mismatch: expected ${this.expectedDimensions}, got ${entry.vector.length}`,
        );
      }
      const doc = this.documents.get(entry.chunk.documentId)!;
      const vector = l2Normalize(entry.vector);
      const { counts, length } = lexicalTermFrequencies(
        [doc.title ?? '', entry.chunk.heading ?? '', entry.chunk.text].join(
          '\n',
        ),
      );
      list.push({ chunk: { ...entry.chunk }, vector, counts, length });
    }
  }
}

export function extractIndexedSyncObjectText(
  object: SyncObject,
): string | null {
  if (object.kind === 'entry_revision') return object.body.content.statement;
  if (object.kind === 'memory_revision')
    return `${object.body.title}\n\n${object.body.markdown}`;
  return null;
}
