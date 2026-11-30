// The terminal opens a sign-in page with the system's opener ("open" on macOS, "xdg-open" elsewhere), whatever options a
// test gives the runtime. A test that can reach a sign-in puts openers of its own first on PATH: they only write the
// address down, so no browser ever starts. A scripted browser then follows the page, as a person's would, to Circle's
// loopback redirect, unless the test decides that the person has not signed in yet.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { cleanup, scratch } from '../../helpers.js';

type TestContext = Parameters<typeof scratch>[0];

export interface BrowserShim {
  /** Every address the opener was asked to open, in order. */
  opened: string[];
  /** Whether a page that opens is followed at once, as a person who signs in on it. Can be changed at any time. */
  follow: boolean;
  /** Follows the pages that opened and were not followed, the newest first, as a person who signs in on them now. */
  complete(): Promise<void>;
}

async function follow(url: string): Promise<void> {
  try {
    const page = await fetch(url, { redirect: 'manual' });
    const location = page.headers.get('location');
    if (location) await fetch(location);
  } catch {
    /* A page of a sign-in that is over: nothing to follow. */
  }
}

export function shimBrowser(
  t: TestContext,
  { follow: followAtOnce = true }: { follow?: boolean } = {},
): BrowserShim {
  const folder = scratch(t, 'circle-story-bin-');
  const log = join(folder, 'opened.log');
  for (const name of ['open', 'xdg-open']) {
    const path = join(folder, name);
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${log}'\n`);
    chmodSync(path, 0o755);
  }
  const previous = process.env.PATH;
  process.env.PATH = folder + delimiter + (previous ?? '');
  const pending: string[] = [];
  const followed: Promise<void>[] = [];
  const shim: BrowserShim = {
    opened: [],
    follow: followAtOnce,
    async complete() {
      for (const url of pending.splice(0).reverse()) await follow(url);
    },
  };
  let read = 0;
  const timer = setInterval(() => {
    if (!existsSync(log)) return;
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    for (const url of lines.slice(read)) {
      shim.opened.push(url);
      if (shim.follow) followed.push(follow(url));
      else pending.push(url);
    }
    read = lines.length;
  }, 10);
  cleanup(t, async () => {
    clearInterval(timer);
    await Promise.all(followed);
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
  return shim;
}
