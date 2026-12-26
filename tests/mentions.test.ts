import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { complete, FileWalk } from '../src/mentions.js';
import { scratch } from './helpers.js';

test('the files of an @ word are read again after two seconds and for another folder, and are the same with and without a kept walk', (t) => {
  const root = scratch(t);
  mkdirSync(join(root, 'a', 'Deep one'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'x'), { recursive: true });
  mkdirSync(join(root, '.hidden'));
  for (const path of [
    'a/View.ts',
    'a/Deep one/view.test.ts',
    'a/Deep one/overview.md',
    'node_modules/x/view.js',
    '.hidden/view.txt',
  ])
    writeFileSync(join(root, path), '');
  let now = 0;
  const walk = new FileWalk(() => now);
  const files = (partial: string, folder = root) =>
    complete(partial, folder, 20, walk).map((path) =>
      path.replaceAll('\\', '/'),
    );
  const all = [
    'a/View.ts',
    'a/Deep one/overview.md',
    'a/Deep one/view.test.ts',
  ];
  assert.deepEqual(files('view'), all);
  assert.deepEqual(complete('view', root, 2), complete('view', root, 2, walk));
  writeFileSync(join(root, 'a', 'review.md'), '');
  rmSync(join(root, 'a', 'Deep one', 'overview.md'));
  now = 1999;
  assert.deepEqual(files('VIEW'), all);
  now = 2000;
  const later = ['a/View.ts', 'a/review.md', 'a/Deep one/view.test.ts'];
  assert.deepEqual(files('view'), later);
  assert.deepEqual(files('view', join(root, 'a')), [
    'View.ts',
    'review.md',
    'Deep one/view.test.ts',
  ]);
  assert.deepEqual(files('view'), later);
});

test('a folder that cannot be read leaves the other files of the project on offer', (t) => {
  const root = scratch(t);
  for (const name of ['locked', 'open']) mkdirSync(join(root, name));
  writeFileSync(join(root, 'open', 'widget.ts'), '');
  chmodSync(join(root, 'locked'), 0);
  try {
    let readable = true;
    try {
      readdirSync(join(root, 'locked'));
    } catch {
      readable = false;
    }
    if (readable) return t.skip('this account reads every folder');
    assert.deepEqual(complete('widget', root), [join('open', 'widget.ts')]);
    assert.deepEqual(complete('widget', join(root, 'gone')), []);
  } finally {
    chmodSync(join(root, 'locked'), 0o700);
  }
});
