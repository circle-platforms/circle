// Reads what checks recorded with CIRCLE_CONFORMANCE_RECORD=<folder> (test/helpers/conformance.mjs, #688) and prints
// the findings test/conformance-known.json does not know yet, as entries to add once each has its issue:
//   node apps/workbench/scripts/conformance-record.mjs <folder> [--platform darwin] [--stale]
// A class that is not the library's is one entry for every check. Any other finding is an entry of the check that
// showed it. --stale lists instead the known entries the recorded run did not show: after a full run on a system,
// those are fixed there, or never appeared there.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [folder, ...rest] = process.argv.slice(2);
if (!folder) {
  console.error('usage: conformance-record.mjs <folder> [--platform <system>]');
  process.exit(2);
}
const platformAt = rest.indexOf('--platform');
const platformOnly = platformAt >= 0 ? rest[platformAt + 1] : undefined;
const known = JSON.parse(
  readFileSync(
    new URL('../test/conformance-known.json', import.meta.url),
    'utf8',
  ),
).known;

const rows = [];
for (const file of readdirSync(folder).filter((name) =>
  name.endsWith('.jsonl'),
))
  for (const line of readFileSync(join(folder, file), 'utf8').split('\n'))
    if (line.trim()) rows.push(JSON.parse(line));

const entries = new Map();
for (const row of rows) {
  if (row.reported || (platformOnly && row.platform !== platformOnly)) continue;
  const global = row.rule === 'ownership';
  const entry = global
    ? { rule: row.rule, key: row.key }
    : { rule: row.rule, key: row.key, test: row.check };
  const id = JSON.stringify(entry);
  const isKnown = known.some(
    (k) =>
      k.rule === entry.rule &&
      (k.keyIncludes !== undefined
        ? entry.key.includes(k.keyIncludes)
        : k.key === entry.key) &&
      (!k.test || k.test === row.check) &&
      (!k.platforms || k.platforms.includes(row.platform)),
  );
  if (isKnown) continue;
  const seen = entries.get(id) ?? { entry, checks: new Set(), example: row };
  seen.checks.add(row.check);
  entries.set(id, seen);
}
const out = [...entries.values()].sort(
  (a, b) =>
    a.entry.rule.localeCompare(b.entry.rule) ||
    a.entry.key.localeCompare(b.entry.key),
);
for (const { entry, checks, example } of out)
  console.log(
    JSON.stringify({ ...entry, issue: null }) +
      `  // ${checks.size} check(s): ${example.detail} — ${example.selector}`,
  );
console.error(`${out.length} unknown findings in ${rows.length} recorded rows`);
if (rest.includes('--stale')) {
  const shown = rows.filter((row) => !row.reported);
  const stale = known.filter(
    (k) =>
      !shown.some(
        (row) =>
          row.rule === k.rule &&
          (k.keyIncludes !== undefined
            ? row.key.includes(k.keyIncludes)
            : row.key === k.key) &&
          (!k.test || k.test === row.check),
      ),
  );
  for (const k of stale) console.log(`stale: ${JSON.stringify(k)}`);
  console.error(`${stale.length} known entries the run did not show`);
}
