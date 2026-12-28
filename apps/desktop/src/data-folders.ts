import { homedir } from 'node:os';
import { join } from 'node:path';
import { circleHome } from '../../../src/paths.js';
import { BETA, RELEASE } from './channel';

/**
 * The data folders of every copy of Circle on this computer, the terminal's and the first
 * application's included: what is in them is never a file for the model to open. It is no part
 * of channel.ts, which the packaging script runs as it is and can import nothing that is built.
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
