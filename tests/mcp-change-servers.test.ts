// Changing the MCP servers in settings.json in one step (an extension's changeMcpServers): what it added or replaced is
// connected, what it took out is closed, and the servers it left alone are not reached again.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentRuntime } from '../src/runtime.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';
import { mcpStub, type McpStub } from './mcp-stub.js';

const schema = { type: 'object', properties: {} };
const starts = (stub: McpStub) =>
  stub.requests.filter((request) => request.message?.method === 'initialize')
    .length;

async function runtimeWith(
  t: Parameters<typeof scratch>[0],
  servers: Record<string, Record<string, unknown>>,
  model = new ScriptedModel([]),
) {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  const settings = defaultSettings();
  settings.mcpServers = servers;
  saveSettings(settings, home);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      userHome: join(root, 'user'),
      settings,
      model,
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  return { runtime, home };
}

test('changing the servers connects what it added or replaced, closes what it took out, and does not reach the others', async (t) => {
  const kept = await mcpStub(t, {
    tools: [{ name: 'kept', inputSchema: schema }],
  });
  const old = await mcpStub(t, {
    tools: [{ name: 'old', inputSchema: schema }],
  });
  const fresh = await mcpStub(t, {
    tools: [{ name: 'fresh', inputSchema: schema }],
  });
  const gone = await mcpStub(t, {
    tools: [{ name: 'gone', inputSchema: schema }],
  });
  const { runtime, home } = await runtimeWith(t, {
    kept: { type: 'http', url: kept.url },
    replaced: { type: 'http', url: old.url },
    gone: { type: 'http', url: gone.url },
  });
  const names = () => runtime.harness.tools.map((tool) => tool.name);
  assert.ok(names().includes('mcp__replaced__old'));
  assert.ok(names().includes('mcp__gone__gone'));
  const keptStarts = starts(kept);

  const states = await runtime.changeMcpServers((settings) => {
    settings.mcpServers = {
      ...settings.mcpServers,
      replaced: { type: 'http', url: fresh.url },
      added: { type: 'http', url: old.url },
    };
    delete settings.mcpServers.gone;
  });
  // Where each server it added or replaced stands, in the order they were found
  assert.deepEqual(
    states.map((state) => [state.name, state.state, state.tools]),
    [
      ['replaced', 'connected', 1],
      ['added', 'connected', 1],
    ],
  );
  // Saved, connected, closed
  assert.deepEqual(Object.keys(loadSettings(home).mcpServers).sort(), [
    'added',
    'kept',
    'replaced',
  ]);
  assert.ok(names().includes('mcp__replaced__fresh'));
  assert.ok(!names().includes('mcp__replaced__old'));
  assert.ok(names().includes('mcp__added__old'));
  assert.ok(!names().includes('mcp__gone__gone'));
  assert.ok(!runtime.mcp.status.some((row) => row.name === 'gone'));
  assert.ok(names().includes('mcp__kept__kept'));
  assert.equal(
    starts(kept),
    keptStarts,
    'the server it left alone was not reached again',
  );
});

test('changing nothing reconnects nothing, and taking out a server that never connected is no failure', async (t) => {
  const stub = await mcpStub(t, {
    tools: [{ name: 'echo', inputSchema: schema }],
  });
  const { runtime, home } = await runtimeWith(t, {
    docs: { type: 'http', url: stub.url },
    // Not connected: it has no address
    idle: { type: 'http', url: '' },
  });
  const before = starts(stub);
  const file = join(home, 'settings.json');
  const bytes = readFileSync(file);
  // Writing a file puts a new one in its place: the file is the same one when nothing wrote it
  const written = statSync(file).ino;
  assert.deepEqual(await runtime.changeMcpServers(() => {}), []);
  // What is not a server is not its to change: nothing is saved for it either
  assert.deepEqual(
    await runtime.changeMcpServers((settings) => {
      settings.default_mode = 'plan';
    }),
    [],
  );
  assert.deepEqual(readFileSync(file), bytes, 'settings.json was not written');
  assert.equal(statSync(file).ino, written);
  assert.equal(starts(stub), before);
  assert.deepEqual(
    await runtime.changeMcpServers((settings) => {
      delete settings.mcpServers.idle;
    }),
    [],
  );
  assert.deepEqual(Object.keys(loadSettings(home).mcpServers), ['docs']);
  assert.equal(starts(stub), before);
  // A server that cannot be reached is told as it stands
  const states = await runtime.changeMcpServers((settings) => {
    settings.mcpServers.nobody = {
      type: 'stdio',
      command: 'synthetic-command-that-is-not-there',
    };
  });
  assert.equal(states[0]!.name, 'nobody');
  assert.equal(states[0]!.state, 'failed');
  assert.ok(states[0]!.error);
});

test('changing the servers while a turn runs is refused, and nothing is saved', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { runtime, home } = await runtimeWith(
    t,
    {},
    new ScriptedModel([
      async () => {
        await gate;
        return {
          message: {
            id: crypto.randomUUID(),
            role: 'assistant',
            content: 'done',
          },
          usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
        } as never;
      },
    ]),
  );
  const turn = runtime.harness.run('wait');
  await until(() => runtime.busy);
  let called = false;
  await assert.rejects(
    runtime.changeMcpServers((settings) => {
      called = true;
      settings.mcpServers.later = {
        type: 'http',
        url: 'http://127.0.0.1:9/mcp',
      };
    }),
    /a turn is running: nothing was saved/,
  );
  assert.equal(called, false);
  assert.ok(!Object.hasOwn(loadSettings(home).mcpServers, 'later'));
  release();
  await turn;
});
