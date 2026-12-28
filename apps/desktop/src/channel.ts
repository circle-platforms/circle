import { homedir } from 'node:os';
import { join } from 'node:path';
import { circleHome } from '../../../src/paths.js';

// Which build of the application this is. A release is Circle. A beta is what a development
// checkout packages with `npm run package:beta` to run beside a release: Circle (beta), with a
// bundle id and a data folder of its own, so that the two do not share settings, sessions or
// notifications, and without updates, which would put the release in its place.
export interface Channel {
  beta: boolean;
  /** The name the system shows: the bundle, the menu bar, the application list. */
  name: string;
  /** The macOS bundle id and the Windows application user model id. */
  id: string;
  /** The data folder's name in the system's application data folder. */
  folder: string;
}
export const RELEASE: Channel = {
  beta: false,
  name: 'Circle',
  id: 'com.qingshanfeihu.circle',
  folder: 'Circle',
};
export const BETA: Channel = {
  beta: true,
  name: 'Circle (beta)',
  id: 'com.qingshanfeihu.circle.beta',
  folder: 'Circle (beta)',
};
/**
 * The data folders of every copy of Circle on this computer, the terminal's and the first
 * application's included: what is in them is never a file for the model to open.
 */
export function circleDataFolders(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  user = homedir(),
): string[] {
  const applications =
    platform === 'darwin'
      ? join(user, 'Library', 'Application Support')
      : platform === 'win32'
        ? env.APPDATA || join(user, 'AppData', 'Roaming')
        : env.XDG_CONFIG_HOME || join(user, '.config');
  return [
    join(user, '.circle'),
    ...(env.CIRCLE_HOME?.trim() ? [circleHome(env.CIRCLE_HOME.trim())] : []),
    ...[RELEASE.folder, BETA.folder, 'Circle Workbench'].map((folder) =>
      join(applications, folder),
    ),
  ];
}
/** The channel the packaged package.json names; any other or none is a release. */
export function channelOf(manifest: unknown): Channel {
  return manifest !== null &&
    typeof manifest === 'object' &&
    (manifest as { channel?: unknown }).channel === 'beta'
    ? BETA
    : RELEASE;
}
