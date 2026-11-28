// The environment check in the desktop reads the host keys the person trusted where the terminal panel keeps them, in the
// application's data folder beside home, and not in a file of home that nothing writes. A check that read the wrong file
// could never find a key he had trusted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeController } from '../src/runtime-controller.ts';
import { ScriptedModel } from '../../../src/testing.ts';
import {
  defaultSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import { saveProfiles } from '../../../src/terminal/profiles.ts';
import { TrustedHostKeys } from '../../../src/terminal/hostkeys.ts';
import { emptyUsage, type Message } from '../../../src/types.ts';
import { patience } from './helpers/patience.mjs';

const check = (id: string) => async () => ({
  message: {
    id: randomUUID(),
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ id, name: 'env_precheck', args: { bed_id: 'bed-1' } }],
  },
  usage: emptyUsage(),
});
const done = async () => ({
  message: { id: randomUUID(), role: 'assistant' as const, content: 'done' },
  usage: emptyUsage(),
});

/** What the jump host's item of the check said in the last answer the model got. */
function jumpHostItem(model: ScriptedModel): { severity: string } {
  const answer = model.requests
    .at(-1)!
    .messages.filter((message: Message) => message.role === 'tool')
    .at(-1)!.content;
  const report = JSON.parse(String(answer)).report as {
    findings: { key: string; severity: string }[];
  };
  return report.findings.find((one) => one.key === 'jumphost')!;
}

test('the desktop environment check finds the jump host key in the data folder where the keys the person trusted are kept', async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'circle-onboarding-keys-')),
  );
  const data = join(root, 'data');
  const home = join(data, 'runtime-home');
  const workspace = join(root, 'workspace');
  await mkdir(home, { recursive: true });
  await mkdir(workspace);
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  saveProfiles(join(home, 'terminal-sessions.json'), [
    {
      name: 'jump-host',
      transport: 'ssh',
      host: '127.0.0.1',
      port: 22,
      user: 'operator',
      passwordSecret: 'JUMP_PASS',
      cols: 80,
      rows: 24,
    },
  ]);
  const model = new ScriptedModel([
    check('c1'),
    done,
    check('c2'),
    done,
    check('c3'),
    done,
  ]);
  const controller = new RuntimeController({
    home,
    dataFolder: data,
    workspace,
    userHome: home,
    model,
    emit: () => {},
  });
  t.after(async () => {
    await controller.close();
    await rm(root, { recursive: true, force: true });
  });
  const ask = async (text: string, requests: number) => {
    const reply = await controller.dispatch({
      id: randomUUID(),
      name: 'prompt',
      payload: { text },
      sessionId: controller.snapshot().activeSessionId,
    });
    assert.equal(reply.ok, true, reply.error);
    const end = Date.now() + patience(20_000);
    while (model.requests.length < requests) {
      if (Date.now() > end) throw Error('timed out: the answer of the check');
      await delay(20);
    }
    return jumpHostItem(model);
  };
  const trust = (folder: string) =>
    new TrustedHostKeys(join(folder, 'terminal-host-keys.json')).add(
      '127.0.0.1:22',
      'SHA256:synthetic-fingerprint',
      'ssh-ed25519',
    );

  // Nobody trusted the key yet
  assert.equal((await ask('check the environment', 2)).severity, '严重问题');
  // A file in home is not where his trust is written: it does not count
  trust(home);
  assert.equal((await ask('check it again', 4)).severity, '严重问题');
  // The data folder is: he trusted the key when he connected, and the check finds it
  trust(data);
  assert.equal((await ask('and once more', 6)).severity, '正常');
});
