import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { win32, posix } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
const exec = promisify(execFile);
/** What the first line prints when it reads the next: not in the line itself as typed. */
export const JOURNEY_PROMPT = 'JOURNEY_INPUT?';
/**
 * The lines the journey types into a shell. The next is typed once the shell has printed
 * JOURNEY_PROMPT: on Linux, bash reads a command with the terminal's CR to NL turned off,
 * so an Enter that arrives before it turns that back on ends no line, and `read` waits for
 * ever (0 of 20 in a plain bash 5.2 without Circle; #702).
 */
export function journeyShellInput(platform = process.platform) {
  return platform === 'win32'
    ? [
        'set /p answer=JOURNEY_^INPUT? \r',
        'native-input\r',
        'echo JOURNEY_ECHO:%answer%\r',
      ]
    : [
        "printf 'JOURNEY_%s? ' INPUT; read answer; printf '\\nJOURNEY_ECHO:%s\\n' \"$answer\"\n",
        'native-input\n',
      ];
}
export async function isolatedJourneyPath({
  platform = process.platform,
  environment = process.env,
  findGit = async () => (await exec('where.exe', ['git.exe'])).stdout,
} = {}) {
  if (platform !== 'win32') return '/usr/bin:/bin:/usr/sbin:/sbin';
  const git = (await findGit())
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => win32.isAbsolute(value) && /\\git\.exe$/i.test(value));
  if (
    !git ||
    !environment.SystemRoot ||
    !win32.isAbsolute(environment.SystemRoot)
  )
    throw Error(
      'Windows native journey requires the runner Git executable and SystemRoot',
    );
  return [
    win32.join(environment.SystemRoot, 'System32'),
    win32.dirname(git),
  ].join(';');
}
export async function assertBundledJourneyNode(executable) {
  const result = await exec(
    executable,
    ['-p', 'JSON.stringify({path:process.execPath,version:process.version})'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } },
  );
  const value = JSON.parse(result.stdout);
  assert.equal(value.version, 'v24.21.0');
  assert.equal(await realpath(value.path), await realpath(executable));
  return value;
}

export function journeyBundledNodePath({
  desktopRoot,
  applicationPath,
  platform = process.platform,
}) {
  const paths = platform === 'win32' ? win32 : posix;
  const dist = applicationPath
    ? paths.join(
        applicationPath,
        platform === 'darwin'
          ? 'Contents/Resources/app.asar.unpacked/dist'
          : 'resources/app.asar.unpacked/dist',
      )
    : paths.join(desktopRoot, 'dist');
  return paths.join(
    dist,
    'tools',
    'node',
    'bin',
    platform === 'win32' ? 'node.exe' : 'node',
  );
}
export function journeyNodeCommand(
  executable,
  script,
  platform = process.platform,
) {
  if (platform === 'win32') {
    if ([executable, script].some((value) => /[%!^"\r\n]/.test(value)))
      throw Error('Windows fixture path contains command expansion characters');
    return `"${executable}" "${script}"\r`;
  }
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  return `${quote(executable)} ${quote(script)}\r`;
}

export function journeyBundledNodeFromApp(
  { isPackaged, resourcesPath, appPath },
  platform = process.platform,
) {
  const paths = platform === 'win32' ? win32 : posix;
  const dist = isPackaged
    ? paths.join(resourcesPath, 'app.asar.unpacked/dist')
    : paths.join(appPath, 'dist');
  return paths.join(
    dist,
    'tools/node/bin',
    platform === 'win32' ? 'node.exe' : 'node',
  );
}
