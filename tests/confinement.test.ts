import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  bubblewrapInvocation,
  circleInstallation,
  ConfinementUnavailable,
  confinementPolicy,
  confinementStatus,
  forgetConfinementStatus,
  MemberConfinement,
  nodeInstallation,
  seatbeltInvocation,
  seatbeltProfile,
  shellProgram,
  type ConfinementStatus,
} from '../src/confinement.js';
import { scratch } from './helpers.js';

// A system as the policy sees it, without the system: Linux with /usr merged and Circle in /opt
const PRESENT = new Set([
  '/usr',
  '/etc/ssl',
  '/etc/hosts',
  '/etc/resolv.conf',
  '/etc/passwd',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/opt/circle/versions/1',
  '/srv/bot/workspaces/a',
  '/srv/bot/scratch/a',
  '/srv/bot/members/a/.agents/skills',
  '/srv/bot/members/a/skill-data',
]);
const LINKS: Record<string, string> = {
  '/bin': 'usr/bin',
  '/sbin': 'usr/sbin',
  '/lib': 'usr/lib',
  '/lib64': 'usr/lib64',
};
const SCOPE = {
  workspace: '/srv/bot/workspaces/a',
  scratch: '/srv/bot/scratch/a',
  readable: ['/srv/bot/members/a/.agents/skills'],
  writable: ['/srv/bot/members/a/skill-data'],
};
const system = (more: Record<string, unknown> = {}) => ({
  exists: (path: string) => PRESENT.has(path),
  resolve: (path: string): string | undefined => path,
  link: (path: string): string | undefined => LINKS[path],
  node: '/usr',
  circle: '/opt/circle/versions/1',
  ...more,
});
const linux = (more: Record<string, unknown> = {}) =>
  confinementPolicy(SCOPE, { platform: 'linux', ...system(more) });
const program = { file: '/bin/sh', args: ['-c', 'echo hi'], env: {} };
const windows = {
  skip: process.platform === 'win32' && 'the bot host does not run on Windows',
};
const unavailable: () => ConfinementStatus = () => ({
  ok: false,
  reason: 'sandbox-exec is not installed on this Mac',
});
const available: () => ConfinementStatus = () => ({
  ok: true,
  mechanism: 'sandbox-exec',
  program: '/usr/bin/sandbox-exec',
});

test(
  'the policy is the system folders a program needs and the member folders: nothing else is in it',
  windows,
  () => {
    const policy = linux();
    assert.deepEqual(policy.write, [
      '/srv/bot/workspaces/a',
      '/srv/bot/scratch/a',
      '/srv/bot/members/a/skill-data',
    ]);
    assert.deepEqual(policy.read, [
      '/usr',
      '/etc/ssl',
      '/opt/circle/versions/1',
      '/srv/bot/members/a/.agents/skills',
    ]);
    assert.deepEqual(policy.files, [
      '/etc/hosts',
      '/etc/resolv.conf',
      '/etc/passwd',
    ]);
    assert.equal(policy.tmp, '/srv/bot/scratch/a/tmp');
    assert.deepEqual(policy.links, [
      ['/bin', 'usr/bin'],
      ['/sbin', 'usr/sbin'],
      ['/lib', 'usr/lib'],
      ['/lib64', 'usr/lib64'],
    ]);
    // Neither the host's folder, another workspace nor a home folder is named anywhere
    const text = JSON.stringify(policy);
    for (const place of [
      '/srv/bot"',
      'workspaces/b',
      '/home',
      '/root',
      '/Users',
    ])
      assert.ok(!text.includes(place), place + ' is in the policy');
  },
);

test('a path that is not absolute is not a scope', () => {
  assert.throws(
    () =>
      confinementPolicy(
        { ...SCOPE, workspace: 'workspaces/a' },
        { platform: 'linux', ...system() },
      ),
    /workspace of a confinement must be an absolute path/,
  );
});

test('a folder reached through a link is bound by the name a program opens it by, as well as by its real path', () => {
  const policy = linux({
    resolve: (path: string) =>
      path === '/srv/bot/workspaces/a' ? '/mnt/disk/workspaces/a' : path,
  });
  assert.equal(policy.workspace, '/mnt/disk/workspaces/a');
  const { args } = bubblewrapInvocation(policy, program);
  const binds = args.flatMap((arg, at) =>
    arg === '--bind' ? [[args[at + 1], args[at + 2]]] : [],
  );
  assert.deepEqual(
    binds.filter(([from]) => from === '/mnt/disk/workspaces/a'),
    [
      ['/mnt/disk/workspaces/a', '/mnt/disk/workspaces/a'],
      ['/mnt/disk/workspaces/a', '/srv/bot/workspaces/a'],
    ],
  );
});

test('bubblewrap gets new mount, process, IPC and host-name namespaces, binds only the policy and leaves the network alone', () => {
  const { file, args } = bubblewrapInvocation(
    linux(),
    { ...program, cwd: '/srv/bot/workspaces/a' },
    '/usr/bin/bwrap',
  );
  assert.equal(file, '/usr/bin/bwrap');
  for (const flag of [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
  ])
    assert.ok(args.includes(flag), flag);
  // The network is not part of it
  assert.ok(!args.includes('--unshare-net'));
  const binds = args.flatMap((arg, at) =>
    arg === '--bind' || arg === '--ro-bind'
      ? [arg + ' ' + args[at + 1] + ' ' + args[at + 2]]
      : [],
  );
  assert.deepEqual(binds, [
    '--ro-bind /usr /usr',
    '--ro-bind /etc/ssl /etc/ssl',
    '--ro-bind /opt/circle/versions/1 /opt/circle/versions/1',
    '--ro-bind /srv/bot/members/a/.agents/skills /srv/bot/members/a/.agents/skills',
    '--ro-bind /etc/hosts /etc/hosts',
    '--ro-bind /etc/resolv.conf /etc/resolv.conf',
    '--ro-bind /etc/passwd /etc/passwd',
    '--bind /srv/bot/workspaces/a /srv/bot/workspaces/a',
    '--bind /srv/bot/scratch/a /srv/bot/scratch/a',
    '--bind /srv/bot/members/a/skill-data /srv/bot/members/a/skill-data',
  ]);
  // What the system links into /usr stays a link, and nothing is bound at the root
  assert.ok(args.join(' ').includes('--symlink usr/bin /bin'));
  assert.ok(!binds.some((bind) => bind.endsWith(' /')));
  // The program starts in the workspace, after the last option
  const at = args.indexOf('--');
  assert.deepEqual(args.slice(at - 2, at), [
    '--chdir',
    '/srv/bot/workspaces/a',
  ]);
  assert.deepEqual(args.slice(at + 1), ['/bin/sh', '-c', 'echo hi']);
});

test('the macOS profile denies by default and allows only what the policy lists; every path is a parameter and none is text of the profile', () => {
  // A workspace whose name would add a rule if it were written into the profile
  const hostile = '/srv/bot/workspaces/a") (allow default) (subpath "/';
  const policy = confinementPolicy(
    { ...SCOPE, workspace: hostile },
    {
      platform: 'darwin',
      ...system({
        exists: (path: string) => PRESENT.has(path) || path === hostile,
      }),
    },
  );
  const { profile, parameters } = seatbeltProfile(policy, [
    '/srv/bot/members/a/projects/x/run-1.log',
  ]);
  assert.match(profile, /^\(version 1\)\n\(deny default\)\n/);
  assert.ok(!profile.includes('allow default'));
  assert.ok(!profile.includes('/srv'));
  assert.ok(parameters.some((parameter) => parameter.endsWith('=' + hostile)));
  // Reading is never granted to the whole disk, and the network is as the host has it
  assert.ok(!profile.includes('(subpath "/")'));
  assert.match(profile, /\(allow network-outbound \(remote ip\)\)/);
  // Writing: the workspace, the scratch folder and the data a pack keeps; and the one file handed over as output
  const writes = profile
    .split('\n')
    .filter((line) => /^\(allow .*file-write/.test(line));
  assert.equal(writes.length, 2);
  assert.match(
    writes[0]!,
    /^\(allow file-write\* (\(subpath \(param "D\d+"\)\) ?){3}\)$/,
  );
  assert.match(
    writes[1]!,
    /^\(allow file-read-metadata file-write-data \(literal \(param "S\d+"\)\)\)$/,
  );
  // What the system's own baseline lets any process write, a core dump under /cores, is no place of his
  assert.ok(profile.includes('(deny file-write-create (subpath "/cores"))'));
});

test('sandbox-exec is given its parameters, then the profile, then the program as it was', () => {
  const policy = confinementPolicy(SCOPE, { platform: 'darwin', ...system() });
  const { file, args } = seatbeltInvocation(
    policy,
    program,
    '/usr/bin/sandbox-exec',
  );
  assert.equal(file, '/usr/bin/sandbox-exec');
  const profileAt = args.indexOf('-p');
  assert.ok(
    args
      .slice(0, profileAt)
      .every((arg, at) => (at % 2 ? /^[A-Z]\d+=/.test(arg) : arg === '-D')),
  );
  assert.deepEqual(args.slice(profileAt + 2), ['/bin/sh', '-c', 'echo hi']);
});

test(
  'a confined process gets the few names of the host environment a program needs, a PATH of folders it may read, and a HOME and TMPDIR of its own',
  windows,
  (t) => {
    const root = realpathSync(scratch(t));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    const confinement = new MemberConfinement(
      { workspace, scratch: join(root, 'scratch') },
      unavailable,
    );
    const ambient = {
      PATH: ['/usr/bin', '/bin', join(root, 'not-here', 'bin')].join(':'),
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      TZ: 'UTC',
      USER: 'service',
      HOME: '/home/service',
      TMPDIR: '/var/tmp/host',
      DATABASE_URL: 'postgres://service:pw@127.0.0.1/db',
      CIRCLE_HUB_OPERATOR_TOKEN: 'host-token',
      AWS_SECRET_ACCESS_KEY: 'host-key',
      SSH_AUTH_SOCK: '/run/agent.sock',
      NODE_OPTIONS: '--require /tmp/x.js',
      HTTP_PROXY: 'http://192.0.2.1:3128',
      HTTPS_PROXY: 'http://user:pw@proxy.example:3128',
    };
    const env = confinement.environment(
      { CIRCLE_SESSION_ID: 'session-1', LC_ALL: undefined },
      ambient,
    );
    assert.deepEqual(
      Object.keys(env).sort(),
      [
        'CIRCLE_SESSION_ID',
        'HOME',
        'HTTP_PROXY',
        'LANG',
        'PATH',
        'TMPDIR',
        'TZ',
        'USER',
      ].sort(),
    );
    assert.equal(env.HOME, join(root, 'scratch'));
    assert.equal(env.TMPDIR, join(root, 'scratch', 'tmp'));
    const folders = env.PATH!.split(':');
    assert.ok(folders.includes('/usr/bin') || folders.includes('/bin'));
    assert.ok(!folders.some((folder) => folder.includes('not-here')));
    assert.ok(folders.every((folder) => realpathSync(folder) === folder));
  },
);

test(
  "a variable passed on exactly as the host has it is the host's and is dropped; one the caller sets is kept, also over an ambient one",
  windows,
  (t) => {
    const root = realpathSync(scratch(t));
    mkdirSync(join(root, 'workspace'));
    const confinement = new MemberConfinement(
      { workspace: join(root, 'workspace'), scratch: join(root, 'scratch') },
      unavailable,
    );
    const ambient = {
      DATABASE_URL: 'postgres://service:pw@127.0.0.1/db',
      LANG: 'en_US.UTF-8',
    };
    const env = confinement.environment(
      {
        ...ambient,
        LANG: 'C',
        PACK_VARIABLE: "the pack's own",
      },
      ambient,
    );
    assert.equal(env.DATABASE_URL, undefined);
    assert.equal(env.LANG, 'C');
    assert.equal(env.PACK_VARIABLE, "the pack's own");
  },
);

test(
  'where the system cannot confine, nothing is started: the process is refused with the reason, and the member can be told',
  windows,
  () => {
    const refusals: string[] = [];
    const confinement = new MemberConfinement(SCOPE, unavailable);
    confinement.onRefused = (reason) => refusals.push(reason);
    assert.equal(
      confinement.unavailable(),
      'sandbox-exec is not installed on this Mac',
    );
    for (const start of [
      () => confinement.wrap(program),
      () => confinement.assertAvailable(),
    ])
      assert.throws(start, (error: unknown) => {
        assert.ok(error instanceof ConfinementUnavailable);
        assert.equal(error.code, 'confinement_unavailable');
        assert.match(
          error.message,
          /nothing was started: sandbox-exec is not installed on this Mac/,
        );
        assert.match(error.message, /in any approval mode/);
        return true;
      });
    assert.deepEqual(refusals, [
      'sandbox-exec is not installed on this Mac',
      'sandbox-exec is not installed on this Mac',
    ]);
  },
);

test(
  "a process that is wrapped starts in the member's own folders, whatever folder it was meant for",
  windows,
  (t) => {
    const root = realpathSync(scratch(t));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    const confinement = new MemberConfinement(
      { workspace, scratch: join(root, 'scratch') },
      available,
    );
    const elsewhere = confinement.wrap({ ...program, cwd: root });
    assert.equal(elsewhere.cwd, workspace);
    assert.equal(elsewhere.file, '/usr/bin/sandbox-exec');
    assert.deepEqual(elsewhere.args.slice(-3), ['/bin/sh', '-c', 'echo hi']);
    assert.equal(
      confinement.wrap({ ...program, cwd: workspace }).cwd,
      workspace,
    );
    // What it gets as its environment is the confined one
    assert.equal(elsewhere.env.HOME, join(root, 'scratch'));
  },
);

test('whether the system confines is found out once, by running a confined program, and kept', () => {
  forgetConfinementStatus();
  const first = confinementStatus();
  assert.equal(confinementStatus(), first);
  if (first.ok)
    assert.equal(
      first.mechanism,
      process.platform === 'darwin' ? 'sandbox-exec' : 'bubblewrap',
    );
  else assert.ok(first.reason.length > 0);
  forgetConfinementStatus();
  assert.deepEqual(confinementStatus(), first);
});

test('the installations that programs run from are found from the program and the module', () => {
  // The programs named here are on no machine: one that is there is followed to where it really is (the next test), and
  // a machine with Node from Homebrew has /opt/homebrew/bin/node as a link into its Cellar
  assert.equal(
    nodeInstallation('/usr/local/lib/synthetic-node/bin/node'),
    '/usr/local/lib/synthetic-node',
  );
  assert.equal(
    nodeInstallation('/opt/synthetic-tools/node'),
    '/opt/synthetic-tools',
  );
  // Where the prefix is one that many programs share, the folder of the program and not the prefix
  assert.equal(
    nodeInstallation('/usr/local/bin/synthetic-node'),
    '/usr/local/bin',
  );
  assert.equal(
    nodeInstallation('/opt/homebrew/bin/synthetic-node'),
    '/opt/homebrew/bin',
  );
  assert.equal(nodeInstallation('/usr/bin/synthetic-node'), '/usr/bin');
  assert.equal(
    nodeInstallation('/opt/homebrew/Cellar/synthetic-node/24.1.0/bin/node'),
    '/opt/homebrew/Cellar/synthetic-node/24.1.0',
  );
  assert.equal(
    circleInstallation('/srv/circle/src/confinement.ts'),
    '/srv/circle',
  );
  assert.equal(
    circleInstallation('/srv/circle/dist/confinement.js'),
    '/srv/circle',
  );
  assert.deepEqual(shellProgram('echo hi'), {
    file: '/bin/sh',
    args: ['-c', 'echo hi'],
  });
});

test(
  'a program that is a link is followed to the installation it is in',
  windows,
  (t) => {
    const root = scratch(t, 'c-install-');
    const installation = join(root, 'Cellar', 'synthetic-node', '1.0.0');
    mkdirSync(join(installation, 'bin'), { recursive: true });
    writeFileSync(join(installation, 'bin', 'node'), '');
    mkdirSync(join(root, 'bin'));
    symlinkSync(join(installation, 'bin', 'node'), join(root, 'bin', 'node'));
    assert.equal(nodeInstallation(join(root, 'bin', 'node')), installation);
  },
);
