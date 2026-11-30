import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RemoteBot, type RemoteModel } from '../src/remote_bot.js';
import { ownerHashHex } from '../src/remote_bot_runtime.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message } from '../src/types.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synth-workspace-secret',
};

async function waitUntil(fn: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise<void>((ok) => setImmediate(ok));
  }
}

// The host is the Hub's machine, macOS or Linux
const windows = {
  skip: process.platform === 'win32' && 'the bot host does not run on Windows',
};

test(
  'S16-6/S17-1/S17-6/S17-7: workspace runtime isolates per-member workspaces, delegates member MCP identity, and serves verified deliverables',
  windows,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'bot-ws-runtime-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const seenMcpAuth: string[] = [];
    const mcpServer = createServer(async (req, res) => {
      seenMcpAuth.push(req.headers.authorization ?? '');
      let raw = '';
      for await (const c of req) raw += c;
      const msg = JSON.parse(raw) as { id?: unknown; method?: string };
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'plm-stub', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                {
                  name: 'read_plm',
                  description: 'Read PLM item using member identity',
                  inputSchema: { type: 'object', properties: {} },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === 'tools/call') {
        const auth = req.headers.authorization ?? '';
        const allowed = auth === 'Bearer alice-mcp-token';
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: allowed
              ? {
                  content: [{ type: 'text', text: 'PLM-CASE-901' }],
                  isError: false,
                }
              : {
                  content: [{ type: 'text', text: 'SOURCE_NOT_PERMITTED' }],
                  isError: true,
                },
          }),
        );
        return;
      }
      res.writeHead(204).end();
    });
    await new Promise<void>((ok) => mcpServer.listen(0, '127.0.0.1', ok));
    t.after(async () => {
      mcpServer.closeAllConnections();
      await new Promise<void>((ok) => mcpServer.close(() => ok()));
    });
    const mcpPort = (mcpServer.address() as { port: number }).port;

    const model = new ScriptedModel([
      {
        message: {
          id: 'tc-1',
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-write',
              name: 'write_file',
              args: {
                file_path: 'deliverables/cases.csv',
                content: 'id,title\n1,BGP check\n',
              },
            },
          ],
        },
      },
      {
        message: {
          id: 'tc-2',
          role: 'assistant',
          content: 'compiled deliverables/cases.csv cleanly',
        },
      },
    ]);

    const host = new RemoteBot(home, undefined, {
      workspaceRuntime: true,
      runtimeModel: model,
      resolveMemberMcp: (owner) => ({
        plm: {
          url: `http://127.0.0.1:${mcpPort}/mcp`,
          token: `${owner}-mcp-token`,
        },
      }),
    });
    t.after(() => host.close());

    const aliceUpload = Buffer.from('alice-map-content', 'utf8');
    const aliceUploadSha = createHash('sha256')
      .update(aliceUpload)
      .digest('hex');
    const aliceFilesDir = join(home, 'files', ownerHashHex('alice'));
    mkdirSync(aliceFilesDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(aliceFilesDir, aliceUploadSha), aliceUpload);

    const aliceConv = (
      host.run('alice', { action: 'discover' }) as {
        current: string;
      }
    ).current;
    const bobConv = (
      host.run('bob', { action: 'discover' }) as {
        current: string;
      }
    ).current;
    assert.notEqual(host.workspaceOf('alice'), host.workspaceOf('bob'));

    host.run(
      'alice',
      {
        action: 'send',
        conversation: aliceConv,
        request: randomUUID(),
        text: 'compile from map',
        files: [
          {
            name: 'lab-map.txt',
            size: aliceUpload.length,
            sha256: aliceUploadSha,
          },
        ],
      },
      config,
    );

    await waitUntil(() => {
      const hist = host.run('alice', {
        action: 'history',
        conversation: aliceConv,
        after: 0,
      });
      return !hist.active && hist.events.some((e) => e.role === 'assistant');
    }, 8000);

    const aliceHist = host.run('alice', {
      action: 'history',
      conversation: aliceConv,
      after: 0,
    });
    assert.match(
      aliceHist.events.find((e) => e.role === 'assistant')?.text ?? '',
      /compiled deliverables\/cases\.csv/,
    );
    assert.ok(seenMcpAuth.includes('Bearer alice-mcp-token'));
    assert.ok(!seenMcpAuth.includes('Bearer bob-mcp-token'));

    // Materialized upload exists inside alice's workspace/uploads, never bob's.
    const aliceList = host.run('alice', {
      action: 'deliverables',
      conversation: aliceConv,
    });
    assert.equal(aliceList.deliverables.length, 1);
    const artifact = aliceList.deliverables[0]!;
    assert.equal(artifact.name, 'cases.csv');

    const downloaded = host.run('alice', {
      action: 'read_deliverable',
      sha256: artifact.sha256,
    });
    assert.equal(
      Buffer.from(downloaded.contentBase64, 'base64').toString('utf8'),
      'id,title\n1,BGP check\n',
    );

    // Bob cannot list or download Alice's deliverables.
    assert.equal(
      host.run('bob', { action: 'deliverables' }).deliverables.length,
      0,
    );
    assert.throws(
      () =>
        host.run('bob', {
          action: 'read_deliverable',
          sha256: artifact.sha256,
        }),
      /deliverable not found/,
    );
    assert.throws(
      () =>
        host.run('bob', {
          action: 'deliverables',
          conversation: aliceConv,
        }),
      /conversation not found/,
    );
  },
);

test(
  'S17-3/S17-5: manual mode persists interactive approval across computers and stop discloses step progress',
  windows,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'bot-approval-step-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const midGate = deferred();
    const midStarted = deferred();
    const host = new RemoteBot(
      home,
      async (_home, _config, messages, signal, token, _test, stepControl) => {
        const prompt = (messages as Message[]).at(-1)!.content;
        if (prompt === 'run manual workflow') {
          stepControl!.reportStep('reading mindmap', []);
          const decision = await stepControl!.requestApproval(
            'execute',
            'run verification script',
            { command: 'check-device' },
          );
          stepControl!.reportStep('compiling', ['reading mindmap']);
          return `approval outcome: ${decision}`;
        }
        stepControl!.reportStep('step 2: device check', ['step 1: parse map']);
        token('partial compile output');
        midStarted.resolve();
        await Promise.race([
          midGate.promise,
          new Promise<void>((ok) =>
            signal.addEventListener('abort', () => ok(), { once: true }),
          ),
        ]);
        signal.throwIfAborted();
        return 'done';
      },
    );
    t.after(async () => {
      midGate.resolve();
      await host.close();
    });

    const { current } = host.run('member', { action: 'discover' }) as {
      current: string;
    };
    assert.deepEqual(
      host.run('member', {
        action: 'set_mode',
        conversation: current,
        mode: 'manual',
      }),
      { conversation: current, mode: 'manual' },
    );

    host.run(
      'member',
      {
        action: 'send',
        conversation: current,
        request: randomUUID(),
        text: 'run manual workflow',
      },
      config,
    );

    await waitUntil(() => {
      const h = host.run('member', {
        action: 'history',
        conversation: current,
        after: 0,
      });
      return h.approvals.some((a) => a.status === 'pending');
    });

    const pendingHist = host.run('member', {
      action: 'history',
      conversation: current,
      after: 0,
    });
    assert.equal(pendingHist.mode, 'manual');
    const pending = pendingHist.approvals.find((a) => a.status === 'pending')!;
    assert.equal(pending.toolName, 'execute');

    // Another member cannot approve it.
    assert.throws(
      () =>
        host.run('other', {
          action: 'approve',
          conversation: current,
          approval_id: pending.id,
          decision: 'approve',
        }),
      /conversation not found/,
    );

    // Member approves from any computer and run finishes.
    host.run('member', {
      action: 'approve',
      conversation: current,
      approval_id: pending.id,
      decision: 'approve',
    });
    await waitUntil(() => {
      const h = host.run('member', {
        action: 'history',
        conversation: current,
        after: 0,
      });
      return !h.active && h.events.some((e) => e.role === 'assistant');
    });
    const afterApprove = host.run('member', {
      action: 'history',
      conversation: current,
      after: 0,
    });
    assert.match(
      afterApprove.events.find((e) => e.role === 'assistant')?.text ?? '',
      /approval outcome: approve/,
    );

    // Step progress stop test: stop returns activeStep + completedSteps and writes notice with progress.
    const stopReq = randomUUID();
    host.run(
      'member',
      {
        action: 'send',
        conversation: current,
        request: stopReq,
        text: 'long compile',
      },
      config,
    );
    await midStarted.promise;
    const stopRes = host.run('member', {
      action: 'stop',
      conversation: current,
      request: stopReq,
    });
    assert.equal(stopRes.stopping, true);
    assert.equal(stopRes.activeStep, 'step 2: device check');
    assert.deepEqual(stopRes.completedSteps, ['step 1: parse map']);

    await waitUntil(() => {
      const h = host.run('member', {
        action: 'history',
        conversation: current,
        after: 0,
      });
      return !h.active && h.events.some((e) => e.code === 'reply_stopped');
    });
    const stoppedHist = host.run('member', {
      action: 'history',
      conversation: current,
      after: 0,
    });
    const stopNotice = stoppedHist.events.findLast(
      (e) => e.code === 'reply_stopped',
    )!;
    assert.match(stopNotice.text, /step 2: device check/);
    assert.match(stopNotice.text, /step 1: parse map/);
  },
);

test(
  'S17-9: maxConcurrentRuns queues jobs FIFO with isolated queue_position per member',
  windows,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'bot-queue-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const firstGate = deferred();
    const firstStarted = deferred();
    const finishedOrder: string[] = [];

    const host = new RemoteBot(
      home,
      async (_home, _config, messages) => {
        const text = (messages as Message[]).at(-1)!.content;
        if (text === 'job-alice') {
          firstStarted.resolve();
          await firstGate.promise;
        }
        finishedOrder.push(text);
        return `done ${text}`;
      },
      { maxConcurrentRuns: 1 },
    );
    t.after(async () => {
      firstGate.resolve();
      await host.close();
    });

    const cAlice = (
      host.run('alice', { action: 'discover' }) as {
        current: string;
      }
    ).current;
    const cBob = (
      host.run('bob', { action: 'discover' }) as {
        current: string;
      }
    ).current;
    const cCarol = (
      host.run('carol', { action: 'discover' }) as {
        current: string;
      }
    ).current;

    host.run(
      'alice',
      {
        action: 'send',
        conversation: cAlice,
        request: randomUUID(),
        text: 'job-alice',
      },
      config,
    );
    await firstStarted.promise;

    const bobSend = host.run(
      'bob',
      {
        action: 'send',
        conversation: cBob,
        request: randomUUID(),
        text: 'job-bob',
      },
      config,
    );
    const carolSend = host.run(
      'carol',
      {
        action: 'send',
        conversation: cCarol,
        request: randomUUID(),
        text: 'job-carol',
      },
      config,
    );

    assert.equal(bobSend.queued, true);
    assert.equal(bobSend.queue_position, 1);
    assert.equal(carolSend.queued, true);
    assert.equal(carolSend.queue_position, 2);

    const carolHist = host.run('carol', {
      action: 'history',
      conversation: cCarol,
      after: 0,
    });
    assert.equal(carolHist.queued.length, 1);
    assert.equal(carolHist.queued[0]!.queue_position, 2);
    assert.doesNotMatch(JSON.stringify(carolHist), /alice|bob/i);

    firstGate.resolve();
    await waitUntil(() => finishedOrder.length === 3);
    assert.deepEqual(finishedOrder, ['job-alice', 'job-bob', 'job-carol']);
  },
);
