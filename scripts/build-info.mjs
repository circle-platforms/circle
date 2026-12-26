import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const checkout = fileURLToPath(new URL('../', import.meta.url));
/** What the program is built from. A change elsewhere in the checkout is in no build of it. */
const SOURCES = [
  'src',
  'docs',
  'scripts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.build.json',
];

/**
 * The version and the commit of a checkout, and whether `sources` hold a change that is in no
 * commit. The commit is null where there is none to name: no Git, or a source archive, also one
 * unpacked inside another repository, whose commit is not Circle's.
 */
export function readCheckout(sources = SOURCES, root = checkout) {
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
  const { version } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  );
  try {
    const [above, commit] = git('rev-parse', '--show-prefix', 'HEAD').split(
      '\n',
    );
    if (above === '' && /^[0-9a-f]{40}$/.test(commit))
      return {
        version,
        commit,
        modified:
          git(
            'status',
            '--porcelain',
            '--untracked-files=all',
            '--',
            ...sources,
          ).trim() !== '',
      };
  } catch {
    // Not a checkout: the build says so instead of failing
  }
  return { version, commit: null, modified: false };
}

/** Writes `build.json` into a build: what src/build_info.ts reads beside itself. */
export function writeBuildInfo(out, alsoFrom = []) {
  writeFileSync(
    join(out, 'build.json'),
    JSON.stringify(readCheckout([...SOURCES, ...alsoFrom]), null, 2) + '\n',
  );
}
