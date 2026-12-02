import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HUB_SERVER, hubEntry } from '../src/hub_connection.js';
import type { McpStatus } from '../src/mcp_loader.js';
import { saveSettings } from '../src/settings.js';
import { isSignInRow } from '../src/tui/sign_in_notice.js';
import { scratch, until } from './helpers.js';
import { shimBrowser } from './story/support/browser-shim.js';
import { fakeHub } from './story/support/fake-hub.js';
import {
  screenText,
  storySession,
  submit,
  typing,
  withHubExtension,
  type Story,
} from './story/support/session.js';

type TestContext = Parameters<typeof scratch>[0];

// Circle opens a sign-in page with the system's opener, which a test can stand in for only where it is a program found on
// PATH (`open`, `xdg-open`, as the story support does): on Windows it is rundll32, so these tests would open a real browser
const windows = {
  skip:
    process.platform === 'win32' &&
    "the system's opener of a sign-in page on Windows is not one a test can stand in for",
};

/** A person with Circle open and the Hub extension on, and a browser that signs in only when the test says so. */
async function circleWithBrowser(
  t: TestContext,
  replies: Parameters<typeof storySession>[1] = [],
) {
  const shim = shimBrowser(t, { follow: false });
  const home = scratch(t);
  const story = await storySession(t, replies, {
    home,
    settings: withHubExtension(home),
    integrations: true,
  });
  return { shim, story };
}

/** The lines of the conversation that say a sign-in is done, and those that say it failed. */
const signedInLines = (story: Story): string[] =>
  story.app.state.notices.filter((line) => /^● MCP .+ signed in/.test(line));
const refusedLines = (story: Story): string[] =>
  story.app.state.notices.filter((line) =>
    /^✖ MCP .+ sign-in failed/.test(line),
  );
const hubTools = (story: Story): number =>
  story.runtime.mcp.status.find((row) => row.name === HUB_SERVER)?.tools
    .length ?? -1;

test(
  "Circle says in the conversation when the sign-in on the Hub's page is done, and how many tools the Hub offers",
  windows,
  async (t) => {
    const hub = await fakeHub(t);
    const { shim, story } = await circleWithBrowser(t);
    await submit(story, `/hub ${hub.address}`);
    // The Hub is saved and waits for the person on its page: its row says so, under the command as it was typed, and
    // nothing is said yet of a sign-in being done
    assert.deepEqual(story.app.state.notices.slice(-2), [
      `› /hub ${hub.address}`,
      "◌ MCP Hub · waiting for sign-in in the browser\n/mcp shows the page's address if no browser opened",
    ]);
    assert.match(
      story.screen(),
      /● MCP Hub · waiting for sign-in in the browser/,
    );
    assert.equal(story.runtime.mcp.isConnected(HUB_SERVER), false);
    assert.deepEqual(signedInLines(story), []);
    await until(() => shim.opened.length > 0, {
      timeout: 15_000,
      label: "the Hub's sign-in page to be opened",
    });
    // The person signs in on the page, and the browser comes back to Circle
    await shim.complete();
    await until(() => signedInLines(story).length > 0, {
      timeout: 15_000,
      label: () =>
        `the sign-in to be said to be done: ${screenText(story.app)}`,
    });
    assert.equal(hubTools(story), 2);
    assert.deepEqual(signedInLines(story), ['● MCP Hub signed in · 2 tools']);
    // It is a line of the conversation, which the screen shows, in the place of the row that waited
    assert.deepEqual(story.app.state.notices.slice(-2), [
      `› /hub ${hub.address}`,
      '● MCP Hub signed in · 2 tools',
    ]);
    assert.match(story.screen(), /● MCP Hub signed in · 2 tools/);
    assert.doesNotMatch(story.screen(), /waiting for sign-in/);
    // Said once: connecting the Hub again with the sign-in it has is not a sign-in
    await submit(story, '/mcp reconnect Hub');
    assert.deepEqual(signedInLines(story), ['● MCP Hub signed in · 2 tools']);
  },
);

test(
  "Circle says so too when the sign-in began with a user name and a password and ended on the Hub's page, where the initial password is changed",
  windows,
  async (t) => {
    const hub = await fakeHub(t);
    hub.addAccount('synthetic-member', 'synthetic-initial-password', {
      mustChangePassword: true,
    });
    const { shim, story } = await circleWithBrowser(t);
    await submit(story, `/hub login ${hub.address}`, {
      answer: typing({
        username: 'synthetic-member',
        passwords: ['synthetic-initial-password'],
      }),
    });
    await until(() => shim.opened.length > 0, {
      timeout: 15_000,
      label: "the Hub's page, to change the password, to be opened",
    });
    assert.deepEqual(signedInLines(story), []);
    // The person changes the password there, and the page goes back to Circle
    hub.changePassword('synthetic-member', 'synthetic-changed-password');
    await shim.complete();
    await until(() => signedInLines(story).length > 0, {
      timeout: 15_000,
      label: () =>
        `the sign-in to be said to be done: ${screenText(story.app)}`,
    });
    assert.deepEqual(signedInLines(story), ['● MCP Hub signed in · 2 tools']);
  },
);

test(
  'Circle says in the conversation, as a failure, when the Hub refused the sign-in on its page',
  windows,
  async (t) => {
    const hub = await fakeHub(t);
    const { shim, story } = await circleWithBrowser(t);
    await submit(story, `/hub ${hub.address}`);
    await until(() => shim.opened.length > 0, {
      timeout: 15_000,
      label: "the Hub's sign-in page to be opened",
    });
    // The person is turned away: the Hub sends the browser back to Circle with an error, and no code
    const page = new URL(shim.opened[0]!);
    const back = new URL(page.searchParams.get('redirect_uri')!);
    back.searchParams.set('state', page.searchParams.get('state')!);
    back.searchParams.set('error', 'access_denied');
    await fetch(back);
    await until(() => refusedLines(story).length > 0, {
      timeout: 15_000,
      label: () => `the refusal to be said: ${screenText(story.app)}`,
    });
    assert.deepEqual(refusedLines(story), [
      '✖ MCP Hub · sign-in failed: the server refused the sign-in (access_denied) · /mcp reconnect Hub tries again',
    ]);
    // The failure took the place of the row that waited
    assert.doesNotMatch(screenText(story.app), /waiting for sign-in/);
    assert.equal(story.runtime.mcp.isConnected(HUB_SERVER), false);
    assert.deepEqual(signedInLines(story), []);
  },
);

test('a sign-in with a user name and a password, which waits for no page, says its one line under the command and no more', async (t) => {
  const hub = await fakeHub(t);
  hub.addAccount('synthetic-member', 'synthetic-password');
  const { shim, story } = await circleWithBrowser(t);
  const before = story.app.state.notices.length;
  await submit(story, `/hub login ${hub.address}`, {
    answer: typing({
      username: 'synthetic-member',
      passwords: ['synthetic-password'],
    }),
  });
  assert.deepEqual(story.app.state.notices.slice(before), [
    `› /hub login ${hub.address}`,
    `Hub connected: ${hub.mcpUrl} · 2 tools.`,
  ]);
  // Connecting it again is no sign-in either
  await submit(story, '/mcp reconnect Hub');
  assert.deepEqual(signedInLines(story), []);
  assert.deepEqual(shim.opened, [], 'no page was opened');
});

test(
  'a sign-in that Circle opens by itself when it starts is said to be done as well',
  windows,
  async (t) => {
    const hub = await fakeHub(t);
    const shim = shimBrowser(t, { follow: false });
    const home = scratch(t);
    // The Hub was connected before, and its sign-in has ended: Circle asks for a new one as it starts
    const settings = withHubExtension(home);
    settings.mcpServers = { [HUB_SERVER]: hubEntry(hub.mcpUrl) };
    saveSettings(settings, home);
    const story = await storySession(t, [], {
      home,
      settings,
      integrations: true,
    });
    await until(() => shim.opened.length > 0, {
      timeout: 15_000,
      label: "the Hub's sign-in page to be opened as Circle starts",
    });
    // No command was typed: the row that waits says why a page opened
    assert.deepEqual(story.app.state.notices, [
      "◌ MCP Hub · waiting for sign-in in the browser\n/mcp shows the page's address if no browser opened",
    ]);
    assert.deepEqual(signedInLines(story), []);
    await shim.complete();
    await until(() => signedInLines(story).length > 0, {
      timeout: 15_000,
      label: () =>
        `the sign-in to be said to be done: ${screenText(story.app)}`,
    });
    assert.deepEqual(signedInLines(story), ['● MCP Hub signed in · 2 tools']);
  },
);

test('the row of a sign-in is replaced where it stands, and a server that takes that sign-in is said to have connected under it', async (t) => {
  const story = await storySession(t, [], { integrations: false });
  const ui = story.app as any;
  /** The conversation's lines once the servers stand as `status` says. */
  const lines = (status: McpStatus[]): string[] => {
    (story.runtime.mcp as { status: McpStatus[] }).status = status;
    ui.noticeSignIns(ui.view);
    assert.equal(
      story.app.state.noticeAnchors!.length,
      story.app.state.notices.length,
    );
    return story.app.state.notices;
  };
  const hub: McpStatus = {
    name: 'Hub',
    connection: 'https://hub.example/mcp',
    tools: [],
    error: '',
  };
  const waits: McpStatus = {
    ...hub,
    error: 'waiting for sign-in in the browser',
    authorize: 'https://hub.example/authorize',
  };
  const beds: McpStatus = {
    name: 'Hub-beds',
    connection: 'https://hub.example/components/beds/mcp',
    tools: [],
    error: 'needs the sign-in of Hub',
    signInOf: 'Hub',
    title: 'Test environments',
  };
  const waiting =
    "◌ MCP Hub · waiting for sign-in in the browser\n/mcp shows the page's address if no browser opened";
  assert.deepEqual(lines([waits, beds]), [waiting]);
  // The conversation goes on while the person is on the page
  ui.notice('Read-only off');
  const signedIn = { ...hub, tools: ['mcp__Hub__a', 'mcp__Hub__b'] };
  assert.deepEqual(lines([signedIn, beds]), [
    '● MCP Hub signed in · 2 tools',
    'Read-only off',
  ]);
  assert.deepEqual(
    lines([signedIn, { ...beds, error: '', tools: ['mcp__Hub-beds__c'] }]),
    [
      '● MCP Hub signed in · 2 tools',
      '● MCP Hub · Test environments connected · 1 tool',
      'Read-only off',
    ],
  );
  // On the screen the two are one block, and /mcp names the server with its title
  assert.match(
    story.screen(),
    / ● MCP Hub signed in · 2 tools *\n ● MCP Hub · Test environments connected · 1 tool *\n *\n {3}Read-only off/,
  );
  assert.match(
    story.runtime.mcp.describe(),
    /· Hub-beds · Test environments {2}/,
  );
  // A sign-in that is asked for again and whose server is then taken out leaves no row behind
  assert.equal(lines([waits]).at(-1), waiting);
  assert.deepEqual(lines([]), [
    '● MCP Hub signed in · 2 tools',
    '● MCP Hub · Test environments connected · 1 tool',
    'Read-only off',
  ]);
});

/** A session whose servers stand as the test says, and the conversation's lines once they do. */
async function withServers(
  t: TestContext,
  replies: Parameters<typeof storySession>[1] = [],
) {
  const story = await storySession(t, replies, { integrations: false });
  const ui = story.app as any;
  const stand = (status: McpStatus[]): void => {
    (story.runtime.mcp as { status: McpStatus[] }).status = status;
  };
  const lines = (status: McpStatus[]): string[] => {
    stand(status);
    ui.noticeSignIns(ui.view);
    assert.equal(
      story.app.state.noticeAnchors!.length,
      story.app.state.notices.length,
    );
    return story.app.state.notices;
  };
  return { story, ui, stand, lines };
}
const HUB: McpStatus = {
  name: 'Hub',
  connection: 'https://hub.example/mcp',
  tools: [],
  error: '',
};
const HUB_WAITS: McpStatus = {
  ...HUB,
  error: 'waiting for sign-in in the browser',
  authorize: 'https://hub.example/authorize',
};
const HUB_SIGNED_IN: McpStatus = {
  ...HUB,
  tools: ['mcp__Hub__a', 'mcp__Hub__b'],
};
const BEDS: McpStatus = {
  name: 'Hub-beds',
  connection: 'https://hub.example/components/beds/mcp',
  tools: [],
  error: 'needs the sign-in of Hub',
  signInOf: 'Hub',
  title: 'Test environments',
};
const BEDS_CONNECTED: McpStatus = {
  ...BEDS,
  error: '',
  tools: ['mcp__Hub-beds__c'],
};
const WAITING_ROW =
  "◌ MCP Hub · waiting for sign-in in the browser\n/mcp shows the page's address if no browser opened";
const reply = (content: string) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
});

test('the row of a sign-in by code reads the code once the server has it, and its end takes the place of the row as it reads then', async (t) => {
  const { lines } = await withServers(t);
  assert.deepEqual(lines([HUB_WAITS]), [WAITING_ROW]);
  // The page is named first and the code to type on it a moment later
  assert.deepEqual(
    lines([
      {
        ...HUB_WAITS,
        error: 'enter the code BCDF-GHJK on the sign-in page',
        code: 'BCDF-GHJK',
      },
    ]),
    [
      "◌ MCP Hub · enter the code BCDF-GHJK on the sign-in page\n/mcp shows the page's address if no browser opened",
    ],
  );
  assert.deepEqual(lines([HUB_SIGNED_IN]), ['● MCP Hub signed in · 2 tools']);
});

test('when the conversation has gone on, how a sign-in ended is said after its newest message and the row that waited is taken away', async (t) => {
  for (const failed of [false, true]) {
    const { story, lines } = await withServers(t, [reply('an answer')]);
    assert.deepEqual(lines([HUB_WAITS]), [WAITING_ROW]);
    assert.deepEqual(story.app.state.noticeAnchors, ['']);
    await submit(story, 'a question');
    const newest = story.runtime.harness.messages.at(-1)!.id;
    const ended = failed
      ? '✖ MCP Hub · sign-in failed: the sign-in was cancelled · /mcp reconnect Hub tries again'
      : '● MCP Hub signed in · 2 tools';
    const said = lines([
      failed
        ? { ...HUB, error: 'sign-in failed: the sign-in was cancelled' }
        : HUB_SIGNED_IN,
    ]);
    assert.equal(said.filter(isSignInRow).length, 0);
    assert.equal(said.at(-1), ended);
    assert.equal(said.filter((line) => line === ended).length, 1);
    // Where the person reads now, not where the wait began
    assert.equal(story.app.state.noticeAnchors!.at(-1), newest);
    assert.match(story.screen(), /an answer[\s\S]*MCP Hub/);
  }
});

test(
  'a sign-in that ends after the conversation has gone on is said there with the command that began it, which leaves nothing where it stood',
  windows,
  async (t) => {
    const hub = await fakeHub(t);
    const { shim, story } = await circleWithBrowser(t, [reply('an answer')]);
    await submit(story, `/hub ${hub.address}`);
    assert.deepEqual(story.app.state.notices.slice(-2), [
      `› /hub ${hub.address}`,
      WAITING_ROW,
    ]);
    await until(() => shim.opened.length > 0, {
      timeout: 15_000,
      label: "the Hub's sign-in page to be opened",
    });
    // The person asks something before going to the page
    await submit(story, 'a question');
    const newest = story.runtime.harness.messages.at(-1)!.id;
    await shim.complete();
    await until(() => signedInLines(story).length > 0, {
      timeout: 15_000,
      label: () =>
        `the sign-in to be said to be done: ${screenText(story.app)}`,
    });
    const notices = story.app.state.notices;
    assert.deepEqual(notices.slice(-2), [
      `› /hub ${hub.address}`,
      '● MCP Hub signed in · 2 tools',
    ]);
    assert.deepEqual(story.app.state.noticeAnchors!.slice(-2), [
      newest,
      newest,
    ]);
    assert.equal(
      notices.filter((line) => line === `› /hub ${hub.address}`).length,
      1,
    );
    assert.equal(notices.filter(isSignInRow).length, 0);
  },
);

test('servers that stand connected at one change of status are said in order, the one whose sign-in it was first, whichever is listed first', async (t) => {
  const { ui, lines } = await withServers(t);
  assert.deepEqual(lines([BEDS, HUB_WAITS]), [WAITING_ROW]);
  ui.notice('Read-only off');
  assert.deepEqual(lines([BEDS_CONNECTED, HUB_SIGNED_IN]), [
    '● MCP Hub signed in · 2 tools',
    '● MCP Hub · Test environments connected · 1 tool',
    'Read-only off',
  ]);
});

test('a command that loads the servers again leaves the row of a server that then waits, under its own line', async (t) => {
  for (const [typed, left] of [
    ['/mcp reload', 'MCP reloaded · 0 tools'],
    ['/extensions reload', undefined],
    ['/reload', undefined],
  ] as const) {
    const { story, stand } = await withServers(t);
    // Loading reports no change of the servers' status
    story.runtime.reloadIntegrations = async () => stand([HUB_WAITS]);
    await submit(story, typed);
    const notices = story.app.state.notices;
    assert.equal(notices[0], `› ${typed}`);
    if (left) assert.equal(notices[1], left);
    assert.equal(notices.at(-1), WAITING_ROW, typed);
    assert.equal(notices.filter(isSignInRow).length, 1);
  }
});

test('a screen brought back by /undo has the row of a server that still waits once, and none of one that waits no more', async (t) => {
  for (const still of [true, false]) {
    const { story, stand, lines } = await withServers(t, [reply('an answer')]);
    assert.deepEqual(lines([HUB_WAITS]), [WAITING_ROW]);
    await submit(story, 'a question');
    if (!still)
      assert.equal(
        lines([HUB_SIGNED_IN]).at(-1),
        '● MCP Hub signed in · 2 tools',
      );
    else stand([HUB_WAITS]);
    await submit(story, '/undo');
    assert.equal(
      story.runtime.harness.messages.length > 0 &&
        story.app.state.messages.length === 0,
      true,
      'the screen before the turn',
    );
    assert.deepEqual(
      story.app.state.notices.filter(isSignInRow),
      still ? [WAITING_ROW] : [],
    );
  }
});

test(
  'a new session has the command above its line, and under it the row of a server that waits there too',
  windows,
  async (t) => {
    const hub = await fakeHub(t);
    const shim = shimBrowser(t, { follow: false });
    const home = scratch(t);
    // The Hub's sign-in has ended: every session that connects it waits for a new one
    const settings = withHubExtension(home);
    settings.mcpServers = { [HUB_SERVER]: hubEntry(hub.mcpUrl) };
    saveSettings(settings, home);
    const story = await storySession(t, [reply('an answer')], {
      home,
      settings,
      integrations: true,
    });
    await until(() => shim.opened.length > 0, {
      timeout: 15_000,
      label: "the Hub's sign-in page to be opened as Circle starts",
    });
    assert.deepEqual(story.app.state.notices, [WAITING_ROW]);
    // A session with something in it, so that /new opens another
    await submit(story, 'a question');
    await submit(story, '/new');
    await until(() => story.app.state.notices.some(isSignInRow), {
      timeout: 15_000,
      label: () => `the new session's row: ${screenText(story.app)}`,
    });
    const notices = story.app.state.notices;
    assert.equal(notices[0], '› /new');
    assert.match(notices[1]!, /^New session /);
    assert.deepEqual(notices.slice(2), [WAITING_ROW]);
    assert.equal(story.app.state.noticeAnchors!.length, notices.length);
  },
);

test('a server that takes a sign-in and connects after the conversation has gone on is said after its newest message', async (t) => {
  const { story, lines } = await withServers(t, [reply('an answer')]);
  assert.deepEqual(lines([HUB_WAITS, BEDS]), [WAITING_ROW]);
  assert.deepEqual(lines([HUB_SIGNED_IN, BEDS]), [
    '● MCP Hub signed in · 2 tools',
  ]);
  await submit(story, 'a question');
  const newest = story.runtime.harness.messages.at(-1)!.id;
  assert.deepEqual(lines([HUB_SIGNED_IN, BEDS_CONNECTED]), [
    '● MCP Hub signed in · 2 tools',
    '● MCP Hub · Test environments connected · 1 tool',
  ]);
  assert.deepEqual(story.app.state.noticeAnchors, ['', newest]);
});

test('a screen brought back by /undo that had no row gets the row of a server that waits now, under what /undo itself left', async (t) => {
  const { story, lines } = await withServers(t, [reply('an answer')]);
  // The screen before the turn has no row: the server began to wait after it
  await submit(story, 'a question');
  assert.deepEqual(lines([HUB_WAITS]), [WAITING_ROW]);
  await submit(story, '/undo');
  assert.deepEqual(story.app.state.notices, [
    '› /undo',
    'Undid the last turn',
    WAITING_ROW,
  ]);
});

/** The conversation's notices as a test lays them out, each with the message it stands after. */
function layOut(
  story: Awaited<ReturnType<typeof withServers>>['story'],
  notices: [text: string, after: string][],
  waiting: Record<string, string>,
): void {
  const ui = story.app as any;
  story.app.state.notices = notices.map(([text]) => text);
  story.app.state.noticeAnchors = notices.map(([, after]) => after);
  ui.view.signInRows = new Map(Object.entries(waiting));
  ui.view.signInWaiting = new Set(Object.keys(waiting));
}
const placed = (story: Awaited<ReturnType<typeof withServers>>['story']) =>
  story.app.state.notices.map((text, index) => [
    text,
    story.app.state.noticeAnchors![index],
  ]);

test('the command above a row goes with it only when the row was all it left there', async (t) => {
  const done = '● MCP Hub signed in · 2 tools';
  // Something else of the command follows the row: the command stays above it
  {
    const { story, lines } = await withServers(t, [reply('an answer')]);
    layOut(
      story,
      [
        ['› /hub 192.0.2.10', ''],
        [WAITING_ROW, ''],
        ['Hub components left out: one', ''],
      ],
      { Hub: WAITING_ROW },
    );
    await submit(story, 'a question');
    const newest = story.runtime.harness.messages.at(-1)!.id;
    lines([HUB_SIGNED_IN]);
    assert.deepEqual(placed(story), [
      ['› /hub 192.0.2.10', ''],
      ['Hub components left out: one', ''],
      [done, newest],
    ]);
  }
  // The line above stands after another message: it is not the row's command
  {
    const { story, lines } = await withServers(t, [reply('an answer')]);
    await submit(story, 'a question');
    const [asked, answered] = story.runtime.harness.messages
      .filter((message) => !message.internal)
      .map((message) => message.id);
    layOut(
      story,
      [
        ['› /plan on', ''],
        [WAITING_ROW, asked!],
      ],
      { Hub: WAITING_ROW },
    );
    lines([HUB_SIGNED_IN]);
    assert.deepEqual(placed(story), [
      ['› /plan on', ''],
      [done, answered],
    ]);
  }
});

test('a row that waits no more and a second row for the same wait are taken away, and no row that still waits goes with them', async (t) => {
  const row = (name: string) =>
    `◌ MCP ${name} · waiting for sign-in in the browser\n/mcp shows the page's address if no browser opened`;
  const waits = (name: string): McpStatus => ({ ...HUB_WAITS, name });
  // As /undo brings back a screen: Alpha's wait is over, Beta still waits, and its row stands after a later message
  {
    const { story, lines } = await withServers(t);
    layOut(
      story,
      [
        ['› /hub 192.0.2.10', ''],
        [row('Alpha'), ''],
        [row('Beta'), 'a-later-message'],
      ],
      { Beta: row('Beta') },
    );
    lines([{ ...HUB_SIGNED_IN, name: 'Alpha' }, waits('Beta')]);
    assert.deepEqual(placed(story), [[row('Beta'), 'a-later-message']]);
  }
  // Two rows for one wait: the later one is the row
  {
    const { story, lines } = await withServers(t);
    layOut(
      story,
      [
        [row('Alpha'), ''],
        ['Read-only off', ''],
        [row('Alpha'), ''],
      ],
      { Alpha: row('Alpha') },
    );
    assert.deepEqual(lines([waits('Alpha')]), ['Read-only off', row('Alpha')]);
  }
});

test('the row put back on a screen that lost it does not stand under the command of that moment', async (t) => {
  const { story, stand } = await withServers(t);
  await submit(story, '/plan on');
  const left = [...story.app.state.notices];
  assert.equal(left[0], '› /plan on');
  // The server waits and its row is known, and the screen has lost the row
  layOut(
    story,
    left.map((text) => [text, '']),
    { Hub: WAITING_ROW },
  );
  stand([HUB_WAITS]);
  // A command that leaves no line of its own
  await submit(story, '/plan on');
  assert.equal(story.app.state.flash, 'Read-only is already on');
  assert.deepEqual(story.app.state.notices, [...left, WAITING_ROW]);
});
