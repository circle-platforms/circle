import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { cleanup, isolatedRuntimeOptions, scratch } from './helpers.js';

test(
  "commands may name a certificate in the run's own folder, which the refusal of another place says, and nowhere else",
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = scratch(t);
    const workspace = join(root, 'work');
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'key.pem'), 'PRIVATE');
    const generate =
      'openssl req -x509 -newkey rsa:2048 -days 1 -nodes -subj /CN=t';
    let folder = '';
    const said = (index: number) =>
      String(
        runtime.harness.messages.find(
          (message) => message.tool_call_id === `call-${index}`,
        )?.content,
      );
    const commands = [
      () => `cd ${root} && ${generate} -keyout key.pem -out c.pem`,
      () => {
        folder = / folder, (\/.+), by its full path/.exec(said(0))?.[1] ?? '';
        return `${generate} -keyout ${folder}/key.pem -out ${folder}/c.pem 2>/dev/null && cat ${folder}/c.pem ${folder}/key.pem > ${folder}/both.pem`;
      },
      // Generated again, as when the script is tried once more
      () =>
        `${generate} -keyout ${folder}/key.pem -out ${folder}/c.pem 2>/dev/null; head -1 ${folder}/both.pem`,
      () => 'cat key.pem',
      () => `cd ${folder}; cat both.pem`,
      () => `KEY=${folder}/key.pem; cp "$KEY" ${workspace}/`,
      () => `install -m 600 -o $(id -u) ${folder}/key.pem ${workspace}/`,
      () => `cat ${folder}/../key.pem`,
      () => `FILES="${folder}/c.pem ${workspace}/key.pem"; cat $FILES`,
      () => `cat ${folder}/.env`,
    ];
    const model = new ScriptedModel([
      ...commands.map((command, index) => async () => ({
        message: {
          id: crypto.randomUUID(),
          role: 'assistant' as const,
          content: '',
          tool_calls: [
            {
              id: `call-${index}`,
              name: 'execute',
              args: { command: command() },
            },
          ],
        },
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
      })),
      {
        message: {
          id: crypto.randomUUID(),
          role: 'assistant' as const,
          content: 'done',
        },
      },
    ]);
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        workspace,
        home: join(root, 'home'),
        settings: defaultSettings(),
        model,
        headless: true,
        bundledExtensions: false,
        screenshot: false,
      }),
    );
    cleanup(t, () => runtime.close());
    await runtime.initialize();
    runtime.setMode('auto');
    await runtime.harness.run('try the script');
    assert.match(said(0), /'key\.pem' is a credential file/);
    assert.match(said(1), /Exit code: 0/);
    assert.match(said(2), /BEGIN CERTIFICATE[\s\S]*Exit code: 0/);
    for (const [index, command] of commands.entries())
      if (index > 2)
        assert.match(said(index), /is a credential file/, command());
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    await runtime.close();
    assert.equal(existsSync(folder), false);
    assert.equal(existsSync(dirname(folder)), true);
  },
);
