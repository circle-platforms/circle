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
  assert.equal(
    backgroundMode({ platform: 'darwin', env: {}, xvfb: some }),
    'hidden',
  );
  assert.equal(
    backgroundMode({ platform: 'win32', env: {}, xvfb: some }),
    'inactive',
  );
  assert.equal(
    backgroundMode({ platform: 'linux', env: { CI: 'true' }, xvfb: some }),
    'display',
  );
  assert.equal(
    backgroundMode({ platform: 'linux', env: {}, xvfb: some }),
    'private-display',
  );
  assert.equal(
    backgroundMode({ platform: 'linux', env: {}, xvfb: none }),
    'inactive',
  );
});

test('a check runs in the background only with a fixture, and says why it needs the foreground', async () => {
  await assert.rejects(
    launchDesktop({ env: { PATH: process.env.PATH } }),
    /without a test fixture cannot run in the background/,
  );
  await assert.rejects(
    launchDesktop({ foreground: '', env: {} }),
    /foreground takes the reason/,
  );
  await assert.rejects(
    launchDesktop({ foreground: true, env: {} }),
    /foreground takes the reason/,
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
