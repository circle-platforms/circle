import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HUB_SERVER, hubEntry } from '../src/hub_connection.js';
import type { McpStatus } from '../src/mcp_loader.js';
import { saveSettings } from '../src/settings.js';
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
async function circleWithBrowser(t: TestContext) {
  const shim = shimBrowser(t, { follow: false });
  const home = scratch(t);
  const story = await storySession(t, [], {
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
