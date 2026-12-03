// Matching a file's path against a glob, for the settings and hooks that name files by pattern.
// No import but the path module's: what reads instruction files uses it as well as the hooks.
import { posix, win32 } from 'node:path';

/** Forward slashes, no trailing slash. Windows paths are compared case-insensitively. */
export function normalizeGlobPath(
  path: string,
  platform: NodeJS.Platform,
): string {
  const api = platform === 'win32' ? win32 : posix;
  let text = api.normalize(path).replace(/\\/g, '/');
  if (platform === 'win32') text = text.toLowerCase();
  if (text.length > 1) text = text.replace(/\/+$/, '');
  return text;
}

/** `*` stays inside one segment, `**` crosses segments, `?` is one character of a segment; the whole path has to match. */
export function globRegExp(pattern: string): RegExp {
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
      continue;
    }
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`);
}
