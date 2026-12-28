import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import {
  cleanup,
  instructionCeilingFor,
  isolatedRuntimeOptions,
  scratch,
} from './helpers.js';

const testsDir = dirname(fileURLToPath(import.meta.url));

function findMatching(
  src: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (quote === '`' && src[i] === '$' && src[i + 1] === '{') {
          i = findMatching(src, i + 1, '{', '}') + 1;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function topLevelProps(objSrc: string): string[] {
  const props: string[] = [];
  let i = 1;
  const end = objSrc.length - 1;
  let key = '';
  let depth = 0;
  let inKey = true;
  while (i < end) {
    const ch = objSrc[i];
    const next = objSrc[i + 1];
    if (ch === '/' && next === '/') {
      while (i < end && objSrc[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < end && !(objSrc[i] === '*' && objSrc[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < end) {
        if (objSrc[i] === '\\') {
          i += 2;
          continue;
        }
        if (quote === '`' && objSrc[i] === '$' && objSrc[i + 1] === '{') {
          i = findMatching(objSrc, i + 1, '{', '}') + 1;
          continue;
        }
        if (objSrc[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      inKey = false;
      i++;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth--;
      i++;
      continue;
    }
    if (depth === 0 && ch === ',') {
      if (key.trim()) props.push(key.trim());
      key = '';
      inKey = true;
      i++;
      continue;
    }
    if (depth === 0 && ch === ':') {
      inKey = false;
      i++;
      continue;
    }
    if (depth === 0 && inKey) key += ch;
    i++;
  }
  if (key.trim()) props.push(key.trim());
  return props;
}

test('isolatedRuntimeOptions blocks outer userHome and temp instructions while keeping scratch ancestors', async (t) => {
  const outer = scratch(t, 'circle-isolation-outer-');
  const fakeHome = join(outer, 'fake-home');
  const fakeTemp = join(outer, 'fake-temp');
  const scratchRoot = join(fakeTemp, 'run-root');
  const workspace = join(scratchRoot, 'ws');
  const home = join(scratchRoot, 'data');

  mkdirSync(join(fakeHome, '.agents'), { recursive: true });
  mkdirSync(join(fakeHome, '.claude'), { recursive: true });
  mkdirSync(join(fakeHome, '.deepagents'), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });

  writeFileSync(join(fakeHome, '.agents', 'AGENTS.md'), 'LEAK_HOME_AGENTS');
  writeFileSync(join(fakeHome, '.claude', 'CLAUDE.md'), 'LEAK_HOME_CLAUDE');
  writeFileSync(
    join(fakeHome, '.deepagents', 'AGENTS.md'),
    'LEAK_HOME_DEEPAGENTS',
  );
  writeFileSync(join(outer, 'AGENTS.md'), 'LEAK_OUTER_PARENT');
  writeFileSync(join(fakeTemp, 'AGENTS.md'), 'LEAK_OUTER_TEMP');
  writeFileSync(join(scratchRoot, 'AGENTS.md'), 'KEEP_INNER_ANCESTOR');
  writeFileSync(join(workspace, 'AGENTS.md'), 'KEEP_WORKSPACE');

  const envKeys = ['HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR'] as const;
  const savedEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.TEMP = fakeTemp;
  process.env.TMP = fakeTemp;
  process.env.TMPDIR = fakeTemp;
  cleanup(t, () => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  assert.equal(instructionCeilingFor(workspace), scratchRoot);

  const model = new ScriptedModel([
    { message: { id: 'reply-1', role: 'assistant', content: 'ok' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: trustFolder(defaultSettings(), workspace),
      model,
    }),
  );
  cleanup(t, () => runtime.close());

  const loadedPaths = runtime.loadedInstructions.map((entry) => entry.path);
  assert.ok(loadedPaths.includes(join(scratchRoot, 'AGENTS.md')));
  assert.ok(loadedPaths.includes(join(workspace, 'AGENTS.md')));
  assert.ok(!loadedPaths.includes(join(fakeTemp, 'AGENTS.md')));
  assert.ok(!loadedPaths.includes(join(outer, 'AGENTS.md')));
  assert.ok(!loadedPaths.includes(join(fakeHome, '.agents', 'AGENTS.md')));
  assert.ok(!loadedPaths.includes(join(fakeHome, '.claude', 'CLAUDE.md')));
  assert.ok(!loadedPaths.includes(join(fakeHome, '.deepagents', 'AGENTS.md')));

  await runtime.harness.run('check instructions');
  const system = model.requests[0]!.system;
  assert.match(system, /KEEP_INNER_ANCESTOR/);
  assert.match(system, /KEEP_WORKSPACE/);
  assert.doesNotMatch(system, /LEAK_HOME_AGENTS/);
  assert.doesNotMatch(system, /LEAK_HOME_CLAUDE/);
  assert.doesNotMatch(system, /LEAK_HOME_DEEPAGENTS/);
  assert.doesNotMatch(system, /LEAK_OUTER_PARENT/);
  assert.doesNotMatch(system, /LEAK_OUTER_TEMP/);
});

test('every AgentRuntime created in tests/*.test.ts isolates userHome and instructionCeiling', () => {
  const files = readdirSync(testsDir)
    .filter((file) => file.endsWith('.test.ts'))
    .sort();
  const offenders: string[] = [];
  const callRe = /\bnew\s+AgentRuntime\s*\(/g;

  for (const file of files) {
    const src = readFileSync(join(testsDir, file), 'utf8');
    callRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = callRe.exec(src)) !== null) {
      const lineStart = src.lastIndexOf('\n', match.index) + 1;
      const before = src.slice(lineStart, match.index);
      if (
        before.trimStart().startsWith('//') ||
        before.trimStart().startsWith('*')
      )
        continue;
      let pos = match.index + match[0].length;
      while (pos < src.length && /\s/.test(src[pos]!)) pos++;
      if (src.slice(pos).startsWith('isolatedRuntimeOptions(')) continue;
      if (src[pos] === '{') {
        const close = findMatching(src, pos, '{', '}');
        if (close !== -1) {
          const props = topLevelProps(src.slice(pos, close + 1));
          const hasUserHome = props.some(
            (prop) => prop === 'userHome' || /^userHome\b/.test(prop),
          );
          const hasCeiling = props.some(
            (prop) =>
              prop === 'instructionCeiling' ||
              /^instructionCeiling\b/.test(prop),
          );
          if (hasUserHome && hasCeiling) continue;
        }
      }
      const varMatch = src.slice(pos).match(/^(\w+)\s*\)/);
      if (
        varMatch &&
        new RegExp(
          `\\bconst\\s+${varMatch[1]}\\s*=\\s*isolatedRuntimeOptions\\(`,
        ).test(src)
      )
        continue;
      const line = src.slice(0, match.index).split('\n').length;
      offenders.push(`${file}:${line}`);
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `Unisolated AgentRuntime constructions in tests:\n${offenders.join('\n')}`,
  );
});
