// Every native check starts the desktop application here, so that it runs without taking the
// keyboard from the person at the computer where it can (#688):
//   macOS    the window stays hidden and the application never becomes active
//            (CIRCLE_WORKBENCH_BACKGROUND_TEST=1, honoured only with a test fixture)
//   Linux    the check gets an X display of its own, where the window shows as usual: CI's
//            Xvfb, or one started here when Xvfb is installed
//   Windows  in front, as before. A hidden window draws no frames there, and a shown one takes
//            the focus as soon as the application moves the keyboard between its views
//            (webContents.focus activates the window). The same on Linux without Xvfb.
// A check that is about focus, keys, the clipboard, the mouse or what a shown window draws
// passes `foreground: '<why>'` and starts in front on every system.
import { _electron } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import { auditScreenshots } from '../../../workbench/test/helpers/conformance.mjs';

const FLAG = 'CIRCLE_WORKBENCH_BACKGROUND_TEST';

/** Whether an Xvfb binary can be started on this computer. */
export function hasXvfb() {
  return spawnSync('Xvfb', ['-help'], { stdio: 'ignore' }).error === undefined;
}

/**
 * How a check that may run in the background runs on this system: `hidden` is the
 * application's mode, `display` keeps the display the check was given (CI's Xvfb),
 * `private-display` starts an Xvfb for this process, `foreground` is in front as before.
 */
export function backgroundMode({
  platform = process.platform,
  env = process.env,
  xvfb = hasXvfb,
} = {}) {
  if (platform === 'darwin') return 'hidden';
  if (platform === 'linux') {
    if (env.CI && env.CI !== 'false') return 'display';
    return xvfb() ? 'private-display' : 'foreground';
  }
  return 'foreground';
}

let privateDisplay;
/** Starts one Xvfb for this process and answers its display, such as `:93`. */
export function startPrivateDisplay(command = 'Xvfb') {
  privateDisplay ??= new Promise((resolve, reject) => {
    const server = spawn(
      command,
      ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'],
      { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] },
    );
    let number = '';
    let errors = '';
    server.stderr.on('data', (data) => (errors += data));
    server.stdio[3].on('data', (data) => {
      number += data;
      if (number.includes('\n')) resolve(`:${number.trim()}`);
    });
    server.once('error', reject);
    server.once('exit', (code) =>
      reject(Error(`Xvfb exited (${code}) before it had a display: ${errors}`)),
    );
    process.once('exit', () => server.kill());
    server.unref();
    server.stdio[2].unref?.();
    server.stdio[3].unref?.();
  });
  return privateDisplay;
}

/**
 * `_electron.launch` in this system's background mode. `foreground: '<why>'` starts the
 * application in front, as before.
 */
export async function launchDesktop({ foreground, ...options } = {}) {
  if (
    foreground !== undefined &&
    (typeof foreground !== 'string' || !foreground)
  )
    throw Error('foreground takes the reason the check needs the foreground');
  const env = { ...(options.env ?? process.env) };
  if (env[FLAG] !== undefined && env[FLAG] !== '1')
    throw Error(`${FLAG} is 1 or unset, not ${JSON.stringify(env[FLAG])}`);
  let mode;
  if (foreground) {
    mode = 'foreground';
    delete env[FLAG];
  } else if (env[FLAG] === '1')
    mode = 'hidden'; // a check that asks for it on every system
  else mode = backgroundMode();
  if (mode === 'hidden') {
    if (!env.CIRCLE_WORKBENCH_TEST_PROFILE)
      throw Error(
        'a check without a test fixture cannot run hidden: give it a fixture, or pass foreground with the reason',
      );
    env[FLAG] = '1';
  }
  if (mode === 'private-display') {
    env.DISPLAY = await startPrivateDisplay();
    delete env.WAYLAND_DISPLAY;
  }
  const app = await _electron.launch({ ...options, env });
  if (mode === 'hidden') watchFocus(app);
  // Every picture of a window is also judged against the design library (#688)
  for (const page of app.windows?.() ?? []) auditScreenshots(page);
  app.on?.('window', auditScreenshots);
  return app;
}

/**
 * A hidden check whose window has the focus when it closes the application fails. It fails
 * through the exit code, so that it cannot replace an error the check is already throwing.
 */
function watchFocus(app) {
  const close = app.close.bind(app);
  app.close = async () => {
    let focused = false;
    try {
      focused = await app.evaluate(({ BrowserWindow }) =>
        Boolean(BrowserWindow.getFocusedWindow()),
      );
    } catch {}
    await close();
    if (focused) {
      console.error(
        'a hidden native check took the keyboard focus (#688); pass foreground with the reason if it must',
      );
      process.exitCode = 1;
    }
  };
}
