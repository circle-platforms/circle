import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ReadActivity } from '../src/foreign_activity.js';
import {
  FOREIGN_BASELINE_SCHEMA,
  baselineOf,
  foreignBaselineDir,
  foreignBaselinePath,
  loadForeignBaseline,
  saveForeignBaseline,
} from '../src/foreign_activity_baseline.js';
import { scratch } from './helpers.js';

const item = (digit: string, summary: string): ReadActivity => ({
  digest: digit.repeat(64),
  kind: 'process',
  user: 'root',
  summary,
});

test('the listing a person confirmed is kept per host in his own home, private, with identities and short descriptions only', (t) => {
  const home = scratch(t);
  assert.equal(loadForeignBaseline('192.0.2.50:22', home), undefined);
  const saved = saveForeignBaseline(
    ' 192.0.2.50:22 ',
    [
      item('a', 'cron (PID 801, 用户 root)'),
      item('b', 'systemd (PID 17, 用户 root)'),
    ],
    home,
    1_700_000_000_000,
  );
  assert.equal(saved.schema, FOREIGN_BASELINE_SCHEMA);
  assert.equal(saved.host, '192.0.2.50:22');
  const path = foreignBaselinePath('192.0.2.50:22', home);
  assert.equal(path.startsWith(foreignBaselineDir(home)), true);
  assert.equal(readdirSync(foreignBaselineDir(home)).length, 1);
  if (process.platform !== 'win32')
    assert.equal(statSync(path).mode & 0o077, 0);
  // The same host under another spelling is the same listing; another host is another
  const loaded = loadForeignBaseline('192.0.2.50:22'.toUpperCase(), home);
  assert.deepEqual(loaded?.items, saved.items);
  assert.equal(loaded?.confirmed_at, 1_700_000_000_000);
  assert.equal(loadForeignBaseline('192.0.2.51:22', home), undefined);
  assert.deepEqual(
    [...baselineOf(loaded!).digests],
    ['a'.repeat(64), 'b'.repeat(64)],
  );
  // It holds no more than it was given: no arguments a program was started with, and no other field
  const text = readFileSync(path, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), [
    'confirmed_at',
    'host',
    'items',
    'schema',
  ]);
});

test('the listing he confirms again replaces the one before it, and what was in it and is gone is asked about again', (t) => {
  const home = scratch(t);
  saveForeignBaseline(
    '192.0.2.50:22',
    [item('a', 'a'), item('b', 'b')],
    home,
    1,
  );
  saveForeignBaseline(
    '192.0.2.50:22',
    [item('a', 'a'), item('c', 'c')],
    home,
    2,
  );
  const loaded = loadForeignBaseline('192.0.2.50:22', home)!;
  assert.equal(loaded.confirmed_at, 2);
  assert.deepEqual(
    [...baselineOf(loaded).digests].map((digest) => digest[0]),
    ['a', 'c'],
  );
});

test('a file that is damaged, of another kind or hand-made wrong is no listing', (t) => {
  const home = scratch(t);
  saveForeignBaseline('192.0.2.50:22', [item('a', 'a')], home, 1);
  const path = foreignBaselinePath('192.0.2.50:22', home);
  const good = JSON.parse(readFileSync(path, 'utf8')) as Record<
    string,
    unknown
  >;
  for (const bad of [
    '{ not json',
    '[]',
    JSON.stringify({ ...good, schema: 'something-else@1' }),
    JSON.stringify({ ...good, confirmed_at: 'yesterday' }),
    JSON.stringify({ ...good, items: 'all of them' }),
    JSON.stringify({
      ...good,
      items: [{ digest: 'x', kind: 'process', summary: 's' }],
    }),
    JSON.stringify({
      ...good,
      items: [{ digest: 'a'.repeat(64), kind: 'cron', summary: 's' }],
    }),
  ]) {
    writeFileSync(path, bad);
    assert.equal(loadForeignBaseline('192.0.2.50:22', home), undefined, bad);
  }
});
