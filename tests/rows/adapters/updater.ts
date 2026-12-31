import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Row } from '../../rows.test.js';

type UpdaterState = {
  phase: string;
  version?: string;
  updated?: string;
};

type UpdaterInstance = {
  state: UpdaterState;
  start(): Promise<UpdaterState>;
  check(userInitiated?: boolean): Promise<UpdaterState>;
  download(): Promise<UpdaterState>;
  subscribe(listener: (state: UpdaterState) => void): () => void;
};

type UpdaterModule = {
  Updater: new (options: Record<string, unknown>) => UpdaterInstance;
  detachImage(
    mount: string,
    run: (args: string[]) => Promise<unknown>,
    isMounted: () => boolean,
  ): Promise<void>;
};

const INSTALLER = 'circle-desktop-1.1.0-windows-x64.msi';

const sha = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');

async function withReleaseServer(
  version: string,
  files: Record<string, Buffer | string>,
  run: (releases: string) => Promise<unknown>,
): Promise<unknown> {
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/releases/latest') {
      res.writeHead(302, { Location: `/releases/tag/v${version}` }).end();
    } else if (path === `/releases/tag/v${version}`) {
      res.writeHead(200).end();
    } else {
      const name = path.replace(`/releases/download/v${version}/`, '');
      const body = files[name];
      if (body === undefined) res.writeHead(404).end();
      else
        res
          .writeHead(200, { 'Content-Length': Buffer.byteLength(body) })
          .end(body);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    return await run(`http://127.0.0.1:${port}/releases`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function withScratch(
  prefix: string,
  run: (root: string) => Promise<unknown>,
): Promise<unknown> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await run(root);
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 50,
    });
  }
}

function msiInstallation(root: string) {
  const target = join(root, 'Program Files', 'Circle');
  mkdirSync(target, { recursive: true });
  return {
    kind: 'msi',
    target,
    executable: join(target, 'Circle.exe'),
    asset: (version: string) => `circle-desktop-${version}-windows-x64.msi`,
  };
}

export async function run(
  input: unknown,
  row: Row & { repo: string },
): Promise<unknown> {
  const mod = (await import(
    pathToFileURL(join(row.repo, 'apps/desktop/src/updater.ts')).href
  )) as UpdaterModule;
  const spec = input as Record<string, unknown>;
  const scenario = spec.case;

  if (scenario === 'late-daily-check') {
    const msi = 'an installer package';
    return withScratch('circle-row-updater-late-', (root) =>
      withReleaseServer(
        '1.1.0',
        {
          [INSTALLER]: msi,
          [`${INSTALLER}.sha256`]: `${sha(msi)}  ${INSTALLER}\n`,
        },
        async (releases) => {
          let answerDaily: (version: string) => void = () => {};
          let asked = 0;
          const updater = new mod.Updater({
            version: '1.0.0',
            home: join(root, 'home'),
            folder: join(root, 'updates'),
            installation: msiInstallation(root),
            releases,
            latest: () =>
              ++asked === 1
                ? new Promise<string>((resolve) => {
                    answerDaily = resolve;
                  })
                : Promise.resolve('1.1.0'),
            launch: () => {
              throw new Error('nothing to install');
            },
            quit: () => {
              throw new Error('nothing to install');
            },
          });
          const seen: string[] = [];
          updater.subscribe((state) => seen.push(state.phase));
          const daily = updater.check(false);
          const userCheck = await updater.check();
          const downloaded = await updater.download();
          answerDaily('1.1.0');
          const lateResult = await daily;
          return {
            userCheck,
            downloaded,
            lateResult,
            state: updater.state,
            lastSeen: seen.at(-1),
            asked,
          };
        },
      ),
    );
  }

  if (scenario === 'leftover-ebusy') {
    return withScratch('circle-row-updater-ebusy-', async (root) => {
      const folder = join(root, 'updates');
      mkdirSync(folder);
      const errPath = join(folder, 'install.json.err');
      const pendingPath = join(folder, 'pending.json');
      const seed = () => {
        writeFileSync(
          pendingPath,
          JSON.stringify({ version: '1.1.0', from: '1.0.0' }),
        );
        writeFileSync(join(folder, 'install.json'), '{}');
        writeFileSync(join(folder, 'install.json.out'), '');
        writeFileSync(errPath, '');
        writeFileSync(join(folder, 'install.log'), 'Mon installed\n');
      };
      const runMode = async (mode: 'brief' | 'held' | 'denied') => {
        seed();
        const tries = new Map<string, number>();
        const updater = new mod.Updater({
          version: '1.1.0',
          home: join(root, 'home'),
          folder,
          launch: () => {
            throw new Error('nothing to install');
          },
          quit: () => {
            throw new Error('nothing to install');
          },
          remove: async (path: string) => {
            const count = (tries.get(path) ?? 0) + 1;
            tries.set(path, count);
            if (path === errPath) {
              if (mode === 'denied')
                throw Object.assign(new Error('EACCES: permission denied'), {
                  code: 'EACCES',
                });
              if (mode === 'held' || (mode === 'brief' && count < 3))
                throw Object.assign(
                  new Error(`EBUSY: resource busy or locked, unlink '${path}'`),
                  { code: 'EBUSY' },
                );
            }
            rmSync(path, { recursive: true, force: true });
          },
        });
        const result = await updater.start();
        const files = readdirSync(folder).sort();
        if (mode === 'held') rmSync(errPath, { force: true });
        return {
          result,
          errTries: tries.get(errPath) ?? 0,
          pendingTries: tries.get(pendingPath) ?? 0,
          files,
        };
      };
      return {
        brief: await runMode('brief'),
        held: await runMode('held'),
        denied: await runMode('denied'),
      };
    });
  }

  if (scenario === 'version-check-equal-or-newer') {
    const latestVersion = String(spec.latest ?? '1.7.4');
    const versions = spec.versions as string[];
    return withScratch('circle-row-updater-ver-', (root) =>
      withReleaseServer(latestVersion, {}, async (releases) => {
        const out: UpdaterState[] = [];
        for (const version of versions) {
          const updater = new mod.Updater({
            version,
            home: join(root, 'home'),
            folder: join(root, 'updates'),
            releases,
            launch: () => {},
            quit: () => {},
          });
          out.push(await updater.check());
        }
        return out;
      }),
    );
  }

  if (scenario === 'detach-image') {
    const mode = spec.mode as 'plain' | 'force' | 'stuck';
    const fail = (text: string) => Promise.reject(new Error(text));
    let mounted = true;
    const calls: string[][] = [];
    await mod.detachImage(
      '/staged/mount',
      (args) => {
        calls.push(args);
        if (mode === 'plain') {
          if (args.includes('-force'))
            return fail('hdiutil: detach failed - No such file or directory');
          mounted = false;
          return fail('hdiutil: couldn\'t unmount "disk4" - Resource busy');
        }
        if (mode === 'force') {
          if (args.includes('-force')) mounted = false;
          return fail('hdiutil: detach failed');
        }
        return fail('hdiutil: detach failed - Resource busy');
      },
      () => mounted,
    );
    return { calls, mounted };
  }

  throw new Error(`unknown updater adapter case: ${String(scenario)}`);
}
