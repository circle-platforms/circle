// Which commit this Circle was built from: two builds of one version are not the same program. The build writes it as
// `build.json` beside the compiled modules (scripts/build-info.mjs), the desktop application's beside its bundled runtime.
import { readFileSync } from 'node:fs';
import { isRecord } from './settings.js';
import { VERSION } from './version.js';

export interface BuildInfo {
  version: string;
  /** The full commit, or null for a Circle run from its sources and for a build that found no commit to name. */
  commit: string | null;
  /** The sources held a change that is in no commit, so the commit alone does not say what was built. */
  modified: boolean;
}

export function readBuildInfo(file: () => URL | string): BuildInfo {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file(), 'utf8'));
  } catch {
    // Run from the sources: no build wrote one
  }
  const commit =
    isRecord(raw) &&
    typeof raw.commit === 'string' &&
    /^[0-9a-f]{40}$/.test(raw.commit)
      ? raw.commit
      : null;
  return {
    version: VERSION,
    commit,
    modified: commit !== null && isRecord(raw) && raw.modified === true,
  };
}

let known: BuildInfo | undefined;
/** The build this process runs, read once. */
export const buildInfo = (): BuildInfo =>
  (known ??= readBuildInfo(() => new URL('./build.json', import.meta.url)));

/**
 * The version with the build's commit, as the interface shows it and servers are told it: `1.26.5+0c47b795`, and
 * `1.26.5+0c47b795.modified` for a build with changes that are in no commit. What stands after the `+` is build metadata
 * of a semantic version: it takes no part in a comparison.
 */
export function buildVersion(info: BuildInfo = buildInfo()): string {
  return info.commit === null
    ? info.version
    : `${info.version}+${info.commit.slice(0, 8)}${info.modified ? '.modified' : ''}`;
}
