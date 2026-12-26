import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { computeObjectDigest } from '../src/knowledge/canonical.js';
import {
  KnowledgeRagIndex,
  LocalDeterministicEmbeddingProvider,
  OpenAICompatibleEmbeddingProvider,
  RagAccessError,
  chunkKnowledgeDocument,
  normalizeKnowledgeSpace,
  stripInlineReferenceMarkers,
} from '../src/knowledge/rag.js';
import {
  KnowledgeService,
  chunkSourceBytes,
} from '../src/knowledge/service.js';
import { knowledgeTools } from '../src/knowledge/tools.js';

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'circle-rag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('chunkKnowledgeDocument splits deterministically with headings, overlaps, and line spans', () => {
  const text = [
    '# BGP 基本配置',
    '',
    '第一段说明 AS 号与对等体建立流程，确保 TCP 179 端口可达。',
    '',
    '## 路由策略',
    '',
    '第二段说明 export-policy 与 import-policy 的过滤顺序，防止默认路由泄露到外部对等体。',
    '',
    '第三段补充 keepalive 与 hold-time 计时器参数建议值。',
  ].join('\n');

  const first = chunkKnowledgeDocument(
    { id: 'doc-1', text, title: 'BGP 手册' },
    { maxChunkChars: 90, overlapChars: 24 },
  );
  const second = chunkKnowledgeDocument(
    { id: 'doc-1', text, title: 'BGP 手册' },
    { maxChunkChars: 90, overlapChars: 24 },
  );

  assert.deepEqual(first, second);
  assert.ok(first.length >= 2);
  assert.equal(first[0]!.startOffset, 0);
  assert.equal(first[0]!.startLine, 1);
  assert.equal(first.at(-1)!.endOffset, text.length);
  for (let i = 0; i < first.length; i++) {
    const chunk = first[i]!;
    assert.equal(chunk.chunkIndex, i);
    assert.equal(text.slice(chunk.startOffset, chunk.endOffset), chunk.text);
    assert.ok(chunk.startLine >= 1 && chunk.endLine >= chunk.startLine);
    assert.match(chunk.textSha256, /^[0-9a-f]{64}$/);
  }
  assert.ok(first.some((chunk) => chunk.heading === '路由策略'));

  assert.throws(
    () => chunkKnowledgeDocument({ id: 'doc-1', text }, { maxChunkChars: 16 }),
    RangeError,
  );
  assert.throws(
    () =>
      chunkKnowledgeDocument(
        { id: 'doc-1', text },
        { maxChunkChars: 64, overlapChars: 64 },
      ),
    RangeError,
  );
});

test('KnowledgeRagIndex enforces strict space, owner, and product/version boundaries', async () => {
  const index = new KnowledgeRagIndex({
    embeddings: new LocalDeterministicEmbeddingProvider(64),
  });
  await index.indexDocuments([
    {
      id: 'alice-note',
      space: 'personal',
      ownerId: 'user-alice',
      path: '/notes',
      title: 'Alice BFD notes',
      text: 'BFD echo interval set to 50ms for fast failover in lab.',
      references: [{ form: 'src', pointer: 'src:alice-obj#l/1' }],
    },
    {
      id: 'bob-note',
      space: 'personal',
      ownerId: 'user-bob',
      path: '/notes',
      title: 'Bob secret topology',
      text: 'BFD echo interval confidential parameter bob-only-token.',
      references: [{ form: 'src', pointer: 'src:bob-obj#l/1' }],
    },
    {
      id: 'shared-guide',
      space: 'team',
      path: '/guides',
      title: '公共空间排查指南',
      text: 'BFD state Down troubleshoot link flap and peer authentication.',
      references: [
        { form: 'tree', pointer: 'tree:public-v1/bfd/troubleshoot' },
      ],
    },
    {
      id: 'prod-v2',
      space: 'product',
      productLine: 'router-x',
      version: '2.0',
      path: '/commands',
      title: 'Router-X v2 BFD command',
      text: 'set protocols bfd detect-multiplier 3 interface eth0',
      references: [{ form: 'rec', pointer: 'rec:cmd-v2-bfd' }],
    },
    {
      id: 'prod-v1',
      space: 'product',
      productLine: 'router-x',
      version: '1.0',
      path: '/commands',
      title: 'Router-X v1 legacy BFD command',
      text: 'set protocols bfd legacy-multiplier 5',
      references: [{ form: 'rec', pointer: 'rec:cmd-v1-bfd' }],
    },
  ]);

  assert.equal(normalizeKnowledgeSpace('team'), 'public');

  const aliceSearch = await index.search({
    query: 'BFD echo interval confidential bob-only-token',
    viewer: { ownerId: 'user-alice', spaces: ['personal', 'public'] },
  });
  const aliceIds = aliceSearch.hits.map((h) => h.documentId);
  assert.ok(!aliceIds.includes('bob-note'));
  assert.ok(!aliceIds.includes('prod-v2'));
  assert.ok(aliceIds.includes('alice-note'));
  assert.ok(aliceIds.includes('shared-guide'));

  assert.throws(
    () =>
      index.getDocument('bob-note', {
        ownerId: 'user-alice',
        spaces: ['personal'],
      }),
    (err: unknown) =>
      err instanceof RagAccessError && err.code === 'SOURCE_UNAVAILABLE',
  );

  assert.throws(
    () =>
      index.getDocument('shared-guide', {
        ownerId: 'user-alice',
        spaces: ['personal'],
      }),
    (err: unknown) =>
      err instanceof RagAccessError && err.code === 'SOURCE_NOT_PERMITTED',
  );

  const productSearch = await index.search({
    query: 'set protocols bfd multiplier',
    viewer: {
      spaces: ['product'],
      productLine: 'router-x',
      version: '2.0',
    },
  });
  assert.deepEqual(
    productSearch.hits.map((h) => h.documentId),
    ['prod-v2'],
  );
});

test('KnowledgeRagIndex preserves verbatim reference pointers and supports presentation stripping', async () => {
  const index = new KnowledgeRagIndex();
  const pointer = 'src:8f4e2a1c9b#sec/2/p/3?rev=12';
  await index.indexDocuments([
    {
      id: 'manual-1',
      space: 'public',
      path: '/manuals/ospf',
      title: 'OSPF Area Config',
      text: 'Configure stub area no-summary [src:8f4e2a1c9b#sec/2/p/3?rev=12] before redistribution.',
      status: 'verified',
      provenanceGrade: 'verified_entry',
      references: [
        {
          form: 'src',
          pointer,
          source: '8f4e2a1c9b',
          parser: 'markdown@1',
          selector: 'sec/2/p/3',
          quotation: 'area 0 stub no-summary',
        },
        {
          form: 'node',
          pointer: 'node:ospf-area-stub',
        },
      ],
    },
  ]);

  const result = await index.search({
    query: 'stub area no-summary',
    viewer: { spaces: ['public'] },
    stripInlineReferences: true,
  });
  assert.equal(result.hits.length, 1);
  const hit = result.hits[0]!;
  assert.equal(
    hit.excerpt,
    'Configure stub area no-summary before redistribution.',
  );
  assert.equal(hit.references[0]!.pointer, pointer);
  assert.equal(hit.references[1]!.pointer, 'node:ospf-area-stub');
  assert.equal(hit.auditReferences[0]!.quotation, 'area 0 stub no-summary');

  hit.references[0]!.pointer = 'mutated-by-caller';
  const fresh = await index.search({
    query: 'stub area no-summary',
    viewer: { spaces: ['public'] },
  });
  assert.equal(fresh.hits[0]!.references[0]!.pointer, pointer);
  assert.equal(
    stripInlineReferenceMarkers('alpha [tree:x/y] beta [rec:z].'),
    'alpha beta.',
  );
});

test('OpenAICompatibleEmbeddingProvider handles out-of-order vectors and fails cleanly on auth or dimension drift', async (t) => {
  let requests = 0;
  let seenAuth = '';
  let mode: 'ok' | 'bad-dim' | '401' = 'ok';
  const server = createServer(async (req, res) => {
    requests++;
    seenAuth = req.headers.authorization ?? '';
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { input: string[] };
    if (mode === '401') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    const padZeros = new Array(13).fill(0);
    const vectors = body.input.map((text, idx) => ({
      index: idx,
      embedding:
        mode === 'bad-dim'
          ? [1, 0]
          : text.includes('vlan')
            ? [0.9, 0.1, 0, ...padZeros]
            : [0, 0.1, 0.9, ...padZeros],
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [...vectors].reverse() }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  const provider = new OpenAICompatibleEmbeddingProvider({
    endpoint: `http://127.0.0.1:${port}/v1/`,
    apiKey: 'secret-emb-key',
    model: 'text-embedding-synth',
    dimensions: 16,
  });

  const index = new KnowledgeRagIndex({ embeddings: provider });
  await index.indexDocuments([
    {
      id: 'd-vlan',
      space: 'public',
      path: '/l2',
      text: 'vlan trunk allowed list configuration',
      references: [{ form: 'rec', pointer: 'rec:vlan-1' }],
    },
    {
      id: 'd-bgp',
      space: 'public',
      path: '/l3',
      text: 'bgp autonomous system peer',
      references: [{ form: 'rec', pointer: 'rec:bgp-1' }],
    },
  ]);
  assert.equal(seenAuth, 'Bearer secret-emb-key');

  const hit = await index.search({
    query: 'vlan trunk',
    viewer: { spaces: ['public'] },
  });
  assert.equal(hit.hits[0]!.documentId, 'd-vlan');

  const snapshot = index.exportState();
  const restored = new KnowledgeRagIndex({
    embeddings: new LocalDeterministicEmbeddingProvider(16),
  });
  restored.importState(snapshot);
  assert.deepEqual(restored.size, { documents: 2, chunks: 2 });

  const wrongDimIndex = new KnowledgeRagIndex({
    embeddings: new LocalDeterministicEmbeddingProvider(64),
  });
  assert.throws(() => wrongDimIndex.importState(snapshot), RangeError);

  mode = 'bad-dim';
  await assert.rejects(
    index.indexDocuments([
      { id: 'd-err', space: 'public', path: '/err', text: 'bad dims' },
    ]),
    /dimension mismatch/i,
  );

  mode = '401';
  const before = requests;
  await assert.rejects(
    provider.embed(['should not retry']),
    (err: unknown) =>
      err instanceof Error &&
      /401/.test(err.message) &&
      !err.message.includes('secret-emb-key'),
  );
  assert.equal(requests, before + 1);
});

test('knowledgeTools hybrid mode queries committed KnowledgeService entries with verbatim grounds', async (t) => {
  const root = scratch(t);
  let locked = false;
  const service = new KnowledgeService(join(root, 'home'), () => ({ locked }));
  const tools = knowledgeTools(service);
  const searchTool = tools.find((entry) => entry.name === 'knowledge_search')!;

  const empty = JSON.parse(
    await searchTool.run(
      { query: 'qos', mode: 'hybrid', path: '/' },
      { signal: new AbortController().signal, sessionId: 'rag-test' },
    ),
  );
  assert.equal(empty.snapshot, null);
  assert.deepEqual(empty.items, []);

  const dirId = randomUUID();
  const srcItemId = randomUUID();
  const entryItemId = randomUUID();
  const dirObj = {
    schema: 'personal-sync-object@1',
    kind: 'directory_revision',
    body: {
      item_id: dirId,
      parents: [],
      parent_directory: null,
      name: '',
    },
  };
  const docRaw = Buffer.from(
    'QoS scheduling uses priority queuing for voice traffic.\nStrict queue drains before WRR.\n',
    'utf8',
  );
  const { chunks, rawSha256, size } = chunkSourceBytes(docRaw);
  const srcObj = {
    schema: 'personal-sync-object@1',
    kind: 'source_revision',
    body: {
      item_id: srcItemId,
      parents: [],
      directory_id: dirId,
      name: 'qos.txt',
      media_type: 'text/plain; charset=utf-8',
      raw_sha256: rawSha256,
      size,
      chunks: chunks.map((c) => c.id),
    },
  };
  const srcDigest = computeObjectDigest(srcObj);
  const quoteObj = {
    schema: 'personal-sync-object@1',
    kind: 'bytes',
    body: {
      bytes_base64: Buffer.from(
        'Strict queue drains before WRR.',
        'utf8',
      ).toString('base64'),
    },
  };
  const quoteDigest = computeObjectDigest(quoteObj);
  const entryObj = {
    schema: 'personal-sync-object@1',
    kind: 'entry_revision',
    body: {
      item_id: entryItemId,
      parents: [],
      directory_id: dirId,
      content: {
        kind: 'observation',
        statement:
          'QoS strict priority queue drains before weighted round robin',
        data: { queue: 'SP', fallback: 'WRR' },
        applicability: null,
      },
      grounds: [
        {
          source: srcDigest,
          parser: 'text@1',
          selector: 'l/2',
          quotation: quoteDigest,
        },
      ],
    },
  };
  const prepared = service.prepare({
    expected_head: null,
    objects: [
      dirObj,
      ...chunks.map((c) => c.object),
      srcObj,
      quoteObj,
      entryObj,
    ],
  });
  const head = prepared.commit(new AbortController().signal);

  const hybridRes = JSON.parse(
    await searchTool.run(
      { query: 'weighted round robin voice', mode: 'hybrid', path: '/' },
      { signal: new AbortController().signal, sessionId: 'rag-test' },
    ),
  );
  assert.equal(hybridRes.snapshot, head);
  assert.equal(hybridRes.mode, 'hybrid');
  assert.ok(hybridRes.items.length >= 1);
  const entryHit = hybridRes.items.find(
    (item: { itemId: string }) => item.itemId === `entry:${entryItemId}`,
  );
  assert.ok(entryHit);
  assert.equal(entryHit.references[0].pointer, `src:${srcDigest}#l/2`);

  // An entry read in parts, as `next` says, has no part of a value on either side of the cut
  const readTool = tools.find((entry) => entry.name === 'knowledge_read')!;
  const value = 'weighted round robin';
  const object = computeObjectDigest(entryObj);
  const readPart = async (
    offset: number,
    limit: number,
    shown = (text: string) => text.replaceAll(value, '%WORDS%'),
  ) =>
    JSON.parse(
      await readTool.run(
        { snapshot: head, object, offset, limit },
        { signal: new AbortController().signal, sessionId: 'rag-test', shown },
      ),
    ) as { text: string; next: number | null };
  const whole = await readPart(0, 8000, (text) => text);
  const inside = whole.text.indexOf(value) + 8;
  const first = await readPart(0, inside);
  const second = await readPart(first.next!, 8000);
  assert.equal(first.next, inside);
  assert.match(first.text, /drains before %WORDS%$/);
  assert.equal(second.next, null);
  assert.doesNotMatch(first.text + second.text, /weighted|robin/);

  locked = true;
  await assert.rejects(
    searchTool.run(
      { query: 'qos', mode: 'hybrid', path: '/' },
      { signal: new AbortController().signal, sessionId: 'rag-test' },
    ),
    /locked tasks require/,
  );
});
