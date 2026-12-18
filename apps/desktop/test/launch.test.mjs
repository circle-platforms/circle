import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  backgroundMode,
  hasXvfb,
  launchDesktop,
  startPrivateDisplay,
} from './helpers/launch.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));

test('each system gets the background mode that keeps the keyboard and still draws', () => {
  const none = () => false;
  const some = () => true;
  const mode = (platform, env, xvfb) => backgroundMode({ platform, env, xvfb });
  assert.equal(mode('darwin', {}, some), 'hidden');
  assert.equal(mode('win32', {}, some), 'foreground');
  assert.equal(mode('linux', { CI: 'true' }, none), 'display');
  assert.equal(mode('linux', { CI: 'false' }, some), 'private-display');
  assert.equal(mode('linux', {}, some), 'private-display');
  assert.equal(mode('linux', {}, none), 'foreground');
});

test('a hidden check needs a fixture, a foreground one a reason, and the flag one value', async () => {
  await assert.rejects(
    launchDesktop({ env: { CIRCLE_WORKBENCH_BACKGROUND_TEST: '1' } }),
    /without a test fixture cannot run hidden/,
  );
  await assert.rejects(
    launchDesktop({ foreground: '', env: {} }),
    /foreground takes the reason/,
  );
  await assert.rejects(
    launchDesktop({ foreground: true, env: {} }),
    /foreground takes the reason/,
  );
  await assert.rejects(
    launchDesktop({ env: { CIRCLE_WORKBENCH_BACKGROUND_TEST: 'inactive' } }),
    /is 1 or unset/,
  );
});

test('every native check starts the application through launchDesktop (#688)', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (
        /\.(mjs|ts)$/.test(entry.name) &&
        !/\.test\.(mjs|ts)$/.test(entry.name)
      )
        files.push(path);
    }
  };
  walk(here);
  walk(join(here, '..', 'scripts'));
  const direct = files
    .filter(
      (file) =>
        relative(here, file).split(/[\\/]/).join('/') !== 'helpers/launch.mjs',
    )
    .filter((file) =>
      /\b_?electron\s*\.\s*launch\s*\(/.test(readFileSync(file, 'utf8')),
    )
    .map((file) => relative(here, file).split(/[\\/]/).join('/'));
  assert.deepEqual(direct, []);
});

test(
  'a check on a Linux desktop gets an X display of its own',
  {
    skip:
      process.platform !== 'linux' || !hasXvfb()
        ? 'needs Linux with Xvfb'
        : false,
  },
  async () => {
    const display = await startPrivateDisplay();
    assert.match(display, /^:\d+$/);
    assert.equal(existsSync(`/tmp/.X11-unix/X${display.slice(1)}`), true);
    assert.equal(
      await startPrivateDisplay(),
      display,
      'one display for the process',
    );
  },
);
