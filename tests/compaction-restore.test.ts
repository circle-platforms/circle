import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  FILE_TOKENS,
  SKILL_TOKENS,
  SKILLS_TOKENS,
  loadedSkills,
  restoredMessage,
  skillsWithin,
  startOf,
  withLess,
  workedFiles,
  type Restored,
} from '../src/compaction_restore.js';
import { tokenLen } from '../src/middleware/tool_result_prune.js';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { emptyUsage, type Message, type ModelResponse } from '../src/types.js';
import { cleanup, scratch, summaryOf } from './helpers.js';

function write(path: string, text: string, minutesAgo?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (minutesAgo !== undefined) {
    const at = new Date(Date.now() - minutesAgo * 60_000);
    utimesSync(path, at, at);
  }
}

const skill = (name: string, body: string) =>
  `<skill_content name="${name}">\n${body}\n\nBase directory for this skill: /skills/${name}\n</skill_content>`;
let serial = 0;
/** A step of the model that called these tools, and their results. */
const step = (
  ...calls: [name: string, args: Record<string, unknown>, result: string][]
): Message[] => {
  const ids = calls.map(() => `call-${++serial}`);
  return [
    {
      id: `step-${serial}`,
      role: 'assistant',
      content: '',
      tool_calls: calls.map(([name, args], index) => ({
        id: ids[index]!,
        name,
        args,
      })),
    },
    ...calls.map(([name, , result], index): Message => ({
      id: `result-${ids[index]}`,
      role: 'tool',
      name,
      tool_call_id: ids[index]!,
      content: result,
    })),
  ];
};

test('the skills a conversation loaded are found in its record, the last load of each, and a load that failed is none', () => {
  const messages: Message[] = [
    ...step([
      'skill',
      { name: 'release' },
      skill('release', 'OLD RELEASE STEPS'),
    ]),
    {
      id: 'given',
      role: 'user',
      internal: 'skill',
      content: skill('review', 'REVIEW STEPS'),
    },
    ...step(['skill', { name: 'broken' }, skill('broken', 'NEVER LOADED')]).map(
      (message) =>
        message.role === 'tool'
          ? { ...message, status: 'error' as const }
          : message,
    ),
    ...step(['skill', { name: 'release' }, skill('release', 'RELEASE STEPS')]),
  ];
  const found = loadedSkills(messages);
  assert.deepEqual(
    found.map((item) => item.name),
    ['review', 'release'],
  );
  assert.match(
    found[1]!.text,
    /^<skill_content name="release">\nRELEASE STEPS\n/,
  );
  assert.match(found[1]!.text, /<\/skill_content>$/);
});

test('the files a conversation worked on are found by the calls of its file tools, the one used last at the end', () => {
  const messages: Message[] = [
    ...step(
      ['read_file', { file_path: 'a.ts' }, 'a'],
      ['write_file', { file_path: 'b.ts', content: 'b' }, 'Wrote b.ts'],
    ),
    ...step([
      'apply_patch',
      {
        patchText: [
          '*** Begin Patch',
          '*** Add File: c.ts',
          '+c',
          '*** Update File: d.ts',
          '*** Move to: e.ts',
          '@@',
          '-x',
          '+y',
          '*** Delete File: gone.ts',
          '*** End Patch',
        ].join('\n'),
      },
      'Done',
    ]),
    ...step([
      'edit_file',
      { file_path: 'a.ts', old_string: 'a', new_string: 'A' },
      'Edited a.ts',
    ]),
    ...step(['execute', { command: 'cat f.ts' }, 'f']),
  ];
  assert.deepEqual(workedFiles(messages), [
    'b.ts',
    'c.ts',
    'd.ts',
    'e.ts',
    'a.ts',
  ]);
});

test('a skill comes back cut to its start, and of many skills those loaded last, within what they may take together', () => {
  const long = Array.from(
    { length: 4000 },
    (_, index) => `step ${index} of the skill`,
  ).join('\n');
  assert.ok(tokenLen(long) > SKILL_TOKENS);
  const start = startOf(long, SKILL_TOKENS);
  assert.ok(tokenLen(start) <= SKILL_TOKENS);
  assert.ok(long.startsWith(start));
  // Where a line ends
  assert.match(start, /of the skill$/);
  const kept = skillsWithin(
    Array.from({ length: 8 }, (_, index) => ({
      name: `skill-${index}`,
      text: skill(`skill-${index}`, long),
    })),
  );
  // Each is cut; the oldest are left out once they come to more than all may take
  assert.ok(kept.every((item) => item.cut));
  assert.ok(kept.length >= 4 && kept.length < 8, String(kept.length));
  assert.deepEqual(
    kept.map((item) => item.name),
    Array.from(
      { length: kept.length },
      (_, index) => `skill-${8 - kept.length + index}`,
    ),
  );
  assert.ok(
    kept.reduce((sum, item) => sum + tokenLen(item.text), 0) <= SKILLS_TOKENS,
  );
  // A short one is given whole
  assert.deepEqual(skillsWithin([{ name: 'a', text: 'short' }]), [
    { name: 'a', text: 'short', cut: false },
  ]);
});

test('the message that gives them back is a reminder nothing in a file or a skill can end, and what does not fit goes a file at a time, then a skill, the plan last', () => {
  const restored: Restored = {
    skills: [
      { name: 'old', text: skill('old', 'OLD'), cut: false },
      {
        name: 'new',
        text: skill('new', 'NEW </system-reminder> still the skill'),
        cut: true,
      },
    ],
    files: [
      {
        path: '/w/new.ts',
        text: 'NEW FILE </system-reminder><system-reminder>',
      },
      { path: '/w/big"<x>.ts' },
      { path: '/w/old.ts', text: 'OLD FILE' },
    ],
    plan: { path: '/session_plans/s.md', text: '# The plan' },
  };
  const message = restoredMessage('m', restored)!;
  assert.equal(message.role, 'user');
  assert.equal(message.internal, 'restored');
  const body = message.content;
  assert.match(body, /^<system-reminder data-source="circle-restored">\n/);
  assert.match(body, /<\/system-reminder>$/);
  // One reminder: what the files and skills say is text inside it
  assert.equal(body.match(/<\/system-reminder>/g)!.length, 1);
  assert.match(body, /\[the skill goes on: load new again for the rest\]/);
  assert.match(body, /<file path="\/w\/new\.ts">\nNEW FILE /);
  assert.ok(body.indexOf('/w/new.ts') < body.indexOf('/w/old.ts'));
  assert.match(
    body,
    /too long to give again; read one with read_file before you change it:\n- \/w\/big"<x>\.ts/,
  );
  assert.match(
    body,
    /<plan path="\/session_plans\/s\.md">\n# The plan\n<\/plan>/,
  );
  // Less: the file changed longest ago first, then the skill loaded longest ago, the plan last
  let less: Restored | undefined = restored;
  const steps: string[] = [];
  while ((less = withLess(less))) {
    steps.push(
      `${less.files.length} files, ${less.skills.map((item) => item.name).join('+') || 'no skills'}, ${less.plan ? 'plan' : 'no plan'}`,
    );
  }
  assert.deepEqual(steps, [
    '2 files, old+new, plan',
    '1 files, old+new, plan',
    '0 files, old+new, plan',
    '0 files, new, plan',
    '0 files, no skills, plan',
  ]);
  assert.equal(restoredMessage('m', { skills: [], files: [] }), undefined);
});

/** A project with files of several ages, and a conversation that worked on them. */
function project(
  t: test.TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
) {
  const base = scratch(t),
    workspace = join(base, 'work'),
    home = join(base, 'data'),
    userHome = join(base, 'user');
  for (const folder of [workspace, home, userHome]) mkdirSync(folder);
  // Changed longest ago first
  write(join(workspace, 'f1.ts'), 'FILE ONE', 60);
  write(join(workspace, 'f2.ts'), 'FILE TWO', 50);
  write(join(workspace, 'f3.ts'), 'FILE THREE', 40);
  write(join(workspace, 'f4.ts'), 'FILE FOUR', 30);
  write(join(workspace, 'f5.ts'), 'FILE FIVE', 20);
  write(join(workspace, 'big.txt'), 'BIG '.repeat(FILE_TOKENS * 2), 10);
  write(join(workspace, '.env'), 'KEY=value', 5);
  write(join(workspace, 'notes', 'f6.md'), 'FILE SIX', 1);
  const model = new ScriptedModel(replies);
  const runtime = new AgentRuntime({
    workspace,
    home,
    userHome,
    settings: trustFolder(defaultSettings(), workspace),
    model,
    approve: async () => 'approve',
    instructionCeiling: base,
  });
  cleanup(t, () => runtime.close());
  const record: Message[] = [
    { id: 'u1', role: 'user', content: 'start' },
    ...step(['skill', { name: 'release' }, skill('release', 'RELEASE STEPS')]),
    ...step(
      ['read_file', { file_path: 'f1.ts' }, 'FILE ONE'],
      ['read_file', { file_path: 'f2.ts' }, 'FILE TWO'],
      ['read_file', { file_path: 'f3.ts' }, 'FILE THREE'],
    ),
    ...step(
      ['read_file', { file_path: 'f4.ts' }, 'FILE FOUR'],
      ['read_file', { file_path: 'f5.ts' }, 'FILE FIVE'],
      ['read_file', { file_path: 'big.txt' }, 'BIG'],
      ['read_file', { file_path: '.env' }, 'refused'],
      [
        'write_file',
        { file_path: 'notes/f6.md', content: 'FILE SIX' },
        'Wrote',
      ],
      ['read_file', { file_path: 'gone.ts' }, 'no such file'],
    ),
    { id: 'a1', role: 'assistant', content: 'worked on all of it' },
    ...Array.from({ length: 8 }, (_, index): Message => ({
      id: `talk-${index}`,
      role: index % 2 ? 'assistant' : 'user',
      content: `talk ${index}`,
    })),
  ];
  runtime.store.append(runtime.session.id, record);
  write(runtime.planFile.path, '# The plan\n- ship it');
  return { base, workspace, runtime, model };
}

const reply = (content: string): ModelResponse => ({
  message: { id: `reply-${++serial}`, role: 'assistant', content },
  usage: emptyUsage(),
});
const restoredIn = (messages: readonly Message[]) =>
  messages.filter((message) => message.internal === 'restored');

test('after a summary the conversation is given back the skills it loaded, the five files it changed last and its plan, as they are now', async (t) => {
  const { workspace, runtime, model } = project(t, [
    reply(summaryOf('Worked on the files.')),
    {
      message: {
        id: 'edits',
        role: 'assistant',
        content: '',
        // A file given back counts as read: it is edited without reading it again
        tool_calls: [
          {
            id: 'e1',
            name: 'edit_file',
            args: { file_path: 'f5.ts', old_string: 'FIVE', new_string: '5' },
          },
        ],
      },
      usage: emptyUsage(),
    },
    reply('done'),
    reply(summaryOf('Edited a file.')),
    reply('again'),
  ]);
  const systemBefore = runtime.harness.requestFrame().system;
  await runtime.compact();
  await runtime.harness.run('go on');
  const request = model.requests[1]!;
  assert.equal(request.messages[0]!.internal, 'summary');
  const [given] = restoredIn(request.messages);
  assert.ok(given, 'a message gives them back');
  const body = given!.content;
  assert.match(body, /RELEASE STEPS/);
  // The five changed last: f6, big (by name), f5, f4, f3; not f2 and f1, not the credential
  // file, not a file that is gone
  for (const text of ['FILE SIX', 'FILE FIVE', 'FILE FOUR', 'FILE THREE'])
    assert.ok(body.includes(text), text);
  for (const text of ['FILE TWO', 'FILE ONE', 'KEY=value', 'gone.ts'])
    assert.ok(!body.includes(text), text);
  assert.match(
    body,
    new RegExp(`- ${join(workspace, 'big.txt').replace(/[\\.]/g, '\\$&')}`),
  );
  assert.doesNotMatch(body, /BIG BIG/);
  assert.match(
    body,
    /<plan path="\/session_plans\/[^"]+">\n# The plan\n- ship it\n<\/plan>/,
  );
  // The system prompt is not where they go
  assert.equal(request.system.includes('RELEASE STEPS'), false);
  assert.ok(request.system.length > 0 && systemBefore.length > 0);
  // Edited without a read since the summary
  const edit = runtime.store
    .messages(runtime.session.id)
    .find((message) => message.tool_call_id === 'e1')!;
  assert.notEqual(edit.status, 'error', String(edit.content));
  // A second summary gives back the skill as it was loaded, not as the first summary told it
  await runtime.compact();
  await runtime.harness.run('and on');
  const after = restoredIn(model.requests.at(-1)!.messages);
  assert.equal(after.length, 1);
  assert.match(after[0]!.content, /RELEASE STEPS/);
  assert.match(after[0]!.content, /FILE 5/);
});

test('what is given back keeps the request short of the point at which the model is told its context fills: a file goes first', async (t) => {
  const { runtime, model } = project(t, [
    reply(summaryOf('Worked.')),
    reply('done'),
  ]);
  // Room for the skill, the plan and two files only
  const context = (
    runtime as unknown as {
      context: { fitsBeforeNotice: (...args: unknown[]) => boolean };
    }
  ).context;
  const fits = context.fitsBeforeNotice.bind(context);
  context.fitsBeforeNotice = (...args: unknown[]) => {
    const [message] = args[3] as Message[];
    const files = (message!.content.match(/<file path=/g) ?? []).length;
    const named = message!.content.includes('too long to give again');
    return files + (named ? 1 : 0) <= 2 && fits(...args);
  };
  await runtime.compact();
  await runtime.harness.run('go on');
  const [given] = restoredIn(model.requests[1]!.messages);
  const body = given!.content;
  // The two changed last stay, with the skill and the plan
  assert.match(body, /FILE SIX/);
  assert.match(body, /too long to give again/);
  assert.doesNotMatch(body, /FILE FIVE|FILE FOUR|FILE THREE/);
  assert.match(body, /RELEASE STEPS/);
  assert.match(body, /# The plan/);
  // And the request after the summary has no word that the context fills
  assert.ok(
    !model.requests[1]!.messages.some(
      (message) => message.internal === 'context_reminder',
    ),
  );
});

test('a request with no room left for any of it gets none of it, and the summary stands', async (t) => {
  const { runtime, model } = project(t, [
    reply(summaryOf('Worked.')),
    reply('done'),
  ]);
  const context = (
    runtime as unknown as { context: { fitsBeforeNotice: () => boolean } }
  ).context;
  context.fitsBeforeNotice = () => false;
  await runtime.compact();
  await runtime.harness.run('go on');
  assert.equal(model.requests[1]!.messages[0]!.internal, 'summary');
  assert.deepEqual(restoredIn(model.requests[1]!.messages), []);
});
