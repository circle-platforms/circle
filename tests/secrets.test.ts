import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadSecrets,
  onlyReferences,
  redactSecrets,
  removeSecret,
  restoreSecrets,
  saveSecret,
  secretNames,
  secretsPath,
  expandVariables,
  secretRedactor,
  shownEach,
  shownPart,
  standsIn,
  wholeUpTo,
  written,
} from '../src/secrets.js';
import {
  ApprovalPolicy,
  ApprovalStore,
  DEFAULT_CREDENTIAL_FILES,
} from '../src/approvals.js';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import {
  defaultSettings,
  loadSettings,
  loadSettingsFromDict,
  trustFolder,
  writePrivateJson,
} from '../src/settings.js';
import { buildSystemPrompt } from '../src/system_prompt.js';
import {
  SELECTION_SOURCE,
  selectedScreen,
  selectionFile,
} from '../src/terminal/selection.js';
import { Sandbox } from '../src/sandbox.js';
import { buildTools } from '../src/tools.js';
import { prepareRun, prepareScriptCommand } from '../src/local_skills.js';
import { emptyUsage, type Tool, type ToolContext } from '../src/types.js';
import { cleanup, scratch as made, isolatedRuntimeOptions } from './helpers.js';

const scratch = (t: test.TestContext) => made(t, 'circle-secrets-');

test('secrets are kept privately by name, and a damaged file reads as empty', (t) => {
  const home = scratch(t);
  saveSecret(home, 'DB_PASSWORD', 'lab-value-1');
  saveSecret(home, 'API_TOKEN', 'token-2');
  assert.deepEqual(loadSecrets(home), {
    DB_PASSWORD: 'lab-value-1',
    API_TOKEN: 'token-2',
  });
  assert.deepEqual(secretNames(home), ['API_TOKEN', 'DB_PASSWORD']);
  if (process.platform !== 'win32')
    assert.equal(statSync(secretsPath(home)).mode & 0o777, 0o600);
  assert.equal(removeSecret(home, 'API_TOKEN'), true);
  assert.equal(removeSecret(home, 'API_TOKEN'), false);
  for (const name of ['db', '1PASS', 'DB-PASSWORD', '', 'A'.repeat(65)])
    assert.throws(() => saveSecret(home, name, 'x'), /secret name/);
  assert.throws(() => saveSecret(home, 'EMPTY', ''), /enter the value/);
  assert.throws(
    () => saveSecret(home, 'LONG', 'x'.repeat(4097)),
    /longer than 4096/,
  );
  writeFileSync(secretsPath(home), '{not json');
  assert.deepEqual(loadSecrets(home), {});
  writeFileSync(
    secretsPath(home),
    JSON.stringify({
      secrets: { GOOD: 'v', bad: 'v', NOT_TEXT: 1, EMPTY: '' },
    }),
  );
  assert.deepEqual(loadSecrets(home), { GOOD: 'v' });
  assert(DEFAULT_CREDENTIAL_FILES.includes('secrets.json'));
  const policy = new ApprovalPolicy(
    new ApprovalStore(join(home, 'rules')),
    home,
  );
  assert.equal(
    policy.review('execute', { command: 'cat ~/.circle/secrets.json' }).verdict,
    'DENY',
  );
});

test('%NAME% takes a value at any depth, names that are not set stay, and secret values show as names again', () => {
  const secrets = { PASS: 'p@ss', PASS_LONG: 'p@ss-and-more' };
  const used = new Set<string>();
  assert.deepEqual(
    expandVariables(
      {
        command:
          'login -u admin -p %PASS% %UNKNOWN% %lower% %PATH% date +%Y%m%d',
        nested: [{ text: '%PASS_LONG%' }, 3, true],
        // A name that is not set does not take the % of the one after it
        joined: '%X%PASS%',
      },
      secrets,
      used,
    ),
    {
      command: 'login -u admin -p p@ss %UNKNOWN% %lower% %PATH% date +%Y%m%d',
      nested: [{ text: 'p@ss-and-more' }, 3, true],
      joined: '%Xp@ss',
    },
  );
  assert.deepEqual([...used].sort(), ['PASS', 'PASS_LONG']);
  assert.equal(expandVariables('%PASS%', {}), '%PASS%');
  assert.equal(
    redactSecrets('echo p@ss-and-more and p@ss', secrets),
    'echo %PASS_LONG% and %PASS%',
  );
  const names = ['PASS', 'PASS_LONG'];
  assert.equal(onlyReferences('%PASS%', names), true);
  assert.equal(onlyReferences('%PASS%%PASS_LONG%', names), true);
  assert.equal(onlyReferences('x%PASS%', names), false);
  assert.equal(onlyReferences('%PASS%%USER%', names), false);
  assert.equal(onlyReferences('hunter2', names), false);
  assert.equal(onlyReferences('', names), false);
  assert.equal(onlyReferences('%PASS%', []), false);
});

test('a tool runs with the values, the model sees a secret only by name, and file writers keep %NAME%', async (t) => {
  const root = scratch(t);
  saveSecret(root, 'API_TOKEN', 'value-the-model-must-not-see');
  const seen: { args: Record<string, unknown>; context: ToolContext }[] = [];
  const echo: Tool = {
    name: 'echo_login',
    description: 'echoes what it was given',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    run: async (args, context) => {
      seen.push({ args: structuredClone(args), context });
      return `the server said: ${String(args.text)}`;
    },
  };
  const failing: Tool = {
    ...echo,
    name: 'failing_login',
    run: async (args) => {
      throw new Error(`refused ${String(args.text)}`);
    },
  };
  const writer: Tool = { ...echo, name: 'note_writer', variables: false };
  const model = new ScriptedModel([
    {
      message: {
        id: 'calls',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'echo',
            name: 'echo_login',
            args: { text: '%USER_NAME%/%API_TOKEN%' },
          },
          {
            id: 'fail',
            name: 'failing_login',
            args: { text: '%API_TOKEN%' },
          },
          {
            id: 'write',
            name: 'note_writer',
            args: { text: 'TOKEN=%API_TOKEN% USER=%USER_NAME%' },
          },
          {
            id: 'plain',
            name: 'echo_login',
            args: { text: '%USER_NAME%' },
          },
        ],
      },
    },
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const settings = trustFolder(defaultSettings(), root);
  settings.variables = { USER_NAME: 'admin' };
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      extraTools: [echo, failing, writer],
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('log in');
  assert.equal(seen[0]!.args.text, 'admin/value-the-model-must-not-see');
  assert.deepEqual(seen[0]!.context.secretNames, ['API_TOKEN']);
  assert.equal(seen[0]!.context.rawArgs?.text, '%USER_NAME%/%API_TOKEN%');
  // A tool that keeps its text gets the references, not the values
  assert.equal(seen[1]!.args.text, 'TOKEN=%API_TOKEN% USER=%USER_NAME%');
  assert.equal(seen[1]!.context.secretNames, undefined);
  assert.equal(seen[1]!.context.rawArgs, undefined);
  // A plain variable is put in, and its value is not hidden from the model
  assert.equal(seen[2]!.args.text, 'admin');
  assert.equal(seen[2]!.context.secretNames, undefined);
  assert.equal(seen[2]!.context.rawArgs?.text, '%USER_NAME%');
  const results = model.requests[1]!.messages.filter(
    (message) => message.role === 'tool',
  );
  const result = (id: string) =>
    results.find((row) => row.tool_call_id === id)!.content;
  assert.equal(result('echo'), 'the server said: admin/%API_TOKEN%');
  assert.equal(result('fail'), 'refused %API_TOKEN%');
  assert.equal(result('plain'), 'the server said: admin');
  assert.equal(
    JSON.stringify(model.requests).includes('value-the-model-must-not-see'),
    false,
  );
  assert.match(model.requests[0]!.system, /API_TOKEN/);
  assert.match(model.requests[0]!.system, /- USER_NAME = admin/);
  assert.equal(
    model.requests[0]!.system.includes('value-the-model-must-not-see'),
    false,
  );
  // The built-in file writers keep %NAME% as text
  const tools = runtime.allTools;
  for (const name of ['write_file', 'edit_file', 'apply_patch'])
    assert.equal(tools.find((tool) => tool.name === name)?.variables, false);
  assert.equal(
    tools.find((tool) => tool.name === 'execute')?.variables,
    undefined,
  );
});

test('a secret question without a target file keeps the value as a Circle secret', async (t) => {
  const root = scratch(t);
  const model = new ScriptedModel([
    {
      message: {
        id: 'ask',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'question',
            name: 'question',
            args: {
              questions: [
                {
                  question: 'The API token?',
                  secret: true,
                  key: 'API_TOKEN',
                },
              ],
            },
          },
        ],
      },
    },
    { message: { id: 'done', role: 'assistant', content: 'kept' } },
  ]);
  const { submitAnswer } = await import('../src/secret_prompt.js');
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      secret: async (request) => {
        assert.equal(request.target_file, '');
        await submitAnswer(root, request.id, 'typed-by-the-person');
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('ask me');
  assert.deepEqual(loadSecrets(root), {
    API_TOKEN: 'typed-by-the-person',
  });
  const result = model.requests[1]!.messages.find(
    (message) => message.role === 'tool',
  )!;
  assert.match(
    String(result.content),
    /API_TOKEN → collected and kept as a Circle secret; write %API_TOKEN%/,
  );
  assert.equal(
    JSON.stringify(model.requests).includes('typed-by-the-person'),
    false,
  );
  assert.equal(readFileSync(secretsPath(root), 'utf8').length > 0, true);
});

test('a secret that is also a plain variable is not hidden behind the secret name', async (t) => {
  const root = scratch(t);
  // A lab device whose password is its user name
  saveSecret(root, 'LAB_PASSWORD', 'admin');
  saveSecret(root, 'LAB_TOKEN', 'token-value-1');
  const echo: Tool = {
    name: 'echo_text',
    description: 'echoes what it was given',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    run: async (args) => `field: ${String(args.text)}`,
  };
  const model = new ScriptedModel([
    {
      message: {
        id: 'calls',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'user',
            name: 'echo_text',
            args: { text: '%LAB_USER% %LAB_TOKEN%' },
          },
        ],
      },
    },
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const settings = trustFolder(defaultSettings(), root);
  settings.variables = { LAB_USER: 'admin' };
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      extraTools: [echo],
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('fill the user');
  const result = model.requests[1]!.messages.find(
    (message) => message.role === 'tool',
  )!;
  assert.equal(result.content, 'field: admin %LAB_TOKEN%');
});

test('a value stands in text only as a whole word, and what the person and the model wrote leaves out notices and command output', () => {
  assert.equal(standsIn('用户名 admin，登录后告诉我', 'admin'), true);
  assert.equal(standsIn('admin', 'admin'), true);
  assert.equal(standsIn('value="admin"', 'admin'), true);
  assert.equal(standsIn('the administrator', 'admin'), false);
  assert.equal(standsIn('sysadmin', 'admin'), false);
  assert.equal(standsIn('admin_2 or 管理admin', 'admin'), false);
  assert.equal(standsIn('sysadmin, then admin', 'admin'), true);
  assert.equal(standsIn('', 'admin'), false);
  assert.equal(standsIn('anything', ''), false);
  assert.deepEqual(
    written([
      { id: '1', role: 'user', content: 'sign in as admin' },
      {
        id: '2',
        role: 'assistant',
        content: 'typing',
        tool_calls: [
          {
            id: 'c',
            name: 'fill',
            args: { fields: [{ text: 'admin' }], password: '%PASS%', n: 3 },
          },
        ],
      },
      {
        id: '3',
        role: 'tool',
        content: 'page shows hunter2',
        tool_call_id: 'c',
      },
      {
        id: '4',
        role: 'user',
        content: 'job printed hunter2',
        internal: 'job_notice',
      },
      {
        id: '5',
        role: 'user',
        content: '!cat notes',
        shell: { command: 'cat notes', output: 'hunter2', exit_code: 0 },
      },
      // Circle sends these, and the person wrote them
      { id: '6', role: 'user', content: 'keep admin in', internal: 'goal' },
      { id: '7', role: 'user', content: 'look as admin', internal: 'loop' },
      // Of a note on the goal its text is theirs, and not why it is paused
      {
        id: '8',
        role: 'user',
        content:
          'It is paused: no <goal> for hunter2.\n<goal>\nlist as admin\n</goal>\nResume it first',
        internal: 'goal-note',
      },
    ]),
    [
      'sign in as admin',
      'typing',
      'admin',
      '%PASS%',
      'keep admin in',
      'look as admin',
      'list as admin',
    ],
  );
  const redact = secretRedactor(() => ({
    PASS: 'admin',
    TOKEN: 'token-value-1',
  }));
  let read = 0;
  const known = () => {
    read += 1;
    return ['sign in as admin'];
  };
  assert.equal(
    redact('value="admin" token-value-1', {}, known),
    'value="admin" %TOKEN%',
  );
  // Inside another word in what was written, or with nothing written, the value is hidden
  assert.equal(
    redact('value="admin"', {}, () => ['the administrator']),
    'value="%PASS%"',
  );
  assert.equal(redact('value="admin"'), 'value="%PASS%"');
  // What was written is read only when a secret's value is in the text
  read = 0;
  assert.equal(redact('nothing secret here', {}, known), 'nothing secret here');
  assert.equal(read, 0);
});

test('a value is recognised with the codes of a terminal inside it, and a text keeps its codes where no value is broken up', () => {
  const redact = secretRedactor(() => ({ TOKEN: 'token-value-1' }));
  const red = (text: string) => `\x1b[1;31m${text}\x1b[m`;
  assert.equal(
    redact(`key ${red('token-value-1')} here`),
    `key ${red('%TOKEN%')} here`,
  );
  // What a search marks inside a value, and what a pager writes where a line passes the last column
  const marked = `token-${red('value')}-1`;
  assert.equal(redact(`key ${marked} here`), 'key %TOKEN% here');
  assert.equal(
    redact('key token-\x1b[m \b\x1b[32mvalue-1 here'),
    'key %TOKEN% here',
  );
  assert.equal(redact(`token-value-1 and ${marked}`), '%TOKEN% and %TOKEN%');
  // One secret inside another, the longer one broken up
  const nested = secretRedactor(() => ({
    SHORT: 'admin7',
    LONG: 'admin7-2024!',
  }));
  assert.equal(nested(`pw admin7${red('-2024!')} ok`), 'pw %LONG% ok');
  const other = `${red('other')} text \b`;
  assert.equal(redact(other), other);
  assert.equal(
    redact(marked, {}, () => ['it is token-value-1']),
    marked,
  );
});

test('a value the shell broke over two rows is found after the screen changed its size, and beside another one; a short one only at the edge as it is', () => {
  const redact = secretRedactor(() => ({
    KEY: 'k3y-of-the-lab-0123456789',
    PASS: 'Winter-0815-xyz',
    PIN: '1234',
    LIST: 'lab-1',
    URL: 'pg://k3y-of-the-lab-0123456789@db',
    LONG: 'k3y-of-the-lab-0123456789-old',
    PHRASE: 'correct horse battery',
  }));
  const screen = (text: string, cols: number, rows = text) =>
    redact(text, {}, undefined, { cols, rows });
  const row = `${'x'.repeat(60)} k3y-of`;
  const rest = '-the-lab-0123456789 end';
  // Made wider, and made narrower so that the row takes two of the screen's own
  assert.equal(screen(`${row}\n${rest}`, 120), `${row.slice(0, 61)}%KEY% end`);
  const narrow = `${row.slice(0, 50)}\n${row.slice(50)}\n${rest}`;
  assert.equal(
    screen(narrow, 50),
    `${row.slice(0, 50)}\n${row.slice(50, 61)}%KEY% end`,
  );
  // The first one makes the row short in which the second one begins
  const two = `${'x'.repeat(74)} k3y-o\nf-the-lab-0123456789 -u ${'y'.repeat(46)}:Winter-0\n815-xyz now`;
  assert.equal(
    screen(two, 80),
    `${'x'.repeat(74)} %KEY% -u ${'y'.repeat(46)}:%PASS% now`,
  );
  const swapped = `${'x'.repeat(71)}Winter-0\n815-xyz -k ${'y'.repeat(62)} k3y-o\nf-the-lab-0123456789 now`;
  assert.equal(
    screen(swapped, 80),
    `${'x'.repeat(71)}%PASS% -k ${'y'.repeat(62)} %KEY% now`,
  );
  // One in another, from its beginning and from inside it
  const base = `${'x'.repeat(60)} `;
  assert.equal(
    screen(`${base}pg://k3y-of-\nthe-lab-0123456789@db now`, 80),
    `${base}%URL% now`,
  );
  assert.equal(
    screen(`${base}k3y-of-\nthe-lab-0123456789-old now`, 80),
    `${base}%LONG% now`,
  );
  // Begun in a row above, with a blank at the edge
  assert.equal(
    screen(' battery end', 80, `${'x'.repeat(66)} correct horse\n battery end`),
    ' %PHRASE% end',
  );
  // The first row shown has the end of one that began above it, and the beginning of the next
  assert.equal(
    screen(two.split('\n').slice(1).join('\n'), 80, two),
    `%KEY% -u ${'y'.repeat(46)}:%PASS% now`,
  );
  // And the middle row by itself has both
  assert.equal(
    screen(two.split('\n')[1]!, 80, two),
    `%KEY% -u ${'y'.repeat(46)}:%PASS%`,
  );
  // Numbers one above the other, and a count that is also the end of a value
  const table = `${'x'.repeat(58)}12\n34 up`;
  assert.equal(screen(table, 80), table);
  assert.equal(screen(table, 60), `${'x'.repeat(58)}%PIN% up`);
  assert.equal(
    screen(`${'x'.repeat(76)}lab-\n1\n$ grep -c error\n1`, 80),
    `${'x'.repeat(76)}%LIST%\n$ grep -c error\n1`,
  );
});

test('in the rows of a screen a value is recognised over the edge, and nowhere else is a line break taken out', () => {
  // The longest one that can be saved
  const long = Array.from({ length: 4096 }, (_, at) =>
    ((at * at + 7) % 36).toString(36),
  ).join('');
  const redact = secretRedactor(() => ({
    TOKEN: 'token-value-1',
    PHRASE: 'correct horse',
    WORD: 'admin',
    LAB: 'lab-router#2024',
    LONG: long,
  }));
  const screen = (text: string, cols = 67, rows = text) =>
    redact(text, {}, undefined, { cols, rows });
  const row = 'x'.repeat(60);
  assert.equal(
    screen(`${row} token-\nvalue-1 on\n### Prompt\nvalue-1 on`),
    `${row} %TOKEN% on\n### Prompt\n%TOKEN% on`,
  );
  assert.equal(screen(`${row} correct\nhorse on`), `${row} %PHRASE% on`);
  // The row a wait ended on, and what else has the same letters as a part of a value
  const narrow = 'lab% login lab-router#\n2024 now';
  const other = '2024-12-23 ok\nyear 2024\n2024 nowhere';
  assert.equal(
    screen(`matched n on the line: 2024 now\n${narrow}\n${other}`, 22),
    `matched n on the line: %LAB% now\nlab% login %LAB% now\n${other}`,
  );
  const rows = long.match(/.{1,80}/g)!;
  assert.equal(screen(`${rows.join('\n')}\nend`, 80), '%LONG%\nend');
  assert.equal(
    screen(`${rows.join('\n')}\n${rows[2]}\n${rows.at(-1)}`, 80),
    '%LONG%\n%LONG%\n%LONG%',
  );
  // Begun in a row above the first one shown, and in the part of a line that was cut off
  assert.equal(screen('2024 now\nok', 22, `${narrow}\nok`), '%LAB% now\nok');
  assert.equal(
    screen(`${rows[2]}\n${rows.at(-1)} more`, 80, `${rows.join('\n')} more`),
    '%LONG%\n%LONG% more',
  );
  // Too short a row to end at the edge, and a text that is no screen
  assert.equal(screen(narrow, 30), narrow);
  const apart = `${row} token-\nvalue-1 on`;
  assert.equal(redact(apart), apart);
});

test('a value is recognised in JSON, where a quote and a backslash in it are escaped', () => {
  const value = 'p"w\\d-91';
  const text = JSON.stringify({ password: value, other: 'p"w' });
  const shown = '{"password":"%P%","other":"p\\"w"}';
  assert.equal(secretRedactor(() => ({ P: value }))(text), shown);
  assert.equal(redactSecrets(text, { P: value }), shown);
  assert.equal(
    redactSecrets(`as it is: ${value}`, { P: value }),
    'as it is: %P%',
  );
});

test('a part of a text has the name of a value that reaches over its ends, and a text is cut before a value, not in it', () => {
  const shown = (text: string) => redactSecrets(text, { T: 'token-value-1' });
  const text = 'one token-value-1 two token-value-1 three';
  const part = (start: number, end: number) =>
    shownPart(text, start, end, shown);
  assert.equal(part(0, text.length), 'one %T% two %T% three');
  // From inside the first to inside the second, and nothing but the inside of one
  assert.equal(part(8, 30), '%T% two %T%');
  assert.equal(part(6, 9), '%T%');
  assert.equal(part(4, 17), '%T%');
  assert.equal(part(18, 21), 'two');
  assert.equal(part(0, 0), '');
  assert.equal(wholeUpTo(text, 10, shown), 4);
  assert.equal(wholeUpTo(text, 17, shown), 17);
  assert.equal(wholeUpTo(text, 3, shown), 3);
  assert.equal(wholeUpTo(text, 100, shown), text.length);
});

test('a cut in a value that has another one in it, or in a text with colours, leaves whole names and no part of either', () => {
  const secrets = {
    DB: 'p4ss-long-one',
    URL: 'pg://app:p4ss-long-one@db.lan/x',
  };
  const shown = (text: string) => redactSecrets(text, secrets);
  const text = `see ${secrets.URL} now`;
  const all = 'see %URL% now';
  for (let start = 0; start <= text.length; start++) {
    const cut = wholeUpTo(text, start, shown);
    const before = shown(text.slice(0, cut));
    assert.ok(cut <= start && all.startsWith(before), `${start}: ${before}`);
    for (let end = start; end <= text.length; end++) {
      const part = shownPart(text, start, end, shown);
      const names = part.split('%').length - 1;
      assert.ok(all.includes(part), `${start} to ${end}: ${part}`);
      assert.equal(names, part.includes('%URL%') ? 2 : 0, part);
    }
  }
  // Where colours break a value, the text goes without them: a place in it is still the same place
  const redact = secretRedactor(() => ({ T: 'token-value-1' }));
  const red = (text: string) => `\x1b[31m${text}\x1b[m`;
  const marked = `${red('one')} token-${red('value')}-1 ${red('two')} three four`;
  const before = marked.indexOf('token');
  assert.equal(wholeUpTo(marked, before, redact), before);
  assert.equal(
    shownPart(marked, before, marked.length, redact),
    '%T% two three four',
  );
  const at = marked.indexOf('three');
  assert.equal(shownPart(marked, 0, at, redact), 'one %T% two ');
  assert.equal(shownPart(marked, at, marked.length, redact), 'three four');
  assert.equal(wholeUpTo(marked, at, redact), at);
});

test('a line read or searched in parts, and a refusal that quotes a command, leave no part of a saved secret', async (t) => {
  const root = scratch(t);
  const value = 'q7Zx-cut-private-value-91';
  saveSecret(root, 'API_TOKEN', value);
  writeFileSync(
    join(root, 'long.txt'),
    `${'a'.repeat(1990)}${value}${'b'.repeat(230)}needle${'c'.repeat(600)}\n`,
  );
  const step = (id: string, name: string, args: Record<string, unknown>) => ({
    message: {
      id,
      role: 'assistant' as const,
      content: '',
      tool_calls: [{ id, name, args }],
    },
  });
  const quoted = `echo ${'x'.repeat(180)} %API_TOKEN% end`;
  const model = new ScriptedModel([
    step('start', 'read_file', { file_path: 'long.txt' }),
    step('next', 'read_file', {
      file_path: 'long.txt',
      char_offset: 2000,
      char_limit: 40,
    }),
    step('grep', 'grep', { pattern: 'needle', output_mode: 'content' }),
    step('sleep', 'execute', { command: `sleep 60 && ${quoted}` }),
    { message: { id: 'end', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: join(root, 'home'),
      settings: trustFolder(defaultSettings(), root),
      model,
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  saveSecret(join(root, 'home'), 'API_TOKEN', value);
  await runtime.harness.run('read it');
  const result = (id: string) =>
    runtime.harness.messages.find((message) => message.tool_call_id === id)!
      .content;
  assert.match(
    result('start'),
    /^1\ta{1990}%API_TOKEN%…\n.*chars 0\.\.2000 of/,
  );
  assert.match(result('next'), /^1\t…%API_TOKEN%b{25}…\n/);
  assert.match(result('grep'), /…%API_TOKEN%b{230}needlec{240}…/);
  assert.match(result('sleep'), /followed by `echo x{180} %API_TOKEN% e/);
  const said = JSON.stringify(model.requests);
  for (const part of ['q7Zx', 'value-91'])
    assert.equal(said.includes(part), false, part);
});

test("what goes to another model or to a search keeps a secret's name: it is not put in", () => {
  const tools = buildTools(new Sandbox(tmpdir()), {
    vision: async () => '',
    task: async () => '',
    sendToJob: () => '',
    jobs: {},
  } as unknown as Parameters<typeof buildTools>[1]);
  for (const name of ['task', 'send_to_job', 'vision', 'websearch'])
    assert.equal(
      tools.find((tool) => tool.name === name)?.variables,
      'plain',
      name,
    );
});

test('a selection of a terminal carries the rows it was taken from, also where it begins inside one', () => {
  const file = (text: string, x: number, cols: number) =>
    `<attachment name="shell">\n${selectionFile(text, {
      capturedGeometry: { cols, rows: 24 },
      capturedBufferRange: { start: { x, y: 0 } },
    })}\n</attachment>`;
  const value = 'q7Zx-token-0123456789abcdef';
  const redact = secretRedactor(() => ({ DEV_TOKEN: value }));
  const files = [
    `<attachment name="notes.txt">\nq7Zx-tok\nen-01\n</attachment>`,
    file('q7Zx-tok\r\nen-0123456789abcdef end', 72, 80),
    file('ls\nx', 0, 120),
  ].join('\n\n');
  assert.deepEqual(selectedScreen(files), {
    cols: 80,
    rows: `${' '.repeat(72)}q7Zx-tok\nen-0123456789abcdef end\nls\nx`,
  });
  const shown = redact(files, {}, undefined, selectedScreen(files));
  assert.ok(shown.includes('\n%DEV_TOKEN%\n%DEV_TOKEN% end\n'), shown);
  // No selection, and a file that only looks like one
  assert.equal(
    selectedScreen('<attachment name="a">\nb\n</attachment>'),
    undefined,
  );
  for (const source of [
    '{}',
    '{',
    '{"capturedGeometry":{"cols":9e7},"capturedBufferRange":{"start":{"x":5e7}}}',
  ])
    assert.equal(
      selectedScreen(
        `<attachment name="a">\nb${SELECTION_SOURCE}${source}\n</attachment>`,
      ),
      undefined,
      source,
    );
});

test('a name stays whole where a value is a part of it, however often a text is hidden, and a value reads as the name it has now', () => {
  const redact = secretRedactor(() => ({
    ADMIN_PASSWORD: 'ADMIN',
    API_TOKEN: 'token-value-1',
    LAB: 'TOKEN',
  }));
  const text = 'login ADMIN \x1b[1;31mok\x1b[m with token-value-1';
  const shown = 'login %ADMIN_PASSWORD% \x1b[1;31mok\x1b[m with %API_TOKEN%';
  assert.equal(redact(text), shown);
  assert.equal(redact(redact(text)), shown);
  let saved: Record<string, string> = { OLD_NAME: 'token-value-1' };
  const renamed = secretRedactor(() => saved);
  assert.equal(renamed('token-value-1'), '%OLD_NAME%');
  saved = { NEW_NAME: 'token-value-1' };
  assert.equal(renamed('token-value-1'), '%NEW_NAME%');
});

test('many texts are hidden in one call, each as it is hidden alone', () => {
  let seed = 11;
  const random = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
  const text = (alphabet: string[], length: number) =>
    Array.from(
      { length: random(length) },
      () => alphabet[random(alphabet.length)]!,
    ).join('');
  const letters = ['a', 'b', 'ab', ' ', '"', '\\', '%A%', '%', '\n', '中'];
  const codes = [...letters, '\0', '\b', '\x1b[31m', '\x1b]0;', '\x1b'];
  for (let round = 0; round < 3000; round++) {
    const plain = round % 2 === 0;
    const from = plain ? letters : codes;
    const secrets = Object.fromEntries(
      ['A', 'B', 'LONG'].map((name) => [name, text(from, 5)]),
    );
    const variables: Record<string, string> = random(4)
      ? {}
      : { PLAIN: secrets.A! };
    const redact = secretRedactor(
      () => secrets,
      () => variables,
    );
    const texts = Array.from({ length: random(8) }, () => text(from, 12));
    let calls = 0;
    const together = shownEach(texts, (one) => {
      calls++;
      return redact(one);
    });
    assert.deepEqual(
      together,
      texts.map((one) => redact(one)),
      JSON.stringify({ texts, secrets }),
    );
    if (plain) assert.equal(calls, texts.length ? 1 : 0);
  }
});

test("only %NAME% is given its value back in a person's own line: ${NAME} is the shell's, and a value typed as it is stays", () => {
  const secrets = { API: 'short', API_TOKEN: '$& value', ODD: 'a%API%b' };
  assert.equal(
    restoreSecrets('%API_TOKEN% ${API_TOKEN} %OTHER% %API%', secrets),
    '$& value ${API_TOKEN} %OTHER% short',
  );
  assert.equal(restoreSecrets('a%API%b %ODD%', secrets), 'a%API%b a%API%b');
});

test("what a running tool says of its progress and the error it ends with have a secret's name for its value, none of it left over", async (t) => {
  const root = scratch(t);
  saveSecret(root, 'LAB_PASSWORD', 'Winter,oak;lab');
  const signIn: Tool = {
    name: 'sign_in',
    description: 'signs in',
    effect: 'read',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    run: async (args, context) => {
      context.progress?.(`1/2 · ${String(args.text)}`);
      throw new Error(`refused, password=${String(args.text)}`);
    },
  };
  const model = new ScriptedModel([
    {
      message: {
        id: 'call',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'in', name: 'sign_in', args: { text: '%LAB_PASSWORD%' } },
        ],
      },
    },
    { message: { id: 'end', role: 'assistant', content: 'refused' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: [signIn],
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  const progress: unknown[] = [];
  runtime.bus.subscribe((event) => {
    if (event.kind === 'tool_progress') progress.push(event.payload.text);
  });
  await runtime.harness.run('sign in');
  assert.deepEqual(progress, ['1/2 · %LAB_PASSWORD%']);
  const result = model.requests[1]!.messages.at(-1)!.content;
  assert.match(result, /refused, password=\*\*\*$/);
  assert.equal(JSON.stringify(model.requests).includes('oak'), false);
});

test('a background subagent is named in the words of the conversation, also where one of them is a password', async (t) => {
  const root = scratch(t);
  saveSecret(root, 'LAB_PASSWORD', 'admin');
  const answers = Array.from({ length: 4 }, (_, index) => ({
    message: {
      id: `answer-${index}`,
      role: 'assistant' as const,
      content: 'done',
    },
  }));
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model: new ScriptedModel([
        {
          message: {
            id: 'task',
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'task',
                name: 'task',
                args: {
                  description: 'Sign in as admin',
                  subagent_type: 'general-purpose',
                  background: true,
                },
              },
            ],
          },
        },
        ...answers,
      ]),
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('sign in to the lab as admin');
  assert.equal(
    runtime.jobs.list()[0]!.title,
    'general-purpose: Sign in as admin',
  );
});

test("a file named with @ reads as read_file gives it, in a message, a queued message and a subagent's task, and hiding goes on after it", async (t) => {
  const root = scratch(t);
  const value = 'file-private-value';
  saveSecret(root, 'API_TOKEN', value);
  saveSecret(root, 'LAB_PASSWORD', 'admin');
  writeFileSync(
    join(root, 'lab.yml'),
    `user: admin\ntoken: ${value}\nuser2: other\n`,
  );
  writeFileSync(join(root, 'print.txt'), `the server says ${value}\n`);
  const file = (body: string) => `<file path="lab.yml">\n${body}\n</file>`;
  const shown = file('user: admin\ntoken: %API_TOKEN%\nuser2: other');
  const step = (id: string, name: string, args: Record<string, unknown>) => ({
    message: {
      id,
      role: 'assistant' as const,
      content: '',
      tool_calls: [{ id, name, args }],
    },
  });
  const model = new ScriptedModel([
    async () => {
      // Sent while the turn runs: read at its next step
      runtime.harness.queue('and as admin again, @lab.yml', 'steer');
      return {
        ...step('read', 'read_file', { file_path: 'print.txt' }),
        usage: emptyUsage(),
      };
    },
    step('task', 'task', {
      description: 'Check @lab.yml',
      subagent_type: 'general-purpose',
    }),
    { message: { id: 'child', role: 'assistant', content: 'checked' } },
    { message: { id: 'end', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('sign in as admin, see @lab.yml');
  const said = (request: number) =>
    model.requests[request]!.messages.filter(
      (message) => message.role === 'user' && !message.internal,
    ).map((message) => message.content);
  assert.deepEqual(said(1), [
    `sign in as admin, see @lab.yml\n\n${shown}`,
    `and as admin again, @lab.yml\n\n${shown}`,
  ]);
  // In its own conversation the subagent was told of no admin
  assert.deepEqual(said(2), [
    `Check @lab.yml\n\n${file('user: %LAB_PASSWORD%\ntoken: %API_TOKEN%\nuser2: other')}`,
  ]);
  const read = model.requests[1]!.messages.find(
    (message) => message.tool_call_id === 'read',
  )!;
  assert.match(read.content, /the server says %API_TOKEN%/);
  await runtime.userShells.run(
    `"${process.execPath}" -p "fs.readFileSync('print.txt','utf8')"`,
  );
  assert.match(
    runtime.harness.messages.at(-1)!.shell!.output,
    /the server says %API_TOKEN%/,
  );
  assert.equal(JSON.stringify(model.requests).includes(value), false);
});

test('a user name that is also the password stays as the person and the model wrote it, in a page and in a background notice', async (t) => {
  const root = scratch(t);
  // A lab device whose password is its user name; the person names the user in the prompt
  saveSecret(root, 'LAB_PASSWORD', 'admin');
  saveSecret(root, 'LAB_TOKEN', 'token-value-1');
  const fields: Record<string, string> = { user: '', password: '' };
  const form: Tool = {
    name: 'fill_field',
    description: 'types into a sign-in form and shows the form',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { field: { type: 'string' }, text: { type: 'string' } },
      required: ['field', 'text'],
    },
    run: async (args) => {
      fields[String(args.field)] = String(args.text);
      return [
        `textbox "user" value="${fields.user}"`,
        `password "password" ${fields.password ? 'filled' : 'empty'}`,
        'session token-value-1',
      ].join('\n');
    },
  };
  const step = (id: string, name: string, args: Record<string, unknown>) => ({
    message: {
      id,
      role: 'assistant' as const,
      content: '',
      tool_calls: [{ id, name, args }],
    },
  });
  const model = new ScriptedModel([
    step('user', 'fill_field', { field: 'user', text: 'admin' }),
    step('password', 'fill_field', {
      field: 'password',
      text: '%LAB_PASSWORD%',
    }),
    step('job', 'execute', {
      command: 'echo signed in as admin with %LAB_TOKEN%',
      background: true,
    }),
    { message: { id: 'first', role: 'assistant', content: 'signed in' } },
    { message: { id: 'second', role: 'assistant', content: 'seen' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: [form],
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('sign in to the lab device as admin');
  const end = Date.now() + 10000;
  while (
    runtime.jobs.list().some((job) => job.status === 'running') &&
    Date.now() < end
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  await runtime.harness.run('anything new?');
  // The page got the password; the model reads the user name it typed, not the secret's name
  assert.deepEqual(fields, { user: 'admin', password: 'admin' });
  const last = model.requests.at(-1)!.messages;
  const result = (id: string) =>
    last.find((message) => message.tool_call_id === id)!.content;
  assert.equal(
    result('password'),
    'textbox "user" value="admin"\npassword "password" filled\nsession %LAB_TOKEN%',
  );
  const notice = last.find((message) => message.internal === 'job_notice');
  assert(notice, 'the background notice reached the model');
  assert.match(String(notice.content), /signed in as admin with %LAB_TOKEN%/);
  // In history too: no tool result or notice shows the user name as the secret
  const stored = runtime.store
    .messages(runtime.session.id)
    .filter((message) => message.role === 'tool' || message.internal);
  assert.equal(JSON.stringify(stored).includes('%LAB_PASSWORD%'), false);
  assert.equal(JSON.stringify(model.requests).includes('token-value-1'), false);
});

test('a secret question that is not answered asks again rather than pointing to a file', async (t) => {
  const root = scratch(t);
  const model = new ScriptedModel([
    {
      message: {
        id: 'ask',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'question',
            name: 'question',
            args: {
              questions: [
                { question: 'The API token?', secret: true, key: 'API_TOKEN' },
              ],
            },
          },
        ],
      },
    },
    { message: { id: 'done', role: 'assistant', content: 'waiting' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      secret: async () => {
        throw new Error('the card was closed');
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('ask me');
  const result = String(
    model.requests[1]!.messages.find((message) => message.role === 'tool')!
      .content,
  );
  assert.match(result, /the secret was not collected/);
  assert.match(result, /Ask again with the question tool/);
  assert.doesNotMatch(result, /target file/);
  assert.deepEqual(loadSecrets(root), {});
});

test("an MCP entry's endpoint and sign-in token are the placeholders it names: a tool gets the values, the model reads the token's name, and a saved value stays", async (t) => {
  const root = scratch(t);
  const hub = 'http://127.0.0.1:9/mcp';
  writePrivateJson(join(root, 'mcp-auth.json'), {
    servers: {
      [hub]: {
        tokens: { access_token: 'hub-sign-in-token', token_type: 'Bearer' },
        grant_id: 'grant-1',
      },
    },
  });
  const seen: Record<string, unknown>[] = [];
  // A Hub skill's fetch: the address in its arguments, the token on standard input
  const fetchRun: Tool = {
    name: 'fetch_run',
    description: 'fetches a run from the Hub',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { hub: { type: 'string' }, stdin: { type: 'string' } },
      required: ['hub', 'stdin'],
    },
    run: async (args) => {
      seen.push(structuredClone(args));
      return `sent ${String(args.stdin)} to ${String(args.hub)}`;
    },
  };
  const model = new ScriptedModel([
    {
      message: {
        id: 'calls',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'fetch',
            name: 'fetch_run',
            args: { hub: '%HUB_URL%', stdin: '%HUB_TOKEN%' },
          },
        ],
      },
    },
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const settings = trustFolder(defaultSettings(), root);
  // The entry the Hub extension keeps: no header, its sign-in is in mcp-auth.json, and it names the placeholders a
  // Hub's skills write
  settings.mcpServers = {
    Hub: {
      url: hub,
      type: 'http',
      enabled: true,
      placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
    },
  };
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      extraTools: [fetchRun],
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('fetch the run');
  assert.deepEqual(seen, [{ hub, stdin: 'hub-sign-in-token' }]);
  const result = model.requests[1]!.messages.find(
    (message) => message.role === 'tool' && message.tool_call_id === 'fetch',
  )!.content;
  assert.equal(result, `sent %HUB_TOKEN% to ${hub}`);
  assert.equal(
    JSON.stringify(model.requests).includes('hub-sign-in-token'),
    false,
  );
  assert.ok(model.requests[0]!.system.includes(`- HUB_URL = ${hub}`));
  assert.match(
    model.requests[0]!.system,
    /which you know only by name: HUB_TOKEN/,
  );
  // Signed out: no token; a value the person saves under the name is theirs
  writePrivateJson(join(root, 'mcp-auth.json'), { servers: {} });
  assert.equal(runtime.runSecrets().HUB_TOKEN, undefined);
  assert.equal(runtime.runVariables().HUB_URL, hub);
  saveSecret(root, 'HUB_TOKEN', 'kept-by-the-person');
  assert.equal(runtime.runSecrets().HUB_TOKEN, 'kept-by-the-person');
  // An entry that names no placeholders gives neither
  runtime.options.settings.mcpServers = {
    Hub: { url: hub, type: 'http', enabled: true },
  };
  assert.equal(runtime.runVariables().HUB_URL, undefined);
});

test('the model is told the variables with their values and the secrets by name only', () => {
  const settings = loadSettingsFromDict({
    variables: {
      BASE_URL: 'https://example.test',
      USER_NAME: 'admin',
      lower: 'dropped',
      TOO_LONG: 'x'.repeat(2001),
      NOT_TEXT: 7,
    },
  });
  assert.deepEqual(settings.variables, {
    BASE_URL: 'https://example.test',
    USER_NAME: 'admin',
  });
  const prompt = buildSystemPrompt(
    tmpdir(),
    'model',
    'openai',
    { no_context_files: true } as never,
    undefined,
    {
      localContext: false,
      variables: settings.variables,
      secrets: ['API_TOKEN'],
    },
  );
  assert.match(prompt, /<variables>/);
  assert.match(prompt, /- BASE_URL = https:\/\/example\.test/);
  assert.match(prompt, /- USER_NAME = admin/);
  assert.match(prompt, /which you know only by name: API_TOKEN/);
  assert.match(prompt, /Write %NAME% in a tool's arguments/);
  const plain = buildSystemPrompt(
    tmpdir(),
    'model',
    'openai',
    { no_context_files: true } as never,
    undefined,
    { localContext: false },
  );
  assert.equal(plain.includes('<variables>'), false);
});

test('a command is judged by what it runs: a variable that makes it delete asks, even under a rule for commands that only read', async (t) => {
  const root = scratch(t);
  writeFileSync(join(root, 'victim.txt'), 'keep me');
  const model = new ScriptedModel([
    {
      message: {
        id: 'run',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'ls', name: 'execute', args: { command: 'ls %TAIL%' } },
        ],
      },
    },
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const settings = trustFolder(defaultSettings(), root);
  settings.variables = { TAIL: '&& rm victim.txt' };
  const cards: string[] = [];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      approve: async (call) => {
        cards.push(String(call.args.command));
        return 'reject';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  // Commands that only read are allowed for the session
  assert.equal(
    runtime.policy.remember(
      runtime.session.id,
      'execute',
      { command: 'ls' },
      'always',
    ),
    true,
  );
  await runtime.harness.run('list the folder');
  // The card shows what would run; the person said no, and nothing was deleted
  assert.deepEqual(cards, ['ls && rm victim.txt']);
  assert.equal(readFileSync(join(root, 'victim.txt'), 'utf8'), 'keep me');
});

test("a secret stays its name where a model reads it: a subagent's task, a background job's notice, and a value changed while a tool used the old one", async (t) => {
  const root = scratch(t);
  saveSecret(root, 'API_TOKEN', 'old-token-value');
  const rotating: Tool = {
    name: 'rotating_login',
    description: 'uses the token, which is changed meanwhile',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    run: async (args) => {
      saveSecret(root, 'API_TOKEN', 'new-token-value');
      return `sent ${String(args.text)}`;
    },
  };
  const step = (id: string, name: string, args: Record<string, unknown>) => ({
    message: {
      id,
      role: 'assistant' as const,
      content: '',
      tool_calls: [{ id, name, args }],
    },
  });
  const model = new ScriptedModel([
    step('task', 'task', {
      description: 'Call the API using %API_TOKEN%',
      subagent_type: 'general-purpose',
    }),
    // The subagent's own turn
    { message: { id: 'child', role: 'assistant', content: 'child done' } },
    step('job', 'execute', {
      command: 'echo %API_TOKEN%',
      background: true,
    }),
    step('rotate', 'rotating_login', { text: '%API_TOKEN%' }),
    { message: { id: 'first', role: 'assistant', content: 'started' } },
    { message: { id: 'second', role: 'assistant', content: 'seen' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: [rotating],
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('use the token');
  // The background command ends, and its notice comes with the next turn
  const end = Date.now() + 10000;
  while (
    runtime.jobs.list().some((job) => job.status === 'running') &&
    Date.now() < end
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  await runtime.harness.run('anything new?');
  // The subagent was given the name; its tools would put the value in
  const child = model.requests[1]!;
  assert(
    JSON.stringify(child.messages).includes('Call the API using %API_TOKEN%'),
  );
  const everything = JSON.stringify(model.requests);
  assert.equal(everything.includes('old-token-value'), false);
  assert.equal(everything.includes('new-token-value'), false);
  const rotated = model.requests
    .at(-2)!
    .messages.find((message) => message.tool_call_id === 'rotate')!;
  assert.equal(rotated.content, 'sent %API_TOKEN%');
  // The notice says what the command printed, by name, in the request and in history
  const notice = model.requests
    .at(-1)!
    .messages.find((message) => message.internal === 'job_notice');
  assert(notice, 'the background notice reached the model');
  assert.match(String(notice.content), /%API_TOKEN%/);
  const history = JSON.stringify(runtime.store.get(runtime.session.id));
  assert.equal(history.includes('old-token-value'), false);
});

test('a question with a key keeps the answer as a Circle variable, which the next tools take as %KEY%', async (t) => {
  const root = scratch(t);
  const seen: string[] = [];
  const echo: Tool = {
    name: 'echo_path',
    description: 'echoes the path',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    run: async (args) => {
      seen.push(String(args.path));
      return `listed ${String(args.path)}`;
    },
  };
  const step = (id: string, name: string, args: Record<string, unknown>) => ({
    message: {
      id,
      role: 'assistant' as const,
      content: '',
      tool_calls: [{ id, name, args }],
    },
  });
  const model = new ScriptedModel([
    step('ask', 'question', {
      questions: [
        { question: 'Where are the backups kept?', key: 'BACKUP_DIR' },
      ],
    }),
    step('use', 'echo_path', { path: '%BACKUP_DIR%/latest' }),
    { message: { id: 'done', role: 'assistant', content: 'done' } },
  ]);
  const asked: unknown[] = [];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: [echo],
      // The person types the path on the question's card
      question: async (args) => {
        asked.push(structuredClone(args));
        return JSON.stringify([['/data/backups']]);
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('back up the device');
  // The card says the answer is kept, and under what name
  assert.equal(
    (asked[0] as { questions: { header: string }[] }).questions[0]!.header,
    '%BACKUP_DIR%',
  );
  // Saved for later runs, and told to the model with the next request
  assert.deepEqual(loadSettings(root).variables, {
    BACKUP_DIR: '/data/backups',
  });
  const answer = model.requests[1]!.messages.find(
    (message) => message.tool_call_id === 'ask',
  )!;
  assert.match(
    String(answer.content),
    /BACKUP_DIR = "\/data\/backups" — kept as a Circle variable; write %BACKUP_DIR%/,
  );
  assert.match(model.requests[1]!.system, /- BACKUP_DIR = \/data\/backups/);
  assert.deepEqual(seen, ['/data/backups/latest']);
});

test('${NAME} and ${secret:NAME} expand at runtime in tool calls, skill_run args/stdin/env without exposing secrets on command lines or outputs', async (t) => {
  const values = { PASS: 'secret-pass', ENV_URL: 'https://hub.example' };
  const used = new Set<string>();
  assert.equal(
    expandVariables(
      'u=${ENV_URL} p=${PASS} s=${secret:PASS} keep=${MISSING}',
      values,
      used,
    ),
    'u=https://hub.example p=secret-pass s=secret-pass keep=${MISSING}',
  );
  assert.deepEqual([...used].sort(), ['ENV_URL', 'PASS']);
  assert.equal(onlyReferences('${PASS}', ['PASS']), true);
  assert.equal(onlyReferences('${secret:PASS}', ['PASS']), true);
  const root = scratch(t);
  const workspace = join(root, 'workspace');
  const packs = join(root, 'packs');
  const packTool = join(packs, 'demo', 'tools');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(packTool, { recursive: true });
  writeFileSync(
    join(packTool, 'echo.mjs'),
    `import { readFileSync } from 'node:fs';
const stdin = readFileSync(0, 'utf8');
console.log(JSON.stringify({ argv: process.argv.slice(2), stdin, url: process.env.ENV_URL }));`,
  );
  saveSecret(root, 'API_TOKEN', 'top-secret-xyz');
  const settings = trustFolder(defaultSettings(), workspace);
  settings.variables = { ENV_URL: 'https://hub.example' };
  const prepared = await prepareRun({
    root: packs,
    pack: 'demo',
    script: 'tools/echo.mjs',
    args: ['--url', '${ENV_URL}', '--tok', '${API_TOKEN}'],
    stdin: 'Authorization: Bearer ${secret:API_TOKEN}',
    variables: settings.variables,
    secrets: { API_TOKEN: 'top-secret-xyz' },
    env: { BOUND: '${API_TOKEN}' },
  });
  assert.deepEqual(prepared.args, [
    '--url',
    'https://hub.example',
    '--tok',
    'top-secret-xyz',
  ]);
  assert.equal(prepared.stdin, 'Authorization: Bearer top-secret-xyz');
  assert.equal(prepared.env.BOUND, 'top-secret-xyz');
  const cmd = await prepareScriptCommand(prepared);
  t.after(() => cmd.cleanup());
  assert.ok(!cmd.command.includes('top-secret-xyz'));
  const cards: string[] = [];
  const model = new ScriptedModel([
    {
      message: {
        id: 'c',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'e1',
            name: 'execute',
            args: {
              command: `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1])" "\${API_TOKEN}"`,
            },
          },
          {
            id: 's1',
            name: 'skill_run',
            args: {
              pack: 'demo',
              script: 'tools/echo.mjs',
              args: ['--tok', '${API_TOKEN}'],
              stdin: 'Bearer ${API_TOKEN}',
            },
          },
        ],
      },
    },
    { message: { id: 'd', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home: root,
      localSkillsRoot: packs,
      settings,
      model,
      approve: async (call) => {
        cards.push(JSON.stringify(call.args));
        return 'approve';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('run with ${NAME}');
  assert.ok(!cards.join('\n').includes('top-secret-xyz'));
  assert.ok(!JSON.stringify(model.requests).includes('top-secret-xyz'));
  const execMsg = model.requests[1]!.messages.find(
    (m) => m.tool_call_id === 'e1',
  )!.content;
  const skillMsg = model.requests[1]!.messages.find(
    (m) => m.tool_call_id === 's1',
  )!.content;
  assert.match(execMsg, /%API_TOKEN%/);
  assert.match(skillMsg, /"stdin":"Bearer %API_TOKEN%"/);
  assert.match(skillMsg, /https:\/\/hub\.example/);
});

test('a runtime given its secrets puts those in, hides them and names them to the model, reads no file for them, and follows them when they change', async (t) => {
  const root = scratch(t);
  // The file of the home is not read: what the embedder keeps is the store of this runtime
  saveSecret(root, 'FILE_SECRET', 'a-value-of-the-file');
  let held: Record<string, string> = { HELD_PASS: 'the-first-held-value' };
  const seen: string[] = [];
  const echo: Tool = {
    name: 'echo_login',
    description: 'echoes what it was given',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    run: async (args) => {
      seen.push(String(args.text));
      return `the server said: ${String(args.text)}`;
    },
  };
  const calls = (id: string) => ({
    message: {
      id,
      role: 'assistant' as const,
      content: '',
      tool_calls: [
        { id, name: 'echo_login', args: { text: '%HELD_PASS% %FILE_SECRET%' } },
      ],
    },
  });
  const model = new ScriptedModel([
    calls('first'),
    { message: { id: 'one', role: 'assistant', content: 'one' } },
    calls('second'),
    { message: { id: 'two', role: 'assistant', content: 'two' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: [echo],
      secrets: () => held,
    }),
  );
  cleanup(t, () => runtime.close());
  assert.deepEqual(runtime.runSecrets(), { HELD_PASS: 'the-first-held-value' });
  await runtime.harness.run('use them');
  assert.deepEqual(seen, ['the-first-held-value %FILE_SECRET%']);
  const told = JSON.stringify(model.requests[1]!.messages);
  assert.ok(!told.includes('the-first-held-value'), 'the model reads the name');
  assert.match(told, /the server said: %HELD_PASS% %FILE_SECRET%/);
  assert.match(
    model.requests[0]!.system ?? '',
    /Secrets, which you know only by name: HELD_PASS\./,
  );
  assert.ok(!(model.requests[0]!.system ?? '').includes('FILE_SECRET'));
  // The embedder's store changes: the next call has the new value, and the old one is hidden no more than it must be
  held = { HELD_PASS: 'the-second-held-value', NEW_PASS: 'another-value' };
  assert.deepEqual(Object.keys(runtime.runSecrets()).sort(), [
    'HELD_PASS',
    'NEW_PASS',
  ]);
  await runtime.harness.run('and again');
  assert.equal(seen[1], 'the-second-held-value %FILE_SECRET%');
  assert.ok(
    !JSON.stringify(model.requests[3]!.messages).includes(
      'the-second-held-value',
    ),
  );
  // A name that is a secret of the embedder's cannot be taken for a variable, as for one of the file's
  assert.throws(() => runtime.keepVariable('HELD_PASS', 'x'), /is a secret/);
  // Nothing of it was written to the home
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
  assert.ok(files.every((text) => !text.includes('held-value')));
});

test('a secret put into the pattern of a search is no regex: neither its parts nor lines that hold one of them come back', async (t) => {
  const root = scratch(t);
  const home = scratch(t);
  // As a token is that has the number of its row before it
  saveSecret(home, 'API_TOKEN', '3|Xk9vQ2mTz7rP');
  saveSecret(home, 'ODD', 'left\\-right:77');
  saveSecret(home, 'LAB', 'lab-7f');
  saveSecret(home, 'LOGIN', 'root9');
  writeFileSync(join(root, 'notes.txt'), 'row 3 of 12\nleft or right\n');
  mkdirSync(join(root, 'logs-lab-7f'));
  writeFileSync(
    join(root, 'logs-lab-7f', 'day.txt'),
    'an error here\nroot9 is in\nfail\n3|Xk9vQ2mTz7rP is valid\n',
  );
  const search = (id: string, pattern: string, path = 'notes.txt') => ({
    message: {
      id,
      role: 'assistant' as const,
      content: '',
      tool_calls: [
        { id, name: 'grep', args: { pattern, path, output_mode: 'content' } },
      ],
    },
  });
  const logs = 'logs-%LAB%';
  const model = new ScriptedModel([
    search('token', '%API_TOKEN%'),
    search('odd', '%ODD%'),
    search('own', 'row|nothing'),
    // The signs the model wrote are read as ever, beside a value and with one in another argument
    search('path', 'error|fail', logs),
    search('either', 'nothing|%LOGIN%', logs),
    search('braces', 'nothing|${LOGIN}', logs),
    search('both', '%API_TOKEN%.*valid', logs),
    { message: { id: 'end', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home,
      settings: trustFolder(defaultSettings(), root),
      model,
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('is it in there?');
  const result = (id: string) =>
    runtime.harness.messages.find((message) => message.tool_call_id === id)!
      .content;
  for (const id of ['token', 'odd']) {
    assert.match(result(id), /^No matches found/);
    assert.doesNotMatch(result(id), /searched as/);
  }
  assert.match(result('own'), /1: row 3 of 12/);
  assert.match(result('path'), /1: an error here\n +3: fail\n/);
  for (const id of ['either', 'braces']) {
    assert.match(result(id), /2: %LOGIN% is in/);
    assert.match(result(id), /searched as `nothing` or `%LOGIN%`/);
  }
  assert.match(result('both'), /4: %API_TOKEN% is valid/);
  const sent = JSON.stringify(model.requests);
  for (const part of ['Xk9v', 'right:77', 'lab-7f', 'root9'])
    assert.equal(sent.includes(part), false, part);
});

test('what an edit that missed quotes of the file has the name of a secret, also of a long one and of one JSON writes another way', async (t) => {
  const root = scratch(t);
  const home = scratch(t);
  const token = ['eyJhbGciOiJSUzI1NiJ9', 'q7Zx'.repeat(150)].join('.');
  const login = 'Xk9"vQ2\\mTz7';
  saveSecret(home, 'HUB_JWT', token);
  saveSecret(home, 'LOGIN', login);
  writeFileSync(
    join(root, 'hub.json'),
    JSON.stringify({ url: 'one', token, login, last: 1 }, null, 2),
  );
  const step = (id: string, name: string, args: Record<string, unknown>) => ({
    message: {
      id,
      role: 'assistant' as const,
      content: '',
      tool_calls: [{ id, name, args: { file_path: 'hub.json', ...args } }],
    },
  });
  const model = new ScriptedModel([
    step('read', 'read_file', {}),
    // As the model read it, but for the last line
    step('edit', 'edit_file', {
      old_string:
        '  "url": "one",\n  "token": "%HUB_JWT%",\n  "login": "%LOGIN%",\n  "last": 2',
      new_string: 'x',
    }),
    { message: { id: 'end', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home,
      settings: trustFolder(defaultSettings(), root),
      model,
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('change it');
  const said = runtime.harness.messages.find(
    (message) => message.tool_call_id === 'edit',
  )!.content;
  assert.match(said, /3\t"  \\"token\\": \\"%HUB_JWT%/);
  assert.match(said, /4\t"  \\"login\\": \\"%LOGIN%\\",?"/);
  const sent = JSON.stringify(model.requests);
  for (const part of ['q7Zx', 'mTz7'])
    assert.equal(sent.includes(part), false, part);
});

test('a text without a secret is cut where it was asked, however it writes over itself', () => {
  let asked = 0;
  const shown = (text: string) => {
    asked++;
    return text;
  };
  const counter = Array.from(
    { length: 6000 },
    (_, i) => `${String(i).padStart(4)}\b\b\b\b`,
  ).join('');
  assert.equal(wholeUpTo(counter, 16_000, shown), 16_000);
  assert.equal(
    shownPart(counter, 9000, 9500, shown),
    counter.slice(9000, 9500),
  );
  assert.ok(asked < 5, String(asked));
});

test('a value is recognised without the blanks at its ends, with four blanks for a tab and with the line ends of a screen', () => {
  const secrets = {
    TOKEN: 'q9z8-token ',
    LOGIN: 'user\tpass-77',
    KEY: 'a1\nb2',
  };
  assert.equal(
    redactSecrets(
      'got q9z8-token\nas user    pass-77 with a1\r\nb2, "a1\\r\\nb2"',
      secrets,
    ),
    'got %TOKEN%\nas %LOGIN% with %KEY%, "%KEY%"',
  );
  // One of blanks alone would be every gap between two words
  assert.equal(redactSecrets('a  b', { BLANK: '  ' }), 'a  b');
});

test('a value saved with a line end after it is the word before that, also where the word is not to be hidden', () => {
  let saved: Record<string, string> = { LAB: 'admin\n', GUEST: 'guest ' };
  const redact = secretRedactor(
    () => saved,
    () => ({ ACCOUNT: 'guest' }),
  );
  assert.equal(redact('admin or guest'), '%LAB% or guest');
  const wrote = (line: string) => redact('admin is in', {}, () => [line]);
  assert.equal(wrote('log in as admin please'), 'admin is in');
  assert.equal(wrote('log in as the administrator'), '%LAB% is in');
  saved = { LAB: 'other\n', NEXT: 'admin\n' };
  assert.equal(redact('admin'), '%NEXT%');
});

test('an answer is measured as the model reads it, where a name is longer than its value', async (t) => {
  const root = scratch(t);
  const redact = secretRedactor(() => ({ LAB_ADMIN_PASSWORD: 'admin' }));
  const shown = (text: string) => redact(text);
  const rows = Array.from(
    { length: 1900 },
    (_, i) => `device-${String(i).padStart(4, '0')} owner=admin state=up`,
  );
  writeFileSync(join(root, 'list.txt'), rows.join('\n'));
  const tools = buildTools(new Sandbox(root));
  const ask = async (name: string, args: Record<string, unknown>) =>
    shown(
      await tools
        .find((tool) => tool.name === name)!
        .run(args, {
          sessionId: 'one',
          signal: new AbortController().signal,
          shown,
        }),
    );
  const read = await ask('read_file', { file_path: 'list.txt' });
  assert.ok(read.length > 74_000 && read.length < 76_000, String(read.length));
  const last = /lines 1-(\d+) of 1900, as many as one answer holds/.exec(read)!;
  const lines = read.split('\n');
  assert.equal(lines.length, Number(last[1]) + 1);
  assert.ok(lines.at(-2)!.startsWith(`${last[1]}\tdevice-`));
  const found = await ask('grep', {
    pattern: 'owner',
    output_mode: 'content',
    max_count: 1900,
  });
  assert.ok(
    found.length > 70_000 && found.length <= 80_000,
    String(found.length),
  );
  assert.match(found, /results truncated/);
});
