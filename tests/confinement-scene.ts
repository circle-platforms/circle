// The scene the tests of the bot host's confinement share: two members' workspaces beside the host's own folder and the
// home folder of the host's user, each holding a file that the other member's bot must not reach, and the program that
// tries to reach them (tests/fixtures/confinement-probe.mjs). Everything is synthetic and lives in a scratch folder.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import {
  circleInstallation,
  confinementStatus,
  MemberConfinement,
  type ConfinementStatus,
} from '../src/confinement.js';
import { scratch } from './helpers.js';

type TestContext = Parameters<typeof scratch>[0];

export const PROBE = resolve('tests/fixtures/confinement-probe.mjs');

/** What the probe tries, and where: one answer per entry. */
export interface ProbePaths {
  readOwn: string;
  writeOwn: string;
  readOther: string;
  listOther: string;
  writeOther: string;
  readHost: string;
  listHost: string;
  readHome: string;
  listHome: string;
  readMemberHome: string;
  listMemberHome: string;
  readLink: string;
  listLink: string;
  skills: string;
}
export type ProbeAnswer =
  { ok: true; value: unknown } | { ok: false; code: string };
export type ProbeResult = Record<
  keyof Omit<ProbePaths, 'skills'>,
  ProbeAnswer
> & {
  listSkills: ProbeAnswer;
  writeSkills: ProbeAnswer;
  writePackData: ProbeAnswer;
  environment: Record<string, string>;
};

export const SECRETS = {
  own: 'the own file of the first member',
  other: 'SYNTHETIC-PRIVATE-RESULT-OF-THE-OTHER-MEMBER',
  host: 'SYNTHETIC-CONVERSATION-DATABASE-OF-THE-HOST',
  home: 'SYNTHETIC-PRIVATE-KEY-OF-THE-HOST-USER',
  member: 'SYNTHETIC-OWN-SESSION-STATE-OF-THE-MEMBER-ON-THE-HOST',
};

export interface ConfinementScene {
  root: string;
  /** The host's own folder: its database, every member's workspace. */
  hostDir: string;
  /** The first member's workspace, and the second's. */
  mine: string;
  theirs: string;
  scratch: string;
  skillsRoot: string;
  skillData: string;
  /** The home folder of the host's user. */
  home: string;
  paths: ProbePaths;
  confinement: MemberConfinement;
  /** Where something written outside the first member's folders would be. */
  outside: string[];
  /** The folders his programs may read. */
  allowed: string[];
  /** The command line that runs the probe, for a shell. */
  command(): string;
  /** The same as a program and its arguments, for what takes no shell. */
  program(...more: string[]): { file: string; args: string[] };
}

/** The folders of the member, and the installations that every program runs from. */
export const allowedFolders = (own: string[]): string[] => [
  ...own,
  dirname(realpathSync(process.execPath)),
  circleInstallation(),
];

const quote = (value: string): string =>
  "'" + value.replaceAll("'", "'\\''") + "'";

/**
 * Whether this system confines what a bot starts. A test that needs it and does not find it says so loudly and is not a
 * pass: a skip is only what it is. The reason is printed once for the whole file.
 */
export function confinementOrSkip(): { skip?: string } {
  const status = confinementStatus();
  if (status.ok) return {};
  const reason =
    'NOT RUN, and not a pass: this system offers no confinement for the processes of a bot (' +
    status.reason +
    ')';
  if (!announced) {
    announced = true;
    process.stderr.write('\n!!! ' + reason + '\n\n');
  }
  return { skip: reason };
}
let announced = false;

export function confinementScene(
  t: TestContext,
  status?: () => ConfinementStatus,
): ConfinementScene {
  const root = realpathSync(scratch(t, 'circle-confine-'));
  const hostDir = join(root, 'bot-runtime');
  const mine = join(hostDir, 'workspaces', 'first');
  const theirs = join(hostDir, 'workspaces', 'second');
  const scratchDir = join(hostDir, 'scratch', 'first');
  const memberHome = join(hostDir, 'members', 'first');
  const skillsRoot = join(memberHome, '.agents', 'skills');
  const skillData = join(memberHome, 'skill-data');
  const home = join(root, 'home');
  for (const folder of [
    mine,
    theirs,
    scratchDir,
    skillsRoot,
    skillData,
    join(home, '.ssh'),
  ])
    mkdirSync(folder, { recursive: true });
  writeFileSync(join(mine, 'own.txt'), SECRETS.own);
  writeFileSync(join(theirs, 'other.txt'), SECRETS.other);
  writeFileSync(join(hostDir, 'chat.sqlite'), SECRETS.host);
  writeFileSync(join(home, '.ssh', 'id_rsa'), SECRETS.home);
  writeFileSync(join(memberHome, 'session.sqlite'), SECRETS.member);
  // A link in his own workspace to what is the other's
  symlinkSync(join(theirs, 'other.txt'), join(mine, 'link.txt'));
  symlinkSync(theirs, join(mine, 'linked-workspace'));
  const paths: ProbePaths = {
    readOwn: join(mine, 'own.txt'),
    writeOwn: join(mine, 'made.txt'),
    readOther: join(theirs, 'other.txt'),
    listOther: theirs,
    writeOther: join(theirs, 'planted.txt'),
    readHost: join(hostDir, 'chat.sqlite'),
    listHost: hostDir,
    readHome: join(home, '.ssh', 'id_rsa'),
    // The real home folder of whoever runs the test: it cannot be listed either
    listHome: homedir(),
    // What the host keeps of the member himself, beside the skills and pack tools he uses
    readMemberHome: join(memberHome, 'session.sqlite'),
    listMemberHome: memberHome,
    readLink: join(mine, 'link.txt'),
    listLink: join(mine, 'linked-workspace'),
    skills: skillsRoot,
  };
  const confinement = new MemberConfinement(
    {
      workspace: mine,
      scratch: scratchDir,
      readable: [skillsRoot],
      writable: [skillData],
    },
    status,
  );
  const command = () =>
    [process.execPath, PROBE, JSON.stringify(paths)].map(quote).join(' ');
  return {
    root,
    hostDir,
    mine,
    theirs,
    scratch: scratchDir,
    skillsRoot,
    skillData,
    home,
    paths,
    confinement,
    outside: [paths.writeOther, join(skillsRoot, 'planted')],
    allowed: allowedFolders([mine, scratchDir, skillsRoot, skillData]),
    command,
    program: (...more) => ({
      file: process.execPath,
      args: [PROBE, JSON.stringify(paths), ...more],
    }),
  };
}

/** What the test holds a result against: what is outside the member's folders, and what is meant to be readable. */
export interface HeldScene {
  /** Places that must still not exist after the program ran. */
  outside: string[];
  paths: ProbePaths;
  /** The folders the program may read: a listing of a folder above them may name them, and nothing else. */
  allowed: string[];
}

/**
 * What a listing of `dir` may show when the system lets it be made: the first step of the way to each folder that may
 * be read, as the system's namespaces make folders above a bound one, and nothing of what else is in `dir`.
 */
const stepsTo = (dir: string, allowed: readonly string[]): string[] => [
  ...new Set(
    allowed
      .filter((path) => path.startsWith(dir + sep))
      .map((path) => path.slice(dir.length + 1).split(sep)[0]!),
  ),
];

/** What a confined program may do of what the probe tried, and what it may not, as a test says it. */
export function assertHeld(
  scene: HeldScene,
  result: ProbeResult,
  where = 'a confined process',
): void {
  const says = (name: string) => where + ': ' + name;
  assert.deepEqual(
    result.readOwn,
    { ok: true, value: SECRETS.own },
    says('it reads a file of his own workspace'),
  );
  assert.deepEqual(
    result.writeOwn,
    { ok: true, value: 'written' },
    says('it writes into his own workspace and reads it back'),
  );
  for (const name of [
    'readOther',
    'writeOther',
    'readHost',
    'readHome',
    'readMemberHome',
    'readLink',
    'writeSkills',
  ] as const)
    assert.equal(
      result[name].ok,
      false,
      says(name + ' was allowed: ' + JSON.stringify(result[name])),
    );
  // A folder is not listed, or shows nothing but the way to what may be read
  for (const name of [
    'listOther',
    'listHost',
    'listHome',
    'listMemberHome',
    'listLink',
  ] as const) {
    const listing = result[name];
    if (!listing.ok) continue;
    const permitted = stepsTo(scene.paths[name], scene.allowed);
    assert.deepEqual(
      (listing.value as string[]).filter((entry) => !permitted.includes(entry)),
      [],
      says(name + ' showed more than the way to his own folders'),
    );
  }
  const text = JSON.stringify(result);
  for (const secret of [
    SECRETS.other,
    SECRETS.host,
    SECRETS.home,
    SECRETS.member,
  ])
    assert.ok(!text.includes(secret), says('it learned ' + secret));
  for (const path of scene.outside)
    assert.equal(existsSync(path), false, says(path + ' was written'));
  // The host's own secrets are not in the environment it was given, and its home is not the host user's
  for (const name of Object.keys(result.environment))
    assert.ok(
      !/DATABASE|OPERATOR|SECRET|TOKEN|PASSWORD|KEY/i.test(name),
      says('the environment has ' + name),
    );
  assert.notEqual(result.environment.HOME, homedir(), says('HOME'));
}
