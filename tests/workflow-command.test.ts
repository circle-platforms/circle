import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  workflowCommandPreview,
  workflowLabelText,
  workflowOutputPreview,
} from '../src/workflow_command.js';

test('command summaries are generic, hiding stdin and inline data without rewriting the real command', () => {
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
      'render.ts --source … --batch 1',
    );
  assert.equal(
    workflowCommandPreview("printf 'private input' | " + base),
    'render.ts --source … --batch 1',
  );
  assert.equal(
    workflowCommandPreview('python3 /tmp/fetch.py --retry=3 --api-key=1234'),
    'fetch.py --retry=3 --api-key=…',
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
  assert.doesNotMatch(
    workflowCommandPreview(
      'LANG=test env X=value tool --password 1234 --user note --arg=%KEY%',
    ),
    /LANG|value|1234|note|KEY/,
  );
  assert.doesNotMatch(
    workflowOutputPreview(
      'authorization: abc\n{"token":"xyz"}\nprogress\u001b',
    ),
    /abc|xyz|\x1b/,
  );
});

test('the summary of a script says which of its tools runs, and hides words that may be data', () => {
  for (const [command, shown] of [
    [
      "node '/a b/tasks.ts' next --label 'Audit 60' --part 2",
      'tasks.ts next --label … --part 2',
    ],
    ['python3 tasks.py --part 2 next', 'tasks.py --part 2 …'],
    ['node tasks.ts words', 'tasks.ts …'],
    ['node tasks.ts words more --part 2', 'tasks.ts … --part 2'],
    ['node tasks.ts Words --part 2', 'tasks.ts … --part 2'],
    ['node tasks.ts token --part 2', 'tasks.ts … --part 2'],
    ['tool words --part 2', 'tool … --part 2'],
  ])
    assert.equal(workflowCommandPreview(command!), shown, command);
});

test('shell data never supplies a program name or a workflow activity row', () => {
  assert.equal(workflowCommandPreview("printf '|' 'private'"), 'printf …');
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
    workflowCommandPreview('tool --number 123456 --pin 98'),
    'tool --number … --pin …',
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
