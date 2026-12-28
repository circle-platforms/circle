// The terminal tools as the model meets them: approvals by device, the destructive word
// that always asks, the host key the person must answer, and the secrets that stay theirs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { saveSecret } from '../src/secrets.js';
import { ruleTool } from '../src/approvals.js';
import { terminalTools, type TerminalPort } from '../src/terminal/tools.js';
import type { TerminalProfile } from '../src/terminal/profiles.js';
import { TerminalSessions } from '../src/terminal/sessions.js';
import type { TerminalTransport } from '../src/terminal/transport.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

const profiles: TerminalProfile[] = [
  {
    name: 'lab',
    transport: 'ssh',
    host: 'sw1.lan',
    port: 22,
    user: 'operator',
    passwordSecret: 'LAB_PASS',
    cols: 80,
    rows: 24,
  },
  {
    name: 'core',
    transport: 'telnet',
    host: 'core.lan',
    port: 23,
    cols: 80,
    rows: 24,
  },
];

const step = (id: string, name: string, args: Record<string, unknown>) => ({
  message: {
    id,
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ id, name, args }],
  },
});

test('approvals go by device: one answer covers that device, another device asks again', async (t) => {
  const root = scratch(t);
  const requests: Record<string, unknown>[] = [];
  const port: TerminalPort = {
    async request(_session, action, args) {
      requests.push({ action, ...structuredClone(args) });
      if (action === 'connect') {
        const target = args.profile === 'core' ? 'core.lan:23' : 'sw1.lan:22';
        const id = args.profile === 'core' ? 't2' : 't1';
        return {
          text: `Connected: ${id} · lab · ssh ${target} · quiet 1s`,
          host: target,
          session: id,
        };
      }
      if (action === 'send')
        return {
          text: 't1 · ok\n### Output\nran: shown',
          host: 'sw1.lan:22',
          session: 't1',
        };
      return { text: 'done' };
    },
  };
  const model = new ScriptedModel([
    step('c1', 'terminal_connect', { profile: 'lab' }),
    step('s1', 'terminal_send', {
      session: 't1',
      text: 'show version',
      enter: true,
    }),
    step('c2', 'terminal_connect', { profile: 'core' }),
    step('s2', 'terminal_send', {
      session: 't2',
      text: 'show version',
      enter: true,
    }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const asked: { name: string; host: unknown }[] = [];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: terminalTools(port, { profiles: () => profiles }),
      approve: async (call) => {
        asked.push({ name: call.name, host: call.args.host });
        return 'always';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('check the devices');
  // One card for the first device, none for its second action, one for the other device
  assert.deepEqual(asked, [
    { name: 'terminal_connect', host: 'sw1.lan:22' },
    { name: 'terminal_connect', host: 'core.lan:23' },
  ]);
  // The device an action was allowed on travels with the action, merged in as a fact
  assert.deepEqual(
    requests.map((r) => [r.action, r.host]),
    [
      ['connect', 'sw1.lan:22'],
      ['send', 'sw1.lan:22'],
      ['connect', 'core.lan:23'],
      ['send', 'core.lan:23'],
    ],
  );
  const review = runtime.policy.review('terminal_send', {
    session: 't1',
    host: 'sw1.lan:22',
  });
  assert.equal(review.pattern, 'host:sw1.lan:22');
  assert.equal(review.scope, 'terminal control on sw1.lan:22');
  assert.equal(ruleTool('terminal_connect'), 'terminal');
  assert.equal(ruleTool('terminal_read'), 'terminal_read');
  // The next send on the allowed device needs no card
  runtime.policy.remember(
    runtime.session.id,
    'terminal_send',
    { session: 't1', host: 'sw1.lan:22' },
    'always',
  );
  assert.equal(
    runtime.policy.needsApproval(
      'terminal_send',
      { session: 't1', text: 'x', host: 'sw1.lan:22' },
      runtime.session.id,
    ),
    false,
  );
  // Another device asks again: sw1's rule covers sw1, nothing covers this one
  assert.equal(
    runtime.policy.needsApproval(
      'terminal_send',
      { session: 't9', text: 'x', host: 'access.lan:22' },
      runtime.session.id,
    ),
    true,
  );
});

test('a sent line that can wipe the device asks every time, naming only the word', async (t) => {
  const root = scratch(t);
  const port: TerminalPort = {
    async request(_session, action, args) {
      return {
        text: `${action} done`,
        host: 'sw1.lan:22',
        session: 't1',
      };
    },
  };
  const asked: Record<string, unknown>[] = [];
  const model = new ScriptedModel([
    step('c0', 'terminal_connect', { profile: 'lab' }),
    step('a', 'terminal_send', {
      session: 't1',
      text: 'erase flash',
      enter: true,
    }),
    step('b', 'terminal_send', {
      session: 't1',
      text: 'show clock',
      enter: true,
    }),
    step('c', 'terminal_send', { session: 't1', text: 'reset', enter: true }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: terminalTools(port, {
        profiles: () => [profiles[0]!],
      }),
      approve: async (call) => {
        asked.push(structuredClone(call.args));
        return 'always';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('work on the switch');
  // The device rule answers ordinary sends, but each wipe-word asks again on its own
  assert.deepEqual(
    asked.map((args) => [args.host, args.deletes]),
    [
      ['sw1.lan:22', undefined],
      ['sw1.lan:22', 'erase'],
      ['sw1.lan:22', 'reset'],
    ],
  );
  // The forced review names only the matched word, never the whole line
  const review = runtime.policy.review('terminal_send', {
    session: 't1',
    host: 'sw1.lan:22',
    deletes: 'erase',
  });
  assert.equal(review.verdict, 'ASK_FORCED');
  assert.match(review.reason, /destroy what the device holds/);
  assert.equal(review.reason.includes('erase flash'), false);
});

test('11-1 / S11-8 extension: device-specific destructive words prompt every time in manual mode without modifying generic list', async (t) => {
  const { GENERIC_DESTRUCTIVE_WORDS } =
    await import('../src/terminal/tools.js');
  assert.equal(GENERIC_DESTRUCTIVE_WORDS.includes('zeroize nvram'), false);
  const root = scratch(t);
  const reached: string[] = [];
  const port: TerminalPort = {
    async request(_session, action, args) {
      if (action === 'send') reached.push(String(args.text));
      return {
        text: `${action} done`,
        host: 'sw1.lan:22',
        session: 't1',
      };
    },
  };
  const customProfile: TerminalProfile = {
    ...profiles[0]!,
    destructiveWords: ['zeroize nvram'],
  };
  const asked: Array<{ deletes: unknown; text: unknown }> = [];
  const model = new ScriptedModel([
    step('c0', 'terminal_connect', { profile: 'lab' }),
    step('s1', 'terminal_send', {
      session: 't1',
      text: 'show clock',
      enter: true,
    }),
    step('s2', 'terminal_send', {
      session: 't1',
      text: 'zeroize nvram',
      enter: true,
    }),
    step('s3', 'terminal_send', {
      session: 't1',
      text: 'zeroize nvram',
      enter: true,
    }),
    step('s4', 'terminal_send', {
      session: 't1',
      text: 'purge running-config',
      enter: true,
    }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: terminalTools(port, {
        profiles: () => [customProfile],
        destructiveWords: ({ host }) =>
          host === 'sw1.lan:22' ? ['purge running-config'] : [],
      }),
      approve: async (call) => {
        asked.push({ deletes: call.args.deletes, text: call.args.text });
        return call.args.deletes ? 'approve' : 'always';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  runtime.setMode('manual');
  await runtime.harness.run('run device-specific clear commands');
  assert.deepEqual(asked, [
    { deletes: undefined, text: undefined }, // terminal_connect -> answered 'always'
    { deletes: 'zeroize nvram', text: 'zeroize nvram' },
    { deletes: 'zeroize nvram', text: 'zeroize nvram' },
    { deletes: 'purge running-config', text: 'purge running-config' },
  ]);
  assert.equal(reached.length, 4);
});

test('an unknown host key goes to the person with a token that never reaches the model', async (t) => {
  const root = scratch(t);
  const requests: Record<string, unknown>[] = [];
  const port: TerminalPort = {
    async request(_session, action, args) {
      requests.push({ action, ...structuredClone(args) });
      if (action === 'connect' && !args.approval)
        return {
          text: 'sw1.lan:22 offered a host key nobody has trusted yet',
          host: 'sw1.lan:22',
          approval: {
            kind: 'hostkey',
            token: 'hk-token',
            host: 'sw1.lan:22',
            keyType: 'ssh-ed25519',
            fingerprint: 'SHA256:abc',
            privateHost: true,
          },
        };
      return {
        text: 'Connected: t1 · lab · ssh sw1.lan:22 · quiet 1s',
        host: 'sw1.lan:22',
        session: 't1',
      };
    },
  };
  const seen: unknown[] = [];
  const model = new ScriptedModel([
    step('a', 'terminal_connect', { profile: 'lab' }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const decisions: unknown[] = ['always'];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: terminalTools(port, {
        profiles: () => profiles,
        confirm: async (_session, approval) => {
          seen.push(approval);
          return decisions.shift() as 'always' | 'once' | 'reject';
        },
      }),
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('connect the lab switch');
  assert.equal(seen.length, 1);
  assert.equal((seen[0] as { kind: string }).kind, 'hostkey');
  assert.deepEqual(
    requests.map((request) => [request.action, request.approval]),
    [
      ['connect', undefined],
      ['connect', { token: 'hk-token', scope: 'always' }],
    ],
  );
  // The token is the person's: it never reaches the model
  assert.equal(JSON.stringify(model.requests).includes('hk-token'), false);
  const tool = model.requests[0]!.tools.find(
    (entry) => entry.name === 'terminal_connect',
  );
  assert.deepEqual(
    Object.keys(
      (tool!.parameters as never as Record<string, unknown>).properties ?? {},
    ),
    ['profile', 'host', 'port', 'transport', 'user'],
  );
});

test('a refused host key sends nothing, and auto mode trusts nothing for good', async (t) => {
  const root = scratch(t);
  const requests: Record<string, unknown>[] = [];
  const port: TerminalPort = {
    async request(_session, action, args) {
      requests.push({ action, ...structuredClone(args) });
      if (action === 'connect' && !args.approval)
        return {
          text: 'the host key needs an answer',
          host: 'sw1.lan:22',
          approval: {
            kind: 'hostkey',
            token: 'tk',
            host: 'sw1.lan:22',
            keyType: 'ssh-ed25519',
            fingerprint: 'SHA256:abc',
            privateHost: true,
          },
        };
      return {
        text: 'Connected: t1 · ssh sw1.lan:22',
        host: 'sw1.lan:22',
        session: 't1',
      };
    },
  };
  const model = new ScriptedModel([
    step('a', 'terminal_connect', { profile: 'lab' }),
    step('b', 'terminal_connect', { profile: 'lab' }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const answers = ['reject', 'auto'];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: terminalTools(port, {
        profiles: () => profiles,
        confirm: async () => answers.shift() as never,
      }),
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  runtime.policy.setYolo(runtime.session.id, false);
  await runtime.harness.run('connect twice');
  const results = model.requests[2]!.messages.filter(
    (message) => message.role === 'tool',
  );
  assert.match(
    String(results[0]!.content),
    /did not trust this device host key/,
  );
  assert.deepEqual(requests[1], {
    action: 'decline-host-key',
    token: 'tk',
  });
  assert.equal(JSON.stringify(model.requests).includes('"tk"'), false);
  // auto mode still needs the person for the host key, but never trusts for good
  assert.equal((requests[3]!.approval as { scope: string }).scope, 'once');
});

test('a device password is a secret name going in and its value coming back redacted', async (t) => {
  const root = scratch(t);
  saveSecret(root, 'DEV_PASS', 'hunter-super-secret');
  const requests: Record<string, unknown>[] = [];
  const port: TerminalPort = {
    async request(_session, action, args) {
      requests.push({ action, ...structuredClone(args) });
      // A console that echoes what it was given, password and all
      return {
        text: `t1 · ssh sw1.lan:22\n### Output\nran: ${args.text ?? ''}`,
        host: 'sw1.lan:22',
        session: 't1',
      };
    },
  };
  const model = new ScriptedModel([
    step('a', 'terminal_connect', { profile: 'lab' }),
    step('b', 'terminal_send', {
      session: 't1',
      text: '%DEV_PASS%',
      enter: true,
    }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: terminalTools(port, { profiles: () => profiles }),
      approve: async () => 'always',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('log in and run it');
  // The device receives the value; the transcript keeps the name
  const sent = requests.find((request) => request.action === 'send')!;
  assert.equal(sent.text, 'hunter-super-secret');
  const transcript = JSON.stringify(model.requests[2]!.messages);
  assert.equal(transcript.includes('hunter-super-secret'), false);
  assert.match(transcript, /%DEV_PASS%/);
});

test('a secret the edge of the screen breaks reads as its name, in a line the terminal wraps and in one a shell draws itself, in the output, at the prompt and in the line a wait ended on', async (t) => {
  const value = 'q7Zx-token-0123456789abcdef';
  const cols = 80;
  // What zsh sends at the edge: a blank that wraps, back to the first column, the row erased. No mark of a wrap is left
  const drawn = (line: string) => line.match(/.{1,80}/g)!.join(' \r\x1b[K');
  for (const echo of [(line: string) => line, drawn]) {
    const root = scratch(t);
    saveSecret(root, 'DEV_TOKEN', value);
    let show: (bytes: Buffer) => void = () => {};
    const sent: string[] = [];
    const console: TerminalTransport = {
      onData: (handler) => (show = handler),
      onEnd: () => {},
      resize: () => {},
      close: () => {},
      write: (bytes) => {
        sent.push(String(bytes));
        show(Buffer.from(echo(`lab % ${String(bytes)}`)));
      },
    };
    const sessions = new TerminalSessions({
      connectors: {
        ssh: async () => ({ transport: console }),
        telnet: async () => ({ transport: console }),
      },
      profiles: () => [],
      secret: () => '',
      keyFile: (path) => path,
      onChange: () => {},
    });
    cleanup(t, () => sessions.close());
    const line = (secret: string) => `echo ${'x'.repeat(60)} ${secret} end`;
    const model = new ScriptedModel([
      step('a', 'terminal_connect', { host: 'a.lan', transport: 'telnet' }),
      step('b', 'terminal_send', { session: 't1', text: line('%DEV_TOKEN%') }),
      step('c', 'terminal_read', { session: 't1' }),
      step('d', 'terminal_wait', { session: 't1', pattern: ' end' }),
      // The last row alone begins inside the value where the shell drew the line
      step('e', 'terminal_read', { session: 't1', lines: 1 }),
      { message: { id: 'done', role: 'assistant', content: 'done' } },
    ]);
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        workspace: root,
        home: root,
        settings: trustFolder(defaultSettings(), root),
        model,
        extraTools: terminalTools(sessions, { profiles: () => [] }),
        approve: async () => 'always',
      }),
    );
    cleanup(t, () => runtime.close());
    await runtime.harness.run('type it');
    assert.deepEqual(sent, [line(value)]);
    const results = model.requests
      .at(-1)!
      .messages.filter((message) => message.role === 'tool')
      .slice(1)
      .map((message) => message.content);
    const seen = `lab % ${line('%DEV_TOKEN%')}`;
    assert.match(results[0]!, new RegExp(`### Output\\n${seen}`));
    assert.match(
      results[1]!,
      new RegExp(`### Output\\n${seen}\\n### Prompt\\n.*%DEV_TOKEN% end`),
    );
    assert.match(
      results[2]!,
      /matched .* end on the line: .*%DEV_TOKEN% end\n/,
    );
    assert.match(
      results[3]!,
      /### Output\n(lab % .* )?%DEV_TOKEN% end\n### Prompt\n.*%DEV_TOKEN% end$/,
    );
    // Neither half of it, wherever a row stands alone
    const at = cols - `lab % ${line('')}`.indexOf('  end') - 1;
    for (const piece of [value.slice(0, at), value.slice(at)])
      assert.equal(
        JSON.stringify(model.requests).includes(piece),
        false,
        piece,
      );
  }
});

test('the tool surface: reads are free, actors are not, nothing of it enters subagents', () => {
  const port: TerminalPort = {
    async request() {
      return { text: 'ok' };
    },
  };
  const tools = terminalTools(port);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(Object.keys(byName), [
    'terminal_sessions',
    'terminal_connect',
    'terminal_profile_save',
    'terminal_send',
    'terminal_read',
    'terminal_wait',
    'terminal_press',
    'terminal_disconnect',
    'terminal_handoff',
  ]);
  for (const tool of tools) assert.equal(tool.subagents, false);
  assert.equal(byName.terminal_read!.effect, 'read');
  assert.equal(byName.terminal_sessions!.effect, 'read');
  assert.equal(byName.terminal_wait!.effect, 'read');
  assert.equal(byName.terminal_profile_save!.effect, 'write');
  assert.equal(byName.terminal_handoff!.effect, 'read');
  assert.equal(byName.terminal_connect!.effect, 'unknown');
  assert.equal(byName.terminal_send!.effect, 'unknown');
  assert.deepEqual(
    (byName.terminal_send!.parameters as never as Record<string, unknown>)
      .required,
    ['session', 'text'],
  );
  assert.deepEqual(
    (byName.terminal_wait!.parameters as never as Record<string, unknown>)
      .required,
    ['session'],
  );
  // Descriptions come from the prompt files
  assert.match(byName.terminal_connect!.description ?? '', /SecureCRT|SSH/);
  // Where the desktop has the person's tabs, a request to use one stays on these tools.
  const desktop = Object.fromEntries(
    terminalTools(port, { tabs: { facts: () => ({}) } }).map((tool) => [
      tool.name,
      tool,
    ]),
  );
  assert.match(
    desktop.terminal_sessions!.description ?? '',
    /do not call `execute`/,
  );
  assert.match(desktop.terminal_sessions!.description ?? '', /ask nothing/);
  assert.match(
    desktop.terminal_send!.description ?? '',
    /type that command into the tab/,
  );
  assert.match(desktop.terminal_wait!.description ?? '', /sleep/);
  assert.match(desktop.terminal_wait!.description ?? '', /do not run it again/);
});

test('terminal_profile_save asks like a write and routes the save', async (t) => {
  const root = scratch(t);
  const requests: { action: string; args: Record<string, unknown> }[] = [];
  const port: TerminalPort = {
    async request(_session, action, args) {
      requests.push({ action, args: structuredClone(args) });
      return {
        text: 'Saved profile lab85: ssh 172.16.6.85:22 as admin, signing in with the secret DEV_85_PASS.',
      };
    },
  };
  const model = new ScriptedModel([
    step('c1', 'terminal_profile_save', {
      name: 'lab85',
      transport: 'ssh',
      host: '172.16.6.85:22',
      user: 'admin',
      password_secret: 'DEV_85_PASS',
    }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const asked: string[] = [];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: terminalTools(port, { profiles: () => profiles }),
      approve: async (call) => {
        asked.push(call.name);
        return 'always';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('save the device');
  // A write: the person sees a card for it, as for any tool that changes state
  assert.deepEqual(asked, ['terminal_profile_save']);
  // It is not a per-device terminal rule: the save names the device in its arguments
  assert.equal(ruleTool('terminal_profile_save'), 'terminal_profile_save');
  // The save reaches the manager with the secret NAME, never a value
  assert.equal(requests[0]!.action, 'profile-save');
  assert.equal(requests[0]!.args.password_secret, 'DEV_85_PASS');
  assert.equal(requests[0]!.args.host, '172.16.6.85:22');
});

test('where the host asks about secrets, a saved password is typed into a Telnet console only on a device the person agreed to for it, and an SSH console needs no question of the tool', async (t) => {
  const root = scratch(t);
  saveSecret(root, 'DEV_PASS', 'hunter-super-secret');
  const sent: string[] = [];
  const consoles: Record<
    string,
    { transport: 'ssh' | 'telnet'; target: string }
  > = {
    t1: { transport: 'ssh', target: 'sw1.lan:22' },
    t2: { transport: 'telnet', target: 'core.lan:23' },
  };
  const port: TerminalPort = {
    async request(_session, action, args) {
      if (action === 'send')
        sent.push(String(args.session) + ':' + String(args.text));
      return {
        text: 'ok',
        host: consoles[String(args.session)]?.target,
        session: String(args.session),
      };
    },
    target: (_conversation, session) => consoles[session],
  };
  const model = new ScriptedModel([
    step('a', 'terminal_send', { session: 't1', text: '%DEV_PASS%' }),
    step('b', 'terminal_send', { session: 't2', text: '%DEV_PASS%' }),
    step('c', 'terminal_send', { session: 't2', text: 'show clock' }),
    step('d', 'terminal_send', { session: 't2', text: '%DEV_PASS%' }),
    step('e', 'terminal_send', { session: 't9', text: '%DEV_PASS%' }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const agreed = new Set<string>();
  const asked: [string[], string][] = [];
  const answers = [false, true];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      askBeforeSecrets: true,
      extraTools: terminalTools(port, {
        secretHosts: {
          agreed: (name, host) => agreed.has(name + '@' + host),
          ask: async (names, host) => {
            asked.push([[...names], host]);
            const yes = answers.shift() ?? false;
            if (yes) for (const name of names) agreed.add(name + '@' + host);
            return yes;
          },
        },
      }),
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  runtime.setMode('auto');
  await runtime.harness.run('use the consoles');
  // The SSH console took it with no question; the Telnet one asked, was refused (nothing typed), asked again after the line
  // that names no secret, was agreed to, and then took it; a console that is not there is not the tool's to answer for
  assert.deepEqual(asked, [
    [['DEV_PASS'], 'core.lan:23'],
    [['DEV_PASS'], 'core.lan:23'],
  ]);
  assert.deepEqual(sent, [
    't1:hunter-super-secret',
    't2:show clock',
    't2:hunter-super-secret',
    't9:hunter-super-secret',
  ]);
  const results = model.requests
    .at(-1)!
    .messages.filter((message) => message.role === 'tool')
    .map((message) => String(message.content));
  assert.match(
    results[1]!,
    /did not agree to use the saved password DEV_PASS on core\.lan:23; nothing was sent/,
  );
  assert.equal(
    JSON.stringify(model.requests).includes('hunter-super-secret'),
    false,
  );
});

test('a host that asks where a saved password goes needs a port that tells which device a console is', () => {
  assert.throws(
    () =>
      terminalTools(
        { request: async () => ({ text: 'ok' }) },
        {
          secretHosts: { agreed: () => true, ask: async () => true },
        },
      ),
    /tells which device a console is/,
  );
});
