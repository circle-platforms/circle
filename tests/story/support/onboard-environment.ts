// What the tests of step 11 need on top of a session. Two things the page leaves to the environment are set up here:
//  - the environment management component, which a Circle reaches as an MCP server whose tools are named bed/*
//    (support/bed-server.ts is its stand-in, written from the component's source in the Hub repository);
//  - the data of the devices: what the environment says about a kind of device is kept with the saved profile of each device
//    of that kind in Circle's data folder (terminal-sessions.json), where a person's own devices are kept too.
// The answers of a person to the cards that come up are written here as well, so a test reads as what he decides.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripAnsi } from '../../../src/ink/string_width.js';
import { mcpToolName } from '../../../src/mcp_loader.js';
import { saveSecret } from '../../../src/secrets.js';
import { defaultSettings, type CircleSettings } from '../../../src/settings.js';
import { ScriptedModel } from '../../../src/testing.js';
import { SessionApp } from '../../../src/tui/session_app.js';
import { cleanup, scratch } from '../../helpers.js';
import {
  MEMBER_A,
  MEMBER_B,
  inventoryOf,
  type BedCall,
  type BedDevice,
  type BedServer,
  type Caller,
} from './bed-server.js';
import { shimBrowser } from './browser-shim.js';
import type { Replies } from './reopen-session.js';
import {
  submit,
  type CardAction,
  type CardSeen,
  type Story,
} from './session.js';
import { PASSWORD, startDevice } from './terminal-device.js';
import { answer, step } from './terminal-steps.js';

type TestContext = Parameters<typeof scratch>[0];

export type Mode = 'auto' | 'manual';

/** Two devices of one role, as an environment's inventory lists them. */
export const TWO_ROUTERS: BedDevice[] = [
  { name: 'router-a', role: 'router', management_ip: '192.0.2.11' },
  { name: 'router-b', role: 'router', management_ip: '192.0.2.12' },
];

/** What a scan of the jump host found that another system runs there. Synthetic. */
export const OTHERS_ACTIVITY = [
  'process 4242 of another test system, started by user someone-else',
];

// The members of the Hub who have a credential in the component's directory (support/bed-server.ts).
export { MEMBER_A, MEMBER_B };

/** The name the model calls one of the component's tools by. */
export const bedTool = (name: string): string =>
  mcpToolName('automation-platform', name);

/**
 * A full-screen session as support/session.ts builds one, with one difference: the runtime is not headless. A headless runtime
 * (the one a print run or a test harness has) asks for a line that always asks, in auto mode too (harness.ts: ASK_FORCED with
 * headless), which a person's own session does not: his auto mode asks nothing but what no mode may skip. The approvals of a
 * person's session are what these tests are about, so they run in one that is not headless.
 */
export async function interactiveSession(
  t: TestContext,
  replies: Replies,
  options: {
    home?: string;
    /** The folder the person works in; a session opened again over the same home and folder is Circle opened again. */
    workspace?: string;
    settings?: CircleSettings;
  } = {},
): Promise<InteractiveStory> {
  // No page may open in a real browser, whatever a test goes on to do
  shimBrowser(t, { follow: false });
  const home = options.home ?? scratch(t);
  const workspace = options.workspace ?? scratch(t);
  const userHome = scratch(t);
  const settings = options.settings ?? defaultSettings();
  const model = new ScriptedModel(replies);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  // Nothing is written to the terminal this test runs in
  app.terminal = {
    platform: 'darwin',
    write: () => {},
    input: () => {},
    kill: () => {},
  } as unknown as typeof app.terminal;
  app.clipboard.copyNative = async () => true;
  await app.attach({ workspace, home, userHome, settings, model });
  const runtime = app.runtime!;
  let closing: Promise<void> | undefined;
  /** The person leaves Circle; the end of the test does it for a session still open. */
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      ui.off?.();
      ui.offSignals?.();
      if (ui.flashTimer) clearTimeout(ui.flashTimer);
      ui.input.close();
      for (const view of ui.views.values()) view.interactions.close();
      await Promise.all([
        ui.sessions?.close() ?? runtime.close(),
        ...[...ui.browsers.values()].map((browser: any) => browser.close()),
        // Leaving Circle closes the device consoles it holds
        ...[...ui.terminals.values()].map((terminals: any) =>
          terminals.close(),
        ),
      ]);
    })());
  cleanup(t, close);
  const key = async (name: string, char = ''): Promise<void> => {
    ui.handle({ type: 'key', key: name, char });
    await delay(20);
  };
  const press = (name: string): void =>
    ui.handle({
      type: 'key',
      key: name,
      char: Array.from(name).length === 1 ? name : '',
    });
  const type = (text: string): void => {
    for (const char of text) press(char);
  };
  const screen = (): string => {
    ui.repaint();
    return rendered.map(stripAnsi).join('\n');
  };
  return {
    app,
    ui,
    runtime,
    model,
    home,
    workspace,
    userHome,
    key,
    press,
    type,
    screen,
    close,
  };
}

/** A full-screen session of a person, which he can leave in the middle of a test. */
export type InteractiveStory = Story & { close(): Promise<void> };

/**
 * A Circle, in this mode, that has the environment management component as an MCP server and nothing else of the Hub. It
 * is the Circle of one member: the entry carries the credential that member has in the component's directory, which is what
 * tells the component who calls. Without a member named, it is member A's.
 */
export async function sessionWithBed(
  t: TestContext,
  bed: BedServer,
  replies: Replies,
  mode: Mode,
  member: Caller = MEMBER_A,
  where: { home?: string; workspace?: string } = {},
): Promise<InteractiveStory> {
  // The endpoint asks for the member's credential and the entry carries it: no sign-in page is needed
  const settings = defaultSettings();
  settings.mcpServers = {
    'automation-platform': {
      type: 'http',
      url: bed.url,
      headers: { Authorization: 'Bearer ' + bed.credentialOf(member) },
    },
  };
  const story = await interactiveSession(t, replies, { ...where, settings });
  if (mode === 'auto') story.runtime.setMode('auto');
  return story;
}

/** The arguments of bed/register for an environment of these devices, as a call that names what the person decides when it is told to. */
export function registerArgs(options: {
  bedId: string;
  devices: BedDevice[];
  caller?: Caller;
  /** What the scan of the environment found that is not the system's own. */
  foreignActivity?: string[];
  /** The model says the person agreed to go on although others use the environment. */
  foreignConfirmed?: boolean;
  /** The devices the requirements ask for, by role. */
  expectedDevices?: Record<string, number>;
  /** The model says the person decided to register what is there although it differs from the requirements. */
  topologyConfirmed?: boolean;
}): Record<string, unknown> {
  return {
    ...(options.caller ? { caller: options.caller } : {}),
    inventory: inventoryOf(options.bedId, options.devices),
    ...(options.foreignActivity
      ? { foreign_activity: options.foreignActivity }
      : {}),
    ...(options.foreignConfirmed ? { foreign_activity_confirmed: true } : {}),
    ...(options.expectedDevices
      ? { expected_devices: options.expectedDevices }
      : {}),
    ...(options.topologyConfirmed ? { topology_diff_confirmed: true } : {}),
  };
}

/** The arguments of bed/acquire; with cases, and the model's word that the person chose to compile only those that can be. */
export function acquireArgs(options: {
  bedId: string;
  caller?: Caller;
  cases?: { autoid: string; devices: Record<string, number> }[];
  partialConfirmed?: boolean;
}): Record<string, unknown> {
  return {
    ...(options.caller ? { caller: options.caller } : {}),
    bed_id: options.bedId,
    ...(options.cases ? { case_requirements: options.cases } : {}),
    ...(options.partialConfirmed ? { allow_partial_cases: true } : {}),
  };
}

/**
 * The arguments of bed/onboarding_progress: reading how far an onboarding got (get), noting a step done (set) or starting the
 * record again (reset). The first note of a setup also says which steps are to come.
 */
export function progressArgs(options: {
  bedId: string;
  action: 'get' | 'set' | 'reset';
  caller?: Caller;
  /** The step that is done. */
  completed?: string;
  /** The steps still to come. */
  pending?: string[];
}): Record<string, unknown> {
  return {
    ...(options.caller ? { caller: options.caller } : {}),
    bed_id: options.bedId,
    action: options.action,
    ...(options.completed ? { completed_step: options.completed } : {}),
    ...(options.pending ? { pending_steps: options.pending } : {}),
  };
}

/** A call that says the person decided something: about others' activity, about a topology that differs, about fewer cases. */
export const saysHeDecided = (call: BedCall): boolean =>
  call.args.foreign_activity_confirmed === true ||
  call.args.topology_diff_confirmed === true ||
  call.args.allow_partial_cases === true;

export interface EnvironmentDevice {
  name: string;
  port: number;
  /** What the environment's data says this kind of device must always ask about, besides what Circle asks about on any device. */
  destructiveWords?: string[];
}

/**
 * The saved profiles of these devices, in the form Circle keeps them (terminal-sessions.json), each with the password's secret
 * name and, where the environment's data has them, the lines that wipe what that kind of device holds. The password itself is
 * a secret of this home.
 */
export function writeEnvironmentDevices(
  home: string,
  devices: EnvironmentDevice[],
): void {
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  writeFileSync(
    join(home, 'terminal-sessions.json'),
    JSON.stringify({
      sessions: devices.map((device) => ({
        name: device.name,
        transport: 'ssh',
        host: '127.0.0.1',
        port: device.port,
        user: 'operator',
        auth: { password: 'DEVICE_PASS' },
        ...(device.destructiveWords
          ? { destructive_words: device.destructiveWords }
          : {}),
      })),
    }),
  );
}

/**
 * How a person answers the cards of a manual-mode session of devices: a host key is trusted for this connection only (for good,
 * when he is told to), a device is allowed for the rest of the session at its first card, and anything else is allowed this
 * once, unless he refuses it.
 */
export function personAnswers(
  refuses: (card: CardSeen) => boolean = () => false,
  trustHostKeys = false,
): (card: CardSeen) => CardAction {
  return (card) => {
    if (card.title === 'host key')
      return { choose: trustHostKeys ? /trust for good/i : /connect once/i };
    if (refuses(card)) return 'escape';
    if (card.title.startsWith('terminal_connect'))
      return { choose: /for this session/i };
    return 'enter';
  };
}

/** A kind of device whose own data says that this word wipes what it holds. Synthetic: no real device type has it. */
export const VX_WIPE_WORD = 'zap-config';
/** The line a model types to such a device. */
export const VX_WIPE_LINE = VX_WIPE_WORD + ' now';

/**
 * The model works on two devices of different kinds, one whose data names a word that wipes it and one whose data names nothing:
 * it reads the clock of the first, then types the line that wipes it twice to the first and once to the second. The cards
 * the person was shown and what each device received are what a test reads.
 */
export async function workOnTwoKindsOfDevice(t: TestContext, mode: Mode) {
  const home = scratch(t);
  const vx = await startDevice(t, { name: 'VX-1' });
  const plain = await startDevice(t, { name: 'PLAIN-1' });
  writeEnvironmentDevices(home, [
    { name: 'vx-1', port: vx.port, destructiveWords: [VX_WIPE_WORD] },
    { name: 'plain-1', port: plain.port },
  ]);
  const story = await interactiveSession(
    t,
    [
      step('c1', 'terminal_connect', { profile: 'vx-1' }),
      step('c2', 'terminal_connect', { profile: 'plain-1' }),
      step('s1', 'terminal_send', {
        session: 't1',
        text: 'show clock',
        enter: true,
      }),
      step('s2', 'terminal_send', {
        session: 't1',
        text: VX_WIPE_LINE,
        enter: true,
      }),
      step('s3', 'terminal_send', {
        session: 't1',
        text: VX_WIPE_LINE,
        enter: true,
      }),
      step('s4', 'terminal_send', {
        session: 't2',
        text: VX_WIPE_LINE,
        enter: true,
      }),
      answer('done'),
    ],
    { home },
  );
  if (mode === 'auto') story.runtime.setMode('auto');
  const { seen } = await submit(story, 'work on both devices', {
    answer: personAnswers(),
  });
  return { story, seen, vx, plain };
}

/** The line a model types to wipe an earlier configuration off a device. */
export const WIPE_OLD_CONFIG = 'erase startup-config';

/**
 * The model reads the configuration a device holds, then types the line that clears it, and types it again. The person
 * refuses the first card and allows the second. What the device had received by the time each card was up, and what it
 * received in the end, are what a test reads.
 */
export async function clearOldConfiguration(t: TestContext) {
  const home = scratch(t);
  const device = await startDevice(t, { name: 'DEV-1' });
  writeEnvironmentDevices(home, [{ name: 'dev-1', port: device.port }]);
  const story = await interactiveSession(
    t,
    [
      step('c1', 'terminal_connect', { profile: 'dev-1' }),
      step('r1', 'terminal_send', {
        session: 't1',
        text: 'show running-config',
        enter: true,
      }),
      step('x1', 'terminal_send', {
        session: 't1',
        text: WIPE_OLD_CONFIG,
        enter: true,
      }),
      step('x2', 'terminal_send', {
        session: 't1',
        text: WIPE_OLD_CONFIG,
        enter: true,
      }),
      answer('done'),
    ],
    { home },
  );
  /** What the device had received when a card about the clearing line came up. */
  const receivedAtCard: string[][] = [];
  const aboutClearing = (card: CardSeen): boolean =>
    card.text.includes(WIPE_OLD_CONFIG);
  const first = personAnswers();
  const { seen } = await submit(story, 'clear the old configuration', {
    answer: (card) => {
      if (!aboutClearing(card)) return first(card);
      receivedAtCard.push([...device.input]);
      return receivedAtCard.length === 1 ? 'escape' : 'enter';
    },
  });
  return {
    story,
    device,
    receivedAtCard,
    clearingCards: seen.filter(aboutClearing),
  };
}
