import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const testRoot = fileURLToPath(new URL('.', import.meta.url));
const SOURCE_FILE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const LITERAL_SELECTOR = /(?<!\\)\.ch-[a-z0-9_-]+/i;
const LITERAL_CLASS_LIST =
  /\.classList\.(?:contains|add|remove|toggle)\(\s*['"`]ch-[a-z0-9_-]+/i;

function* walk(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort(
    (a, b) => a.name.localeCompare(b.name),
  )) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (SOURCE_FILE.test(entry.name)) yield full;
  }
}

test('workbench tests do not hardcode circle-design .ch-* selectors (#670)', () => {
  const violations: string[] = [];
  for (const file of walk(testRoot)) {
    const name = relative(testRoot, file).replace(/\\/g, '/');
    if (name === 'design-selector-boundary.test.ts') continue;
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    let inBlockComment = false;
    lines.forEach((rawLine, index) => {
      let line = rawLine;
      if (inBlockComment) {
        const end = line.indexOf('*/');
        if (end === -1) return;
        line = line.slice(end + 2);
        inBlockComment = false;
      }
      const trimmed = line.trim();
      if (trimmed.startsWith('//')) return;
      const start = line.indexOf('/*');
      if (start !== -1) {
        const end = line.indexOf('*/', start + 2);
        if (end === -1) {
          line = line.slice(0, start);
          inBlockComment = true;
        } else {
          line = line.slice(0, start) + line.slice(end + 2);
        }
      }
      if (LITERAL_SELECTOR.test(line) || LITERAL_CLASS_LIST.test(line)) {
        violations.push(`${name}:${index + 1}: ${trimmed}`);
      }
    });
  }
  assert.deepEqual(
    violations,
    [],
    `Import *_PARTS or *Class() from circle-design instead of hardcoding .ch-* selectors:\n${violations.join('\n')}`,
  );
});
