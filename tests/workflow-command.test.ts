import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  workflowCommandPreview,
  workflowLabelText,
  workflowOutputPreview,
} from '../src/workflow_command.js';

test('a command is shown with what it works on, without its stdin, and the real command is not rewritten', () => {
  const base =
    "node '/tmp/build step/tools/render.ts' --source 'large project' --batch 1";
  for (const suffix of [
    " <<'END'\nprivate input\nEND",
    " <<< 'private input'",
    ' < private.file',
    '  \nother command',
  ])
    assert.equal(
      workflowCommandPreview(base + suffix),
      "render.ts --source 'large project' --batch 1",
    );
  assert.equal(
    workflowCommandPreview("printf 'private input' | " + base),
    "render.ts --source 'large project' --batch 1",
  );
  assert.equal(
    workflowCommandPreview('git status --short'),
    'git status --short',
  );
  assert.equal(
    workflowCommandPreview("bash -c 'long body with --option'"),
    'bash -c …',
  );
  assert.equal(workflowCommandPreview("node 'unterminated"), '…');
});

test('the files, the model and the numbers of a command stand in its line; a folder is cut from the front and a long text in the middle', () => {
  // The line of 2026-12-24 that read: open-merge.ts --hub … --open … --plans … --model … --out … --batch 22
  assert.equal(
    workflowCommandPreview(
      "printf '%s\\n' %HUB_TOKEN% | node '/a b/tools/open-merge.ts' --hub %HUB_URL% --open 'open-compile.json' --plans 'deliver-3/plans-12' --model 'qwen3.8-flash' --out 'deliver-3/merge-1-b22' --batch 22",
    ),
    'open-merge.ts --hub %HUB_URL% --open open-compile.json --plans deliver-3/plans-12 --model qwen3.8-flash --out deliver-3/merge-1-b22 --batch 22',
  );
  assert.equal(
    workflowCommandPreview(
      'tasks.ts next --file /home/a/work/deliver-3/plans-12/018.json --number 123456',
    ),
    'tasks.ts next --file …/deliver-3/plans-12/018.json --number 123456',
  );
  const said = workflowCommandPreview(
    "tool --reason '" + 'why '.repeat(60) + "the end'",
  );
  assert.ok(said.startsWith("tool --reason 'why why") && said.length < 180);
  assert.ok(said.endsWith("the end'"), said);
});

test('what may be a secret is hidden: by its option, by what it calls itself, and by its looks', () => {
  for (const [command, shown] of [
    [
      'python3 /tmp/fetch.py --retry=3 --api-key=1234',
      'fetch.py --retry=3 --api-key=…',
    ],
    [
      'LANG=test env X=value tool --password 1234 --user note --arg=%KEY%',
      'tool --password … --user … --arg=%KEY%',
    ],
    ['curl -u name:word https://a.example/x', 'curl -u …'],
    ['mysql -pword1 db', 'mysql -p… db'],
    ["tool --note 'password: hunter2' --pin 98", 'tool --note … --pin …'],
    [
      'tool --at https://me:word@hub.example:7443/x?token=abc --part 2',
      'tool --at https://hub.example:7443/x?… --part 2',
    ],
    [
      'tool --session 3f2a9c1b7d8e4f60a1b2c3d4 --part 2',
      'tool --session … (24 characters) --part 2',
    ],
    [
      'tool --result ' + 'eyJhIjoxfQ'.repeat(30),
      'tool --result … (300 characters)',
    ],
  ])
    assert.equal(workflowCommandPreview(command!), shown, command);
  assert.doesNotMatch(
    workflowOutputPreview(
      'authorization: abc\n{"token":"xyz"}\nprogress\u001b',
    ),
    /abc|xyz|\x1b/,
  );
});

test('shell data never supplies a program name or a workflow activity row', () => {
  assert.equal(
    workflowCommandPreview(
      "node --experimental-strip-types '/tools/check.ts' --part 5",
    ),
    'check.ts --part 5',
  );
  assert.equal(
    workflowCommandPreview('python3 -m audit.samples --rows 12'),
    'audit.samples --rows 12',
  );
  assert.equal(
    workflowOutputPreview('status\ninput text', 'tool <<EOF\ninput text\nEOF'),
    'status\n…',
  );
  assert.doesNotMatch(
    workflowLabelText('inspect --token classified\x1b[0m'),
    /classified|\x1b/,
  );
  assert.ok(
    workflowCommandPreview('tool ' + '--files file '.repeat(1000) + '--part 7')
      .length <= 1024,
  );
});
