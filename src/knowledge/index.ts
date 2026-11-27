export {
  KnowledgeStore,
  KnowledgeVersionConflict,
  type SearchHit,
  type SearchOptions,
} from './store.js';
export {
  encodeSyncObject,
  decodeSyncObject,
  computeObjectDigest,
  formatJcs,
  normalizeSyncText,
} from './canonical.js';
export { validateSync, SYNC_LIMITS, SYNC_PROTOCOL } from './protocol.js';
export {
  knowledgeTokens,
  lexicalTermFrequencies,
  bm25LexicalScore,
  normalizeBm25Score,
} from './search.js';
export {
  KnowledgeRagIndex,
  LocalDeterministicEmbeddingProvider,
  OpenAICompatibleEmbeddingProvider,
  RagAccessError,
  assertDocumentReadable,
  authorizeSpaceDocument,
  chunkKnowledgeDocument,
  cosineSimilarity,
  l2Normalize,
  normalizeKnowledgeSpace,
  stripInlineReferenceMarkers,
  type ChunkOptions,
  type EmbeddingProvider,
  type KnowledgeChunk,
  type KnowledgeSpaceKind,
  type OpenAICompatibleEmbeddingOptions,
  type RagDocumentInput,
  type RagProvenanceGrade,
  type RagReferenceForm,
  type RagSearchHit,
  type RagSearchOptions,
  type RagSerializedState,
  type RagSourceReference,
  type RagViewerContext,
  type RawKnowledgeSpaceKind,
} from './rag.js';
export {
  validateGraph,
  findLowestCommonAncestor,
  resolveEffectiveHead,
  type SnapshotGraph,
  type ValidateGraphOptions,
} from './graph.js';
export type {
  SyncObject,
  SyncItem,
  PackManifest,
  EntryContent,
  Ground,
} from './types.js';

export {
  KnowledgeService,
  type KnowledgeAccess,
  type PreparedKnowledgeChange,
} from './service.js';
export {
  verifyLocal,
  LOCAL_VERIFIER,
  WORKSPACE_VERIFIER,
  matchTextQuote,
  refineSelectorWithQuote,
  checkWorkspaceFreshness,
  type Verification,
} from './verification.js';
export {
  installPersonalPack,
  setPersonalPackEnabled,
  installedPersonalPacks,
} from './packs.js';

export { KnowledgeSync, type SyncOptions } from './sync.js';
export { SyncHttp, SyncHttpError, type SyncTransport } from './sync-http.js';
export { mergeSnapshots } from './merge.js';
export type {
  SyncState,
  SyncReceipt,
  SyncResult,
  SyncCondition,
  ModeImpact,
} from './sync-types.js';
