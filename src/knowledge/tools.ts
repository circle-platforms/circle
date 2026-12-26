import type { Tool, ToolCall, Message, PreparedRun } from '../types.js';
import { loadToolPrompt } from '../system_prompt.js';
import { RecoverableToolError } from '../tool_call_compat.js';
import { KnowledgeService, type ChangeInput } from './service.js';
import {
  KnowledgeRagIndex,
  type EmbeddingProvider,
  type RagViewerContext,
} from './rag.js';
import { knowledgeAsset } from '../knowledge_assets.js';
import type { PreparedKnowledgeShare } from './sharing.js';
import { requireClean } from './verification.js';

const schema = (
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({ type: 'object', properties, required, additionalProperties: false });
const text = { type: 'string' };
const expected = {
  type: ['string', 'null'],
  description:
    'Exact local snapshot returned by search; null for an empty space.',
};
/** Reject sensitive proposals before tool calls enter durable history or event logs. No rejected input is echoed. */
export function safeKnowledgeCall(call: ToolCall): ToolCall {
  if (
    !['knowledge_write', 'memory_write', 'knowledge_share'].includes(call.name)
  )
    return call;
  try {
    const serialized = JSON.stringify(call.args);
    if (Buffer.byteLength(serialized) > 8 * 1024 * 1024)
      throw Error('knowledge change byte limit');
    requireClean(Buffer.from(serialized));
    if (Array.isArray(call.args.objects))
      for (const object of call.args.objects) {
        if (
          object?.kind === 'bytes' &&
          typeof object.body?.bytes_base64 === 'string'
        )
          requireClean(Buffer.from(object.body.bytes_base64, 'base64'));
      }
    return call;
  } catch {
    return {
      id: call.id,
      name: call.name,
      args: { rejected: true },
      argument_error: 'personal write rejected by credential or size preflight',
    };
  }
}
export interface KnowledgeToolsRagOptions {
  index?: KnowledgeRagIndex;
  embeddings?: EmbeddingProvider;
  viewer?: RagViewerContext;
}

export function knowledgeTools(
  service: KnowledgeService,
  prepareShare?: (
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<PreparedKnowledgeShare>,
  ragOptions?: KnowledgeToolsRagOptions,
): Tool[] {
  let cachedRagSnapshot: string | null | undefined;
  const ragIndex =
    ragOptions?.index ??
    new KnowledgeRagIndex({
      embeddings: ragOptions?.embeddings,
      defaultSpace: 'personal',
    });
  const make = (
    name: string,
    effect: Tool['effect'],
    parameters: Record<string, unknown>,
    run: Tool['run'],
  ): Tool => ({
    name,
    effect,
    parameters,
    description: loadToolPrompt(name),
    variables: false,
    subagents: effect === 'read',
    run,
  });
  const search = make(
    'knowledge_search',
    'read',
    schema(
      {
        query: text,
        path: {
          type: 'string',
          pattern: '^/',
          description:
            "Logical folder path inside local personal knowledge, not a path on disk; defaults to '/' and must start with '/'.",
          examples: ['/', '/notes'],
        },
        kind: text,
        status: { type: 'string', enum: ['verified', 'unverified'] },
        mode: { type: 'string', enum: ['exact', 'hybrid', 'vector'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: text,
      },
      ['query'],
    ),
    async (args, context) => {
      try {
        const mode = typeof args.mode === 'string' ? args.mode : 'exact';
        if (mode === 'hybrid' || mode === 'vector') {
          if (service.access().locked)
            throw Error(
              'locked tasks require an explicit immutable address; search cannot supply task inputs',
            );
          const currentHead = service.withStore((store) => store.head);
          if (currentHead === null) {
            return JSON.stringify({
              snapshot: null,
              mode,
              items: [],
              chunks: [],
              next: null,
              note: 'Local personal knowledge space is empty (no commits yet). Do not retry knowledge_search for files in the workspace or elsewhere on disk; use read_file, glob, grep or the MCP tools available instead.',
            });
          }
          if (!ragOptions?.index && cachedRagSnapshot !== currentHead) {
            ragIndex.clearSpace('personal');
            await ragIndex.indexFromKnowledgeService(
              service,
              {
                ownerId: ragOptions?.viewer?.ownerId,
                space: 'personal',
                includeSources: true,
                includeMemories: true,
              },
              context?.signal,
            );
            cachedRagSnapshot = currentHead;
          }
          const viewer: RagViewerContext = ragOptions?.viewer ?? {
            spaces: ['personal'],
          };
          const ragResult = await ragIndex.search(
            {
              query: String(args.query),
              viewer,
              path: typeof args.path === 'string' ? args.path : '/',
              kind: typeof args.kind === 'string' ? args.kind : undefined,
              status:
                args.status === 'verified' || args.status === 'unverified'
                  ? args.status
                  : undefined,
              limit: typeof args.limit === 'number' ? args.limit : undefined,
              ...(mode === 'vector'
                ? { lexicalWeight: 0, vectorWeight: 1 }
                : {}),
            },
            context?.signal,
          );
          return JSON.stringify({
            snapshot: currentHead,
            mode,
            items: ragResult.hits.map((hit) => ({
              itemId: hit.documentId,
              chunkId: hit.chunkId,
              path: hit.path,
              kind: hit.kind ?? 'entry',
              status: hit.status ?? 'unverified',
              statement: hit.title ?? hit.excerpt,
              excerpt: hit.excerpt,
              score: hit.score,
              references: hit.references,
            })),
            chunks: ragResult.hits,
            next: null,
          });
        }
        const result = service.search(String(args.query), args);
        return JSON.stringify(
          result.snapshot === null
            ? {
                ...result,
                note: 'Local personal knowledge space is empty (no commits yet). Do not retry knowledge_search for files in the workspace or elsewhere on disk; use read_file, glob, grep or the MCP tools available instead.',
              }
            : result,
        );
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError)
          throw new RecoverableToolError(
            `${error.message}; pass a '/' logical path inside local personal knowledge (for example '/')`,
          );
        throw error;
      }
    },
  );
  const read = make(
    'knowledge_read',
    'read',
    schema(
      {
        snapshot: text,
        object: text,
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 16000 },
      },
      ['object'],
    ),
    async (args, context) => {
      if (args.object === 'schema') {
        const offset = Number(args.offset ?? 0),
          limit = Number(args.limit ?? 8000);
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 16000
        )
          throw Error('invalid schema read window');
        const text = JSON.stringify(
          knowledgeAsset('personal-sync-object.v1.schema.json'),
        );
        return JSON.stringify({
          schema: 'personal-sync-object@1',
          text: text.slice(offset, offset + limit),
          next: offset + limit < text.length ? offset + limit : null,
        });
      }
      return JSON.stringify(
        service.read(
          String(args.snapshot),
          String(args.object),
          args.offset as number | undefined,
          args.limit as number | undefined,
          context.shown,
        ),
      );
    },
  );
  const write = make(
    'knowledge_write',
    'write',
    schema(
      {
        expected_head: expected,
        objects: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          items: { type: 'object' },
        },
      },
      ['expected_head', 'objects'],
    ),
    async () => {
      throw Error('personal writes require a prepared person approval');
    },
  );
  const memory = make(
    'memory_write',
    'write',
    schema(
      {
        expected_head: expected,
        item_id: text,
        directory_id: text,
        title: text,
        markdown: text,
        state: { type: 'string', enum: ['enabled', 'disabled'] },
        delete: { type: 'boolean' },
      },
      ['expected_head'],
    ),
    write.run,
  );
  for (const tool of [write, memory]) {
    tool.personApproval = true;
    tool.privacy = (call) => {
      const safe = safeKnowledgeCall(call);
      if (safe.argument_error) return safe;
      try {
        if (tool === write)
          service.prepare(call.args as unknown as ChangeInput);
        else
          service.prepareMemory(
            call.args as unknown as Parameters<
              KnowledgeService['prepareMemory']
            >[0],
          );
        return call;
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        const safeReason =
          /^(credential rejected:|credential scan incomplete|memory (document|space)|knowledge (change|version)|locked tasks|revision must|identity kind)/.test(
            reason,
          )
            ? reason
            : 'invalid personal revision; read the current version and check its references';
        return {
          id: call.id,
          name: call.name,
          args: { rejected: true },
          argument_error: 'personal write rejected: ' + safeReason,
        };
      }
    };
    tool.prepare = async (args) => {
      const safe = safeKnowledgeCall({ id: '', name: tool.name, args });
      if (safe.argument_error) throw Error(safe.argument_error);
      const prepared =
        tool === write
          ? service.prepare(args as unknown as ChangeInput)
          : service.prepareMemory(
              args as unknown as Parameters<
                KnowledgeService['prepareMemory']
              >[0],
            );
      const run: PreparedRun = async (_args, context) =>
        JSON.stringify({
          snapshot: prepared.commit(context.signal),
          scope: 'local',
          server_verified: false,
        });
      run.shown = { change: prepared.preview };
      return run;
    };
  }
  const share = make(
    'knowledge_share',
    'write',
    schema({ snapshot: text, object: text, team_path: text }, [
      'snapshot',
      'object',
    ]),
    async () =>
      JSON.stringify({
        available: false,
        reason:
          'Sharing requires the synced mode with a knowledge sync server and its confirmed entry mapping. Open knowledge sync settings to switch mode. No sync mode was changed; nothing was uploaded.',
      }),
  );
  if (prepareShare) {
    share.personApproval = true;
    share.privacy = safeKnowledgeCall;
    share.prepare = async (args, context) => {
      const prepared = await prepareShare(args, context.signal);
      const run: PreparedRun = async () => JSON.stringify(await prepared.run());
      run.shown = {
        action: 'share to team',
        title: prepared.title,
        replaces: prepared.replaces,
      };
      return run;
    };
    share.run = async () => {
      throw Error('sharing requires a prepared person approval');
    };
  } else share.approval = false;
  return [search, read, write, memory, share];
}

/**
 * Without a local knowledge store, only the address/schema reader is listed; the others
 * join once a knowledge tool has been called. With the store enabled all are listed from
 * the first request. What the person happens to type never decides it.
 */
export const deferredKnowledgeTool = (tool: Pick<Tool, 'name'>): boolean =>
  [
    'knowledge_search',
    'knowledge_write',
    'memory_write',
    'knowledge_share',
  ].includes(tool.name);
export function knowledgeToolsWanted(messages: readonly Message[]): boolean {
  return messages.some((message) =>
    message.tool_calls?.some(
      (call) =>
        call.name.startsWith('knowledge_') || call.name === 'memory_write',
    ),
  );
}
