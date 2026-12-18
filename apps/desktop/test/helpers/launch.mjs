// Every native check starts the desktop application here, so that it runs without taking the
// keyboard from the person at the computer (#688). How depends on the system:
//   macOS    the window stays hidden and the application never becomes active
//   Linux    the check gets an X display of its own (Xvfb), where the window shows as usual;
//            CI already runs on one. Without Xvfb, as on Windows.
//   Windows  the window shows without taking focus (CIRCLE_WORKBENCH_BACKGROUND_TEST=inactive)
// A check that is about focus, keys, the clipboard or a shown window passes
// `foreground: '<why>'` and starts as before. The background modes need a test fixture
// (CIRCLE_WORKBENCH_TEST_PROFILE): without one the application ignores them.
import { _electron } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';

const FLAG = 'CIRCLE_WORKBENCH_BACKGROUND_TEST';

/** Whether an Xvfb binary can be started on this computer. */
export function hasXvfb() {
  return spawnSync('Xvfb', ['-help'], { stdio: 'ignore' }).error === undefined;
}

/**
 * How a check runs on this system when it may run in the background:
 * `hidden` and `inactive` are the application's modes, `display` keeps the display the
 * check was given (CI's Xvfb), `private-display` starts an Xvfb for this process.
 */
export function backgroundMode({
  platform = process.platform,
  env = process.env,
  xvfb = hasXvfb,
} = {}) {
  if (platform === 'darwin') return 'hidden';
  if (platform === 'linux') {
    if (env.CI) return 'display';
    return xvfb() ? 'private-display' : 'inactive';
  }
  return 'inactive';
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
 * `_electron.launch` with the background mode of this system. `foreground: '<why>'` starts
 * the application in front, as before.
 */
export async function launchDesktop({ foreground, ...options } = {}) {
  if (
    foreground !== undefined &&
    (typeof foreground !== 'string' || !foreground)
  )
    throw Error('foreground takes the reason the check needs the foreground');
  const env = { ...(options.env ?? process.env) };
  // A check that names its own mode keeps it.
  const mode = foreground
    ? 'foreground'
    : env[FLAG]
      ? env[FLAG] === '1'
        ? 'hidden'
        : env[FLAG]
      : backgroundMode();
  if (mode !== 'foreground' && !env.CIRCLE_WORKBENCH_TEST_PROFILE)
    throw Error(
      'a check without a test fixture cannot run in the background: give it a fixture, or pass foreground with the reason',
    );
  if (mode === 'hidden') env[FLAG] = '1';
  if (mode === 'inactive') env[FLAG] = 'inactive';
  if (mode === 'private-display') {
    env.DISPLAY = await startPrivateDisplay();
    delete env.WAYLAND_DISPLAY;
  }
  const app = await _electron.launch({ ...options, env });
  if (mode === 'hidden' || mode === 'inactive') watchFocus(app, mode);
  return app;
}

/**
 * In a mode that must not take the keyboard, a focused window when the check closes the
 * application fails the check. It fails through the exit code, so that it cannot replace
 * an error the check is already throwing.
 */
function watchFocus(app, mode) {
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
        `a native check in the ${mode} background mode took the keyboard focus (#688); pass foreground with the reason if it must`,
      );
      process.exitCode = 1;
    }
  };
}
