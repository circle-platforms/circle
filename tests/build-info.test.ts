import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import stripAnsi from 'strip-ansi';
import { buildVersion, readBuildInfo } from '../src/build_info.js';
import { compareVersions, validVersion, VERSION } from '../src/version.js';
import { defaultSettings, saveSettings } from '../src/settings.js';
import { readCheckout } from '../scripts/build-info.mjs';
import { copyRuntimeAssets } from '../apps/desktop/scripts/runtime-assets.mjs';
import { cleanup, scratch } from './helpers.js';
import { mcpStub } from './mcp-stub.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const tsx = join(repo, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const COMMIT = '0c47b795fba01ceb7d815cfb918b9bb938c8004b';
function git(folder: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    [
      ...['user.name=t', 'user.email=t@t.test', 'commit.gpgsign=false'].flatMap(
        (setting) => ['-c', setting],
      ),
      ...args,
    ],
    { cwd: folder, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('a build is named by the commit of its checkout, and says when its sources hold a change that is in none', (t) => {
  const root = scratch(t);
  const file = (name: string, text: string) => {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  file('package.json', '{"version":"3.2.1"}');
  file('src/a.ts', 'one');
  file('notes.md', 'one');
  const read = () => readCheckout(undefined, root);
  const none = { version: '3.2.1', commit: null, modified: false };
  assert.deepEqual(read(), none, 'a source archive has no commit to name');
  git(root, 'init', '-q');
  assert.deepEqual(read(), none, 'nothing is committed yet');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'One');
  const built = {
    version: '3.2.1',
    commit: git(root, 'rev-parse', 'HEAD'),
    modified: false,
  };
  assert.deepEqual(read(), built);
  file('notes.md', 'two');
  assert.deepEqual(read(), built, 'the change is in nothing that is built');
  file('src/b.ts', 'new');
  assert.deepEqual(read(), { ...built, modified: true });
  // A copy of Circle inside another repository is not that repository's commit
  file('vendor/circle/package.json', '{"version":"1.0.0"}');
  assert.deepEqual(readCheckout(undefined, join(root, 'vendor', 'circle')), {
    ...none,
    version: '1.0.0',
  });
});

for (const carrier of ['cli', 'desktop'])
  test(`the build of the ${carrier} writes the commit beside the program`, async (t) => {
    const out = scratch(t);
    if (carrier === 'desktop') await copyRuntimeAssets(out);
    else {
      const result = spawnSync(
        process.execPath,
        [tsx, 'scripts/copy-assets.ts', out],
        { cwd: repo, encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    const written = JSON.parse(readFileSync(join(out, 'build.json'), 'utf8'));
    const expected = readCheckout();
    assert.equal(written.version, VERSION);
    assert.equal(written.commit, expected.commit);
    // The desktop's build is made from its own folders too, so it can be modified alone
    if (carrier === 'cli') assert.equal(written.modified, expected.modified);
  });

test('the version names the commit as build metadata, which no comparison of versions looks at', (t) => {
  const root = scratch(t);
  const file = join(root, 'build.json');
  const read = (raw: unknown) => {
    writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw));
    return readBuildInfo(() => file);
  };
  const shown = `${VERSION}+0c47b795`;
  // The program's own version stands, whatever the file says of it
  const built = read({ version: '0.0.1', commit: COMMIT, modified: false });
  assert.deepEqual(built, {
    version: VERSION,
    commit: COMMIT,
    modified: false,
  });
  assert.equal(buildVersion(built), shown);
  const modified = buildVersion({ ...built, modified: true });
  assert.equal(modified, `${shown}.modified`);
  for (const version of [shown, modified]) {
    assert.equal(validVersion(version), true);
    assert.equal(compareVersions(version, VERSION), 0);
  }
  const unknown = { version: VERSION, commit: null, modified: false };
  for (const raw of [
    '{',
    [],
    {},
    { commit: 'HEAD', modified: true },
    { commit: null },
  ])
    assert.deepEqual(read(raw), unknown, JSON.stringify(raw));
  assert.deepEqual(
    readBuildInfo(() => join(root, 'none.json')),
    unknown,
  );
  // As in a bundle that has no address of its own
  assert.deepEqual(
    readBuildInfo(() => new URL('./build.json', undefined)),
    unknown,
  );
  assert.equal(buildVersion(unknown), VERSION);
});

test('a build says its commit when it is asked, in the terminal and to a server it connects to', async (t) => {
  // The program as a build leaves it: its modules with build.json beside them
  const root = scratch(t);
  cpSync(join(repo, 'src'), join(root, 'src'), { recursive: true });
  cpSync(join(repo, 'package.json'), join(root, 'package.json'));
  symlinkSync(
    join(repo, 'node_modules'),
    join(root, 'node_modules'),
    'junction',
  );
  const build = { version: VERSION, commit: COMMIT, modified: false };
  writeFileSync(join(root, 'src', 'build.json'), JSON.stringify(build));
  const home = join(root, 'home');
  const ask = (option: string) =>
    spawnSync(process.execPath, [tsx, join(root, 'src', 'cli.ts'), option], {
      cwd: root,
      env: { ...process.env, CIRCLE_HOME: home },
      encoding: 'utf8',
    });
  // Of a folder whose settings name an authority a session would write a bundle of them into it
  const settings = defaultSettings();
  settings.trust_cert_files = [join(root, 'authority.pem')];
  writeFileSync(settings.trust_cert_files[0]!, rootCertificates[0]!);
  saveSettings(settings, home);
  const asked = ask('--print-build');
  assert.equal(asked.status, 0, asked.stderr);
  assert.deepEqual(JSON.parse(asked.stdout), build);
  // What the installers of every release compare stays the version alone
  assert.equal(ask('--version').stdout, VERSION + '\n');
  assert.equal(asked.stderr, '');
  assert.deepEqual(readdirSync(home), ['settings.json']);

  const load = (name: string) =>
    import(pathToFileURL(join(root, 'src', name)).href);
  const named = `${VERSION}+0c47b795`;
  const stub = await mcpStub(t);
  const { McpManager } = (await load(
    'mcp_loader.ts',
  )) as typeof import('../src/mcp_loader.js');
  const manager = new McpManager(scratch(t));
  cleanup(t, () => manager.close());
  await manager.load({ docs: { url: stub.url, type: 'http' } });
  assert.equal(
    stub.requests.find((request) => request.message?.method === 'initialize')
      ?.message?.params?.clientInfo?.version,
    named,
  );

  const { SessionApp } = (await load(
    'tui/session_app.ts',
  )) as typeof import('../src/tui/session_app.js');
  const app = new SessionApp(root, home, defaultSettings());
  assert.equal(app.state.version, named);
  const { headerRows } = await import('../src/tui/status_rows.js');
  assert.match(
    stripAnsi(
      headerRows({ version: named, model: 'm', workspace: root }, 60)[0]!,
    ),
    new RegExp(`^ circle ${named.replace(/[.+]/g, '\\$&')} · m · `),
  );
});
