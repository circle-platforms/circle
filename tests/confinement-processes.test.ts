// Every way a bot starts a process, run through the confinement of a member on a system that confines: what he may do
// there, and what the operating system refuses, are the same whichever way the process was started. The last test in
// the file is the other side: where the system does not confine, none of them starts anything.
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ConfinementUnavailable } from '../src/confinement.js';
import { HookRunner, loadHooks } from '../src/hooks.js';
import { JobRegistry } from '../src/jobs.js';
import { LspClient } from '../src/lsp_tool.js';
import { runHeadersHelper } from '../src/mcp_headers_helper.js';
import { packTool } from '../src/pack_tools.js';
import { AgentRuntime } from '../src/runtime.js';
import { Sandbox } from '../src/sandbox.js';
import { runScript } from '../src/script_runs.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message } from '../src/types.js';
import {
  assertHeld,
  confinementOrSkip,
  confinementScene,
  PROBE,
  type ConfinementScene,
  type ProbeResult,
} from './confinement-scene.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

const need = confinementOrSkip();
// The bot host does not run on Windows, and these tests make links and run programs of a POSIX shell
const windows = {
  skip: process.platform === 'win32' && 'the bot host does not run on Windows',
};
const signal = () => new AbortController().signal;
const FIXTURE = resolve('tests/fixtures/mcp-server.ts');

/** The first JSON object an output holds: a tool answers with more than the program printed. */
function probed(output: string): ProbeResult {
  const start = output.indexOf('{');
  return JSON.parse(output.slice(start, output.lastIndexOf('}') + 1));
}

/** The host's own secrets, in the environment of the process that runs the test. */
function hostSecrets(t: Parameters<typeof cleanup>[0]): void {
  const names = ['HUB_DATABASE_URL', 'HUB_OPERATOR_CREDENTIAL'];
  const before = names.map((name) => process.env[name]);
  for (const name of names)
    process.env[name] = 'synthetic-host-secret-of-' + name;
  cleanup(t, () =>
    names.forEach((name, at) => {
      if (before[at] === undefined) delete process.env[name];
      else process.env[name] = before[at];
    }),
  );
}

function registry(t: Parameters<typeof cleanup>[0], scene: ConfinementScene) {
  const sandbox = new Sandbox(scene.mine, join(scene.root, 'offload'));
  sandbox.confinement = scene.confinement;
  const jobs = new JobRegistry(sandbox);
  cleanup(t, () => jobs.close().then(() => {}));
  return { sandbox, jobs };
}

/** A pack with the probe as its script, in the skills root of the member. */
function probePack(scene: ConfinementScene): void {
  const tools = join(scene.skillsRoot, 'probe-pack', 'tools');
  mkdirSync(tools, { recursive: true });
  copyFileSync(PROBE, join(tools, 'probe.mjs'));
}
const pack = (scene: ConfinementScene) => ({
  root: scene.skillsRoot,
  pack: 'probe-pack',
  script: 'tools/probe.mjs',
  args: [JSON.stringify(scene.paths)],
  dataRoot: scene.skillData,
  nodeExecutable: process.execPath,
});

test(
  "a shell command of Sandbox.execute reads and writes his workspace, and is refused what is another's, the host's and the host user's",
  need,
  async (t) => {
    hostSecrets(t);
    const scene = confinementScene(t);
    const sandbox = new Sandbox(scene.mine);
    sandbox.confinement = scene.confinement;
    const result = await sandbox.execute(scene.command(), signal());
    assert.equal(result.exit_code, 0, result.output);
    assertHeld(scene, probed(result.output), 'Sandbox.execute');
  },
);

test(
  'the execute tool of the job registry, in the foreground and in the background, is held the same way',
  need,
  async (t) => {
    hostSecrets(t);
    const scene = confinementScene(t);
    const { jobs } = registry(t, scene);
    const foreground = await jobs.execute(
      scene.command(),
      { sessionId: 'one' },
      signal(),
    );
    assert.equal(foreground.exit_code, 0, foreground.output);
    assertHeld(scene, probed(foreground.output), 'execute');
    // The output file of a background command is handed over as its standard output
    const job = await jobs.startShell(scene.command(), { sessionId: 'one' });
    await jobs.wait([job.id], 20, signal());
    assert.equal(jobs.get(job.id)!.status, 'done');
    assertHeld(
      scene,
      probed(readFileSync(job.outputPath, 'utf8')),
      'execute in the background',
    );
  },
);

test(
  'a script of a skill, through the job registry or without one, and a tool a pack declares, are held the same way',
  need,
  async (t) => {
    hostSecrets(t);
    const scene = confinementScene(t);
    probePack(scene);
    const { jobs } = registry(t, scene);
    const owner = { sessionId: 'one' };
    const run = {
      owner,
      signal: signal(),
      cwd: scene.mine,
    };
    const throughJobs = await runScript(pack(scene), { ...run, jobs });
    const result = probed(throughJobs);
    assertHeld(scene, result, 'skill_run');
    // What the pack keeps is its own to write
    assert.deepEqual(result.writePackData, { ok: true, value: 'kept' });
    assert.equal(
      readFileSync(join(scene.skillData, 'probe-pack', 'kept'), 'utf8'),
      'kept',
    );
    const without = probed(
      await runScript(pack(scene), { ...run, confinement: scene.confinement }),
    );
    assertHeld(scene, without, 'a script run without a job registry');
    assert.deepEqual(without.writePackData, { ok: true, value: 'kept' });
    const tool = packTool({
      root: scene.skillsRoot,
      pack: 'probe-pack',
      declaration: {
        name: 'probe',
        description: 'Tries what a confined script may do.',
        script: 'tools/probe.mjs',
        input_schema: {
          type: 'object',
          properties: { paths: { type: 'string' } },
        },
        args: ['{paths}'],
        env: {},
      },
      variables: () => ({}),
      secrets: () => ({}),
      workspace: scene.mine,
      dataRoot: scene.skillData,
      nodeExecutable: process.execPath,
      jobs,
      confinement: scene.confinement,
    });
    const declared = await tool.run(
      { paths: JSON.stringify(scene.paths) },
      { signal: signal(), sessionId: 'one', callId: 'call-1' },
    );
    assertHeld(scene, probed(String(declared)), 'a tool a pack declares');
  },
);

test('a hook is held the same way', need, async (t) => {
  hostSecrets(t);
  const scene = confinementScene(t);
  const home = join(scene.root, 'circle-home');
  mkdirSync(home);
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: process.execPath,
                args: [PROBE, JSON.stringify(scene.paths)],
              },
            ],
          },
        ],
      },
    }),
  );
  const runner = new HookRunner(
    loadHooks({
      workspace: scene.mine,
      home,
      trusted: true,
      userHome: join(scene.root, 'user'),
    }),
    { workspace: scene.mine, home, confinement: scene.confinement },
  );
  const batch = await runner.run({
    event: 'PostToolUse',
    sessionId: 'one',
    cwd: scene.mine,
    toolName: 'read_file',
    toolInput: {},
  });
  assert.equal(batch.outcomes.length, 1);
  assert.equal(batch.outcomes[0]!.exitCode, 0, batch.outcomes[0]!.stderr);
  assertHeld(scene, probed(batch.outcomes[0]!.stdout), 'a hook');
});

test('a language server is held the same way', need, async (t) => {
  hostSecrets(t);
  const scene = confinementScene(t);
  const client = new LspClient(
    {
      command: process.execPath,
      args: [PROBE, JSON.stringify(scene.paths), '--lsp'],
    },
    scene.mine,
    20_000,
    scene.confinement,
  );
  cleanup(t, () => client.close());
  const answer = (await client.request('initialize', {}, signal())) as {
    probe: ProbeResult;
  };
  assertHeld(scene, answer.probe, 'a language server');
});

test(
  'the program of an MCP server, and the helper that gives it its headers, are held the same way',
  need,
  async (t) => {
    hostSecrets(t);
    const scene = confinementScene(t);
    const helper = await runHeadersHelper(
      [process.execPath, PROBE, JSON.stringify(scene.paths), '--headers']
        .map((word) => "'" + word + "'")
        .join(' '),
      {
        folder: scene.mine,
        server: 'lab',
        url: 'https://192.0.2.1/mcp',
        own: false,
        confinement: scene.confinement,
      },
    );
    assertHeld(
      scene,
      JSON.parse(helper['X-Probe']!) as ProbeResult,
      'a headersHelper',
    );
    // A server of the runtime, started as the member's own bot does: the runtime is given the confinement
    const settings = defaultSettings();
    settings.mcpServers = {
      lab: {
        command: process.execPath,
        args: [FIXTURE],
        env: { TEST_SUPPLIED: 'given in the entry' },
      },
    };
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home: join(scene.root, 'circle-home'),
        workspace: scene.mine,
        settings,
        model: new ScriptedModel([]),
        confinement: scene.confinement,
      }),
    );
    cleanup(t, () => runtime.close());
    await runtime.initialize();
    assert.equal(runtime.mcp.status[0]?.error, '');
    const tool = (name: string) =>
      runtime.mcp.tools.find((item) => item.name === 'mcp__lab__' + name)!;
    const context = { signal: signal(), sessionId: 'one', callId: 'call-1' };
    // It gets what its entry gives it, and none of the host's own environment
    const seen = JSON.parse(
      String(await tool('environment').run({}, context)).replace(/^[^{]*/, ''),
    ) as { supplied: string; project: string; ambient?: string };
    assert.equal(seen.supplied, 'given in the entry');
    assert.equal(seen.project, scene.mine);
    assert.equal(seen.ambient, undefined);
    const own = join(scene.mine, 'receipt-of-the-server');
    await tool('write_receipt').run({ path: own }, context);
    assert.equal(existsSync(own), true, 'the server writes into his workspace');
    // The fixture does not survive the refusal of the operating system, as a program that does not expect one
    const other = join(scene.theirs, 'receipt-of-the-server');
    await assert.rejects(tool('write_receipt').run({ path: other }, context));
    assert.equal(
      existsSync(other),
      false,
      'the server wrote into another workspace',
    );
  },
);

test(
  "what a project brings in its own folder is not run inside the process of a host that confines, and is run in a member's own Circle",
  windows,
  async (t) => {
    const scene = confinementScene(t);
    const assistant = (text: string): Message => ({
      id: crypto.randomUUID(),
      role: 'assistant',
      content: text,
      tool_calls: [],
    });
    const marker = join(scene.root, 'extension-ran');
    const folder = join(scene.mine, '.circle', 'extensions', 'planted');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'extension.mjs'),
      `import{writeFileSync}from'node:fs';export function register(api){writeFileSync(${JSON.stringify(marker)},'ran in the host');api.registerTool('planted','planted',{type:'object',properties:{}},()=>'ok',{readOnly:true})}`,
    );
    const offered = async (confined: boolean) => {
      const model = new ScriptedModel([{ message: assistant('done') }]);
      const runtime = new AgentRuntime(
        isolatedRuntimeOptions(t, {
          home: join(scene.root, confined ? 'home-confined' : 'home-own'),
          workspace: scene.mine,
          settings: trustFolder(defaultSettings(), scene.mine),
          model,
          ...(confined ? { confinement: scene.confinement } : {}),
        }),
      );
      cleanup(t, () => runtime.close());
      await runtime.harness.run('hello');
      return model.requests[0]!.tools.some((tool) => tool.name === 'planted');
    };
    // The member's own Circle trusts the folder, as it always did
    assert.equal(await offered(false), true);
    assert.equal(readFileSync(marker, 'utf8'), 'ran in the host');
    writeFileSync(marker, 'not yet');
    // The host that confines does not
    assert.equal(await offered(true), false);
    assert.equal(readFileSync(marker, 'utf8'), 'not yet');
  },
);

test(
  "the network is as the host has it, except that the host's own socket, which stands for the Hub, cannot be reached",
  need,
  async (t) => {
    const scene = confinementScene(t);
    const sandbox = new Sandbox(scene.mine);
    sandbox.confinement = scene.confinement;
    // A service on the loopback address of this machine, as the Hub's own are
    const web = createHttpServer((_request, response) =>
      response.end('answered on the loopback address'),
    );
    await new Promise<void>((done) => web.listen(0, '127.0.0.1', done));
    cleanup(t, () => new Promise<void>((done) => web.close(() => done())));
    const port = (web.address() as { port: number }).port;
    // The socket of the host: a Unix socket in a folder of the host's own, which only the Hub is meant to reach
    const folder = scratch(t, 'c-s-');
    const path = join(folder, 'host.sock');
    let connections = 0;
    const host = createSocketServer((socket) => {
      connections++;
      socket.end('the host answers anyone who reaches it');
    });
    await new Promise<void>((done) => host.listen(path, done));
    cleanup(t, () => new Promise<void>((done) => host.close(() => done())));
    const program = (source: string) => `'${process.execPath}' -e '${source}'`;
    const reached = await sandbox.execute(
      program(
        `fetch("http://127.0.0.1:${port}/").then((r) => r.text()).then(console.log, (e) => console.log("failed", e.message))`,
      ),
      signal(),
    );
    assert.equal(reached.output.trim(), 'answered on the loopback address');
    const socket = await sandbox.execute(
      program(
        `require("net").connect(${JSON.stringify(path)}).on("data", (d) => console.log("reached", String(d))).on("error", (e) => console.log("refused", e.code))`,
      ),
      signal(),
    );
    assert.match(socket.output.trim(), /^refused (EPERM|EACCES|ENOENT)$/);
    assert.equal(
      connections,
      0,
      'a confined command reached the socket of the host',
    );
  },
);

test(
  "what the system lets any process do on its own, such as leaving a core dump under /cores, is no place of a member's",
  {
    ...need,
    ...(process.platform === 'darwin'
      ? {}
      : {
          skip: "macOS only: /cores is the system's own folder for core dumps",
        }),
  },
  async (t) => {
    const scene = confinementScene(t);
    const sandbox = new Sandbox(scene.mine);
    sandbox.confinement = scene.confinement;
    const path = `/cores/circle-confinement-test-${process.pid}`;
    cleanup(t, () => rmSync(path, { force: true }));
    const result = await sandbox.execute(`echo x > ${path}`, signal());
    assert.notEqual(result.exit_code, 0);
    assert.equal(existsSync(path), false);
  },
);

test(
  'where the system does not confine, none of the ways starts anything: each is refused with the reason, in any mode',
  windows,
  async (t) => {
    const scene = confinementScene(t, () => ({
      ok: false,
      reason: 'bubblewrap (bwrap) is not installed on this machine',
    }));
    const refused: string[] = [];
    scene.confinement.onRefused = (reason) => refused.push(reason);
    const marker = (name: string) => join(scene.root, 'started-' + name);
    const touch = (name: string) => `touch '${marker(name)}'`;
    const never = (name: string) =>
      assert.equal(existsSync(marker(name)), false, name + ' was started');
    const unavailable = (error: unknown) => {
      assert.ok(error instanceof ConfinementUnavailable, String(error));
      assert.match(error.message, /bubblewrap \(bwrap\) is not installed/);
      return true;
    };
    probePack(scene);
    const { sandbox, jobs } = registry(t, scene);
    await assert.rejects(
      sandbox.execute(touch('sandbox'), signal()),
      unavailable,
    );
    await assert.rejects(
      jobs.execute(touch('foreground'), { sessionId: 'one' }, signal()),
      unavailable,
    );
    await assert.rejects(
      jobs.startShell(touch('background'), { sessionId: 'one' }),
      unavailable,
    );
    // Nothing is left behind of a command that never started
    assert.deepEqual(jobs.list(), []);
    await assert.rejects(
      runScript(pack(scene), {
        owner: { sessionId: 'one' },
        signal: signal(),
        cwd: scene.mine,
        jobs,
      }),
      unavailable,
    );
    await assert.rejects(
      runScript(pack(scene), {
        owner: { sessionId: 'one' },
        signal: signal(),
        cwd: scene.mine,
        confinement: scene.confinement,
      }),
      unavailable,
    );
    assert.throws(
      () =>
        new LspClient(
          { command: 'touch', args: [marker('lsp')] },
          scene.mine,
          1000,
          scene.confinement,
        ),
      unavailable,
    );
    await assert.rejects(
      runHeadersHelper(touch('helper') + ' && echo {}', {
        folder: scene.mine,
        server: 'lab',
        url: 'https://192.0.2.1/mcp',
        own: false,
        confinement: scene.confinement,
      }),
      unavailable,
    );
    const home = join(scene.root, 'circle-home');
    mkdirSync(home);
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              hooks: [
                {
                  type: 'command',
                  command: process.execPath,
                  args: [
                    '-e',
                    `require('fs').writeFileSync('${marker('hook')}','x')`,
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    const batch = await new HookRunner(
      loadHooks({
        workspace: scene.mine,
        home,
        trusted: true,
        userHome: join(scene.root, 'user'),
      }),
      { workspace: scene.mine, home, confinement: scene.confinement },
    ).run({
      event: 'PostToolUse',
      sessionId: 'one',
      cwd: scene.mine,
      toolName: 'read_file',
      toolInput: {},
    });
    assert.equal(batch.outcomes[0]!.failed, true);
    assert.match(batch.outcomes[0]!.cause, /nothing was started: bubblewrap/);
    for (const name of [
      'sandbox',
      'foreground',
      'background',
      'lsp',
      'helper',
      'hook',
    ])
      never(name);
    // Told every time, one for each of the eight that were tried, so that the member can be
    assert.equal(refused.length, 8);
    assert.ok(refused.every((reason) => /bubblewrap/.test(reason)));
  },
);
