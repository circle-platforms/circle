// Step 07 of the owner's story: connecting a Hub from inside Circle.
//
// S07-1 / S07-3 signing in in Circle with a user name and a password (/hub login): a wrong one is said on the spot, an
//       initial password is changed on the Hub's page first, and no password is kept.
// S07-2 a wrong address, a Hub that is off, a network that does not reach it: /hub says so on the spot.
// S07-4 the skills and local tools a compile needs are installed when the Hub is connected, and replaced when the pack
//       is upgraded on the Hub.
// S07-5 a sign-in the Hub ended: Circle says to sign in again, and the conversation goes on after it, also when the
//       person signs in again in Circle.
// S07-6 two computers connect on their own; one signing out leaves the other signed in.
// S07-7 a Hub whose certificate is not trusted: Circle shows the certificate and asks once; a certificate that
//       changes is asked about again.
//
// Every address is on loopback; the Hub is a stand-in (support/fake-hub.ts). No page is opened in a real browser: the
// system's opener is replaced for the test (support/browser-shim.ts).
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { HUB_SERVER, hubEntry } from '../../src/hub_connection.js';
import {
  installPack,
  listInstalled,
  verifyInstalled,
} from '../../src/local_skills.js';
import { keptFor, revokeAuthorization } from '../../src/mcp_auth.js';
import { McpManager, SIGN_IN_WAITING } from '../../src/mcp_loader.js';
import { AgentRuntime } from '../../src/runtime.js';
import { defaultSettings, loadSettings } from '../../src/settings.js';
import { ScriptedModel } from '../../src/testing.js';
import {
  emptyUsage,
  type ModelRequest,
  type ModelResponse,
} from '../../src/types.js';
import { cleanup, cleanupServer, scratch, until } from '../helpers.js';
import { tlsCertificates } from '../tls-certificates.mjs';
import { shimBrowser } from './support/browser-shim.js';
import {
  browser,
  buildPack,
  fakeHub,
  seedSignIn,
  type FakeHub,
} from './support/fake-hub.js';
import {
  filesMentioning,
  screenText,
  storySession,
  submit,
  typing,
  withHubExtension,
  type CardAction,
  type CardSeen,
  type Prompt,
  type Story,
  type Submitted,
} from './support/session.js';

type TestContext = Parameters<typeof scratch>[0];

/** A port on loopback that nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// ---- S07-1 and S07-3: signing in in Circle with a user name and a password -------------------------------------------
// The person types /hub login and the Hub's address; Circle asks for the user name and for the password on masked
// cards, and the Hub signs them in. Circle keeps the token the Hub gives, never the password.

const USER = 'synthetic-member-a';
const RIGHT = 'synthetic-right-password-4Q';
const WRONG = 'synthetic-wrong-password-9K';
const INITIAL = 'synthetic-initial-password-1A';
const CHANGED = 'synthetic-changed-password-2B';

/** What tells a person that the user name or the password is wrong: in the Hub's words, or in Circle's. */
const WRONG_LOGIN =
  /用户名或密码|(?:invalid|incorrect|wrong|not correct)[^\n]*(?:user ?name|password|credential)|(?:user ?name|password|credential)[^\n]*(?:invalid|incorrect|wrong|not correct)/i;
/** What tells a person that the initial password has to be changed on the Hub's page. */
const CHANGE_PASSWORD =
  /(?:change|reset|update)[^\n]*password|password[^\n]*(?:change|reset|initial)|初始密码|修改密码|更改密码/i;

/**
 * Where these secrets are kept or shown: in a file of the folders Circle writes to, on the screen (also while they
 * were typed), in a card, or in what the model was sent. Nothing, when they are kept nowhere.
 */
function whereKept(
  story: Story,
  secrets: string[],
  sent: Submitted[] = [],
): string[] {
  const places = filesMentioning(
    [story.home, story.workspace, story.userHome],
    secrets,
  ).map((found) => `the file ${basename(found.path)}`);
  const shown = [
    screenText(story.app),
    story.screen(),
    ...sent.flatMap((one) => [...one.cards, ...one.frames]),
    JSON.stringify(story.model.requests),
  ].join('\n');
  if (secrets.some((secret) => shown.includes(secret)))
    places.push('the screen, a card or a model request');
  return places;
}

/** A person with Circle open, the Hub extension on, and a sign-in page that would wait for the person if one opened. */
async function circleToSignInFrom(t: TestContext, hub: FakeHub) {
  const shim = shimBrowser(t, { follow: false });
  const home = scratch(t);
  const story = await storySession(t, [], {
    home,
    settings: withHubExtension(home),
    integrations: true,
  });
  return { shim, story, url: new URL(hub.mcpUrl).href };
}

for (const [name, typed, secret] of [
  ['密码不对', { username: USER, passwords: [WRONG] }, WRONG],
  ['用户名不对', { username: 'synthetic-member-b', passwords: [RIGHT] }, RIGHT],
] as const)
  test(`S07-3 ${name}：当场说明用户名或密码不对，没有保存任何登录状态，密码不落盘`, async (t) => {
    const hub = await fakeHub(t);
    hub.addAccount(USER, RIGHT);
    const { shim, story, url } = await circleToSignInFrom(t, hub);
    const prompts: Prompt[] = [];
    const sent = await submit(story, `/hub login ${hub.address}`, {
      answer: typing(typed, prompts),
    });
    // The person is asked for the user name and the password, in Circle
    assert.deepEqual(
      prompts.map((prompt) => prompt.kind),
      ['username', 'password'],
    );
    // and is told on the spot that they are wrong
    assert.match(screenText(story.app), WRONG_LOGIN);
    assert.deepEqual(
      hub.logins.map((login) => login.status),
      [401],
      'the Hub was asked once and refused',
    );
    // No sign-in is kept: no token in mcp-auth.json, no Hub connected in the settings
    assert.equal(keptFor(story.home, url).tokens, undefined);
    assert.equal(loadSettings(story.home).mcpServers[HUB_SERVER], undefined);
    assert.equal(
      story.runtime.mcp.status.some((row) => row.name === HUB_SERVER),
      false,
    );
    assert.equal(hub.tokens.size, 0);
    assert.deepEqual(shim.opened, [], 'no page was opened');
    // The password is not on the screen, not in a card, not in a file
    assert.deepEqual(whereKept(story, [secret], [sent]), []);
  });

test('S07-3 填错以后可以重新填：填对就连上，不用打开浏览器，密码不落盘', async (t) => {
  const hub = await fakeHub(t);
  hub.addAccount(USER, RIGHT);
  const { shim, story, url } = await circleToSignInFrom(t, hub);
  const first = await submit(story, `/hub login ${hub.address}`, {
    answer: typing({ username: USER, passwords: [WRONG] }),
  });
  // The person types them again
  const prompts: Prompt[] = [];
  const second = await submit(story, `/hub login ${hub.address}`, {
    answer: typing({ username: USER, passwords: [RIGHT] }, prompts),
  });
  assert.ok(prompts.some((prompt) => prompt.kind === 'password'));
  await until(
    () =>
      story.runtime.mcp.isConnected(HUB_SERVER) &&
      story.runtime.mcp.tools.length > 0,
    {
      timeout: 15_000,
      label: 'the Hub to be connected after the right password',
    },
  );
  // The Hub gave a token and Circle keeps it; the person never saw a browser
  const token = keptFor(story.home, url).tokens?.access_token;
  assert.ok(token && hub.tokens.has(token), 'a token the Hub accepts is kept');
  assert.equal(
    loadSettings(story.home).mcpServers[HUB_SERVER]?.url,
    hub.mcpUrl,
  );
  assert.deepEqual(
    hub.logins.map((login) => login.status),
    [401, 200],
  );
  assert.deepEqual(shim.opened, [], 'no browser');
  assert.deepEqual(whereKept(story, [WRONG, RIGHT], [first, second]), []);
});

test('S07-1 还在用初始密码：不算登录成功，带他到 Hub 的网页改密码，改完回到 Circle 就连上了，密码不落盘', async (t) => {
  const hub = await fakeHub(t);
  hub.addAccount(USER, INITIAL, { mustChangePassword: true });
  const { shim, story, url } = await circleToSignInFrom(t, hub);
  const prompts: Prompt[] = [];
  const sent = await submit(story, `/hub login ${hub.address}`, {
    answer: typing({ username: USER, passwords: [INITIAL] }, prompts),
  });
  assert.deepEqual(
    prompts.map((prompt) => prompt.kind),
    ['username', 'password'],
  );
  // Not a sign-in: the Hub gave no token, Circle keeps none, nothing is connected
  assert.deepEqual(
    hub.logins.map((login) => login.status),
    [403],
  );
  assert.equal(hub.tokens.size, 0);
  assert.equal(keptFor(story.home, url).tokens, undefined);
  assert.equal(story.runtime.mcp.isConnected(HUB_SERVER), false);
  // Circle says that the password has to be changed, and takes the person to the Hub's own page for it
  assert.match(screenText(story.app), CHANGE_PASSWORD);
  await until(() => shim.opened.length > 0, {
    timeout: 15_000,
    label: "the Hub's page, to change the password, to be opened",
  });
  assert.equal(new URL(shim.opened[0]!).origin, hub.origin);
  // The person changes the password there, and the page goes back to Circle
  hub.changePassword(USER, CHANGED);
  await shim.complete();
  await until(() => story.runtime.mcp.isConnected(HUB_SERVER), {
    timeout: 15_000,
    label: 'the Hub to be connected once the password is changed',
  });
  const token = keptFor(story.home, url).tokens?.access_token;
  assert.ok(
    token && hub.tokens.has(token),
    'connected with a token the Hub gave',
  );
  // Neither password was kept or shown
  assert.deepEqual(whereKept(story, [INITIAL, CHANGED], [sent]), []);
});

// ---- S07-2: no Hub at the address ---------------------------------------------------------------------------------

/** What Circle says that tells a person there is no Hub at the address that was typed. */
const NO_HUB =
  /\bno\b[^\n]*\bhub\b|\bhub\b[^\n]*\b(?:not found|not reachable|unreachable|did not answer|no answer)\b|\b(?:cannot|can't|could not|couldn't|unable to)\b[^\n]*\bhub\b/i;

/** A person types /hub and an address; what Circle said, and what it kept. */
async function typeHubAddress(t: TestContext, typed: string) {
  const shim = shimBrowser(t, { follow: false });
  const home = scratch(t);
  const settings = withHubExtension(home);
  const story = await storySession(t, [], {
    home,
    settings,
    integrations: true,
  });
  const before = story.app.state.notices.length;
  await submit(story, `/hub ${typed}`);
  return {
    story,
    home,
    shim,
    said: story.app.state.notices.slice(before).join('\n'),
  };
}
function assertNoHubThere(
  seen: Awaited<ReturnType<typeof typeHubAddress>>,
  typed: string,
): void {
  assert.ok(seen.said.includes(typed), `it names the address: ${seen.said}`);
  assert.match(seen.said, NO_HUB, seen.said);
  assert.doesNotMatch(seen.said, /Hub (?:saved|connected)/i, seen.said);
  // Nothing was saved, nothing is connected, no page was opened
  assert.equal(loadSettings(seen.home).mcpServers[HUB_SERVER], undefined);
  assert.equal(
    seen.story.runtime.mcp.status.some((row) => row.name === HUB_SERVER),
    false,
  );
  assert.deepEqual(seen.shim.opened, []);
}

test('S07-2 Hub 没开（那个地址上没有程序在听）：当场说明在这个地址找不到 Hub，没有保存任何 MCP 条目', async (t) => {
  const typed = `127.0.0.1:${await closedPort()}`;
  assertNoHubThere(await typeHubAddress(t, typed), typed);
});

test('S07-2 地址填错（那个地址上是别的网站）：当场说明在这个地址找不到 Hub，没有保存任何 MCP 条目', async (t) => {
  const web = createServer((_request, response) => {
    response
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<html><title>a page that is not a Hub</title></html>');
  });
  cleanupServer(t, web);
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  const typed = `127.0.0.1:${(web.address() as AddressInfo).port}`;
  assertNoHubThere(await typeHubAddress(t, typed), typed);
});

test('S07-2 网络不通（地址在网络里到不了）：当场说明在这个地址找不到 Hub，没有保存任何 MCP 条目', async (t) => {
  // Nothing leaves this machine: fetch is replaced for addresses of the documentation range, and fails as it does
  // when the network does not reach them.
  const tried: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (!/^https?:\/\/192\.0\.2\./.test(url)) return real(input, init);
    tried.push(url);
    throw new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ENETUNREACH 192.0.2.10:443'), {
        code: 'ENETUNREACH',
      }),
    });
  }) as typeof fetch;
  cleanup(t, () => {
    globalThis.fetch = real;
  });
  const typed = '192.0.2.10';
  assertNoHubThere(await typeHubAddress(t, typed), typed);
  assert.ok(tried.length > 0, 'the address was tried');
});

test('S07-2 地址写得不对（带了路径）：当场说明在这个地址找不到 Hub，没有保存任何 MCP 条目', async (t) => {
  const typed = `http://127.0.0.1:${await closedPort()}/console`;
  assertNoHubThere(await typeHubAddress(t, typed), typed);
});

// ---- S07-4: the compile's skills and tools are installed by connecting ----------------------------------------------

/** The sign-in a person made earlier on this computer: the token the Hub accepts, kept in the Circle home. */
const signedIn = seedSignIn;

/** Where a person's skills live, and where a pack's skill and local tools are installed. */
const skillsFolder = (userHome: string): string =>
  join(userHome, '.agents', 'skills');

/**
 * Circle starts with the Hub among its MCP servers, as /hub left it, and does what it does to connect them. Nothing is
 * typed: no message goes to the model, and anything that would ask the person is counted.
 */
async function startCircle(
  t: TestContext,
  hub: FakeHub,
  {
    home,
    userHome,
    openUrl,
  }: {
    home: string;
    userHome: string;
    /** Opens a sign-in page; by default none is expected, and one that opens is counted. */
    openUrl?: (url: string) => Promise<void>;
  },
) {
  const settings = defaultSettings();
  settings.mcpServers = { [HUB_SERVER]: hubEntry(hub.mcpUrl) };
  const asked: string[] = [];
  const runtime = new AgentRuntime({
    workspace: scratch(t),
    home,
    userHome,
    localSkillsRoot: skillsFolder(userHome),
    settings,
    model: new ScriptedModel(),
    headless: true,
    integrations: true,
    bundledExtensions: false,
    openUrl:
      openUrl ??
      (async (url) => {
        asked.push(`a page was opened: ${url}`);
      }),
    approve: async (call) => {
      asked.push(`approval: ${call.name}`);
      return 'reject';
    },
    question: async () => {
      asked.push('a question');
      return '';
    },
  });
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  return { runtime, asked };
}

test('S07-4 连上 Hub 以后，编译要用的技能和工具自动装到 Circle，使用者不用手动装', async (t) => {
  const pack = buildPack('demo-tools', '1.0.0');
  const hub = await fakeHub(t, { packs: [pack] });
  const home = scratch(t);
  const userHome = scratch(t);
  const root = skillsFolder(userHome);
  signedIn(hub, home, 'synthetic-token-1');
  const { asked } = await startCircle(t, hub, { home, userHome });
  await until(async () => (await listInstalled(root)).length > 0, {
    timeout: 15_000,
    label: `${pack.ref} to be installed under the skills folder by connecting the Hub alone`,
  });
  const [installed] = await listInstalled(root);
  assert.deepEqual(
    {
      pack: installed!.pack,
      version: installed!.version,
      digest: installed!.digest,
    },
    { pack: 'demo-tools', version: '1.0.0', digest: pack.digest },
  );
  // Every file is there, as the Hub published it, and the pack checks out against its digest
  assert.equal(
    (await verifyInstalled(installed!.directory, pack.digest)).files,
    Object.keys(pack.files).length,
  );
  assert.equal(
    readFileSync(join(installed!.directory, 'tools', 'run.ts'), 'utf8'),
    pack.files['tools/run.ts'],
  );
  // And the person was never asked, and typed nothing
  assert.deepEqual(asked, []);
});

test('S07-4 Hub 上的编译包升级以后，下次连上自动换成新版本，不再问要不要换', async (t) => {
  const first = buildPack('demo-tools', '1.0.0');
  const second = buildPack('demo-tools', '1.1.0');
  const hub = await fakeHub(t, { packs: [first] });
  const home = scratch(t);
  const userHome = scratch(t);
  const root = skillsFolder(userHome);
  signedIn(hub, home, 'synthetic-token-1');
  // This computer has the first version, from when the person first connected
  await installPack({
    url: hub.mcpUrl,
    token: 'synthetic-token-1',
    ref: first.ref,
    digest: first.digest,
    root,
  });
  assert.equal((await listInstalled(root))[0]?.version, '1.0.0');
  // The compile pack is upgraded on the Hub; the person connects as usual
  hub.publish(second);
  const { asked } = await startCircle(t, hub, { home, userHome });
  await until(async () => (await listInstalled(root))[0]?.version === '1.1.0', {
    timeout: 15_000,
    label: `${second.ref} to replace ${first.ref} by connecting the Hub alone`,
  });
  const [installed] = await listInstalled(root);
  assert.equal(installed!.digest, second.digest);
  assert.equal(
    readFileSync(join(installed!.directory, 'tools', 'run.ts'), 'utf8'),
    second.files['tools/run.ts'],
  );
  assert.deepEqual(asked, [], 'the person was not asked whether to replace it');
});

test('S07-4 第一次连接（还没登录，在 Hub 的网页上登录）完成时，技能和工具就装好了', async (t) => {
  const pack = buildPack('demo-tools', '1.0.0');
  const hub = await fakeHub(t, { packs: [pack] });
  const opened: string[] = [];
  const userHome = scratch(t);
  const root = skillsFolder(userHome);
  // No sign-in kept yet: the Hub asks for one, the person signs in on its page, and the connection completes then
  await startCircle(t, hub, {
    home: scratch(t),
    userHome,
    openUrl: browser(opened),
  });
  await until(async () => (await listInstalled(root)).length > 0, {
    timeout: 15_000,
    label: `${pack.ref} to be installed once the sign-in on the Hub's page is done`,
  });
  assert.ok(opened.length >= 1, 'a sign-in page was opened and followed');
  const [installed] = await listInstalled(root);
  assert.equal(installed!.digest, pack.digest);
  assert.equal(
    (await verifyInstalled(installed!.directory, pack.digest)).files,
    Object.keys(pack.files).length,
  );
});

test('S07-4 装好的技能在这次的 Circle 里就能用：技能列表里有它，不用重启', async (t) => {
  const pack = buildPack('demo-tools', '1.0.0');
  const hub = await fakeHub(t, { packs: [pack] });
  const home = scratch(t);
  const userHome = scratch(t);
  signedIn(hub, home, 'synthetic-token-1');
  const { runtime } = await startCircle(t, hub, { home, userHome });
  await until(
    () => runtime.skills.some((skill) => skill.name === 'demo-tools'),
    {
      timeout: 15_000,
      label: () =>
        `the installed skill in the skill list; it lists: ${runtime.skills.map((skill) => skill.name).join(', ')}`,
    },
  );
});

// ---- S07-5: a sign-in the Hub ended -------------------------------------------------------------------------------

/** What a person who is told to sign in again reads: sign in, log in, the authorization itself named, or 登录. */
const SIGN_IN_AGAIN =
  /\b(?:sign|log)[ -]?in\b|re-?authori[sz]|重新登录|请登录/i;

/** A model that asks the Hub's tool whenever it is the person's turn, and says so once the tool answered. */
const hubModel = (): ConstructorParameters<typeof ScriptedModel>[0] =>
  Array.from(
    { length: 16 },
    (_, n) =>
      async (request: ModelRequest): Promise<ModelResponse> => ({
        message:
          request.messages.at(-1)?.role === 'tool'
            ? { id: `answer-${n}`, role: 'assistant', content: `answer ${n}` }
            : {
                id: `call-${n}`,
                role: 'assistant',
                content: '',
                tool_calls: [
                  { id: `tool-${n}`, name: 'mcp__Hub__get_nodes', args: {} },
                ],
              },
        usage: emptyUsage(),
      }),
  );
const lastToolMessage = (story: Story) =>
  story.runtime.harness.messages
    .filter((message) => message.role === 'tool')
    .at(-1);
const lastToolResult = (story: Story): string =>
  String(lastToolMessage(story)?.content ?? '');
/** The calls of the Hub tool the model uses that reached the Hub, each with the Authorization it carried. */
const nodeCalls = (hub: FakeHub) =>
  hub.calls.filter((call) => call.tool === 'get_nodes');

/**
 * A person connects the Hub with /hub, signs in (on its page, or with the user name and the password), and asks
 * something that uses it. Then the Hub ends the sign-in, as when a password is changed or the sign-in runs out, and the
 * person asks again.
 */
async function afterTheHubEndedTheSignIn(
  t: TestContext,
  via: 'browser' | 'password' = 'browser',
) {
  const hub = await fakeHub(t);
  hub.addAccount(USER, RIGHT);
  const shim = shimBrowser(t);
  const home = scratch(t);
  const settings = withHubExtension(home);
  const story = await storySession(t, hubModel(), {
    home,
    settings,
    integrations: true,
  });
  if (via === 'password') {
    const asked: Prompt[] = [];
    await submit(story, `/hub login ${hub.address}`, {
      answer: typing({ username: USER, passwords: [RIGHT] }, asked),
    });
    assert.deepEqual(
      asked.map((prompt) => prompt.kind),
      ['username', 'password'],
    );
  } else await submit(story, `/hub ${hub.address}`);
  await until(
    () =>
      story.runtime.mcp.isConnected(HUB_SERVER) &&
      story.runtime.harness.tools.some(
        (tool) => tool.name === 'mcp__Hub__get_nodes',
      ),
    {
      timeout: 15_000,
      label: 'the Hub to be connected after the sign-in, with its tools',
    },
  );
  await submit(story, 'first message to the hub');
  assert.equal(lastToolMessage(story)?.status, 'success');
  assert.equal(nodeCalls(hub).length, 1, 'the first message reached the Hub');
  const sessionId = story.runtime.session.id;
  // From here a sign-in page that opens waits for the person; the person signs in only when the test says so
  shim.follow = false;
  hub.revokeAll();
  const noticesBefore = story.app.state.notices.length;
  // A prompt for the password that comes up by itself is left unanswered here: this is about what the person is told
  await submit(story, 'second message to the hub', {
    settle: via === 'password' ? 1500 : 0,
  });
  return { hub, shim, story, sessionId, noticesBefore };
}

test('S07-5 Hub 作废了登录（改了密码或登录过期）：Circle 提示重新登录，而不是只留一条原始报错', async (t) => {
  const { story, noticesBefore } = await afterTheHubEndedTheSignIn(t);
  // What the person can read: the answer of the call that failed, what Circle said since, and the Hub's status in /mcp
  const seen = (): string =>
    [
      lastToolResult(story),
      story.app.state.notices.slice(noticesBefore).join('\n'),
      story.runtime.mcp.describe(),
    ].join('\n');
  await until(() => SIGN_IN_AGAIN.test(seen()), {
    timeout: 3000,
    label: () => `a prompt to sign in again; the person saw: ${seen()}`,
  });
});

test('S07-5 Hub 作废了登录以后，/mcp 里 Hub 的状态是请重新登录，不是一条原始报错', async (t) => {
  const { story } = await afterTheHubEndedTheSignIn(t);
  const status = (): string => story.runtime.mcp.describe();
  await until(() => SIGN_IN_AGAIN.test(status()), {
    timeout: 3000,
    label: () =>
      `the Hub's status to ask for a new sign-in; /mcp said: ${status()}`,
  });
});

test('S07-5 Hub 作废了用密码做的登录：Circle 提示重新登录，而不是只留一条原始报错', async (t) => {
  const { story, noticesBefore } = await afterTheHubEndedTheSignIn(
    t,
    'password',
  );
  const seen = (): string =>
    [
      lastToolResult(story),
      story.app.state.notices.slice(noticesBefore).join('\n'),
      story.runtime.mcp.describe(),
    ].join('\n');
  await until(() => SIGN_IN_AGAIN.test(seen()), {
    timeout: 3000,
    label: () => `a prompt to sign in again; the person saw: ${seen()}`,
  });
});

test('S07-5 Hub 作废了用密码做的登录以后，/mcp 里 Hub 的状态是请重新登录，不是一条原始报错', async (t) => {
  const { story } = await afterTheHubEndedTheSignIn(t, 'password');
  const status = (): string => story.runtime.mcp.describe();
  await until(() => SIGN_IN_AGAIN.test(status()), {
    timeout: 3000,
    label: () =>
      `the Hub's status to ask for a new sign-in; /mcp said: ${status()}`,
  });
});

test('S07-5 重新登录以后接着用：会话编号不变，以前的消息都在，Hub 的调用又能用了', async (t) => {
  const { hub, shim, story, sessionId } = await afterTheHubEndedTheSignIn(t);
  // The person signs in again: on the page Circle opened for it, or on the one /mcp reconnect opens
  shim.follow = true;
  await submit(story, `/mcp reconnect ${HUB_SERVER}`);
  await shim.complete();
  await until(
    () => {
      const row = story.runtime.mcp.status.find(
        (item) => item.name === HUB_SERVER,
      );
      return (
        hub.tokens.size >= 1 &&
        row !== undefined &&
        !row.authorize &&
        row.error === ''
      );
    },
    {
      timeout: 15_000,
      label: 'the Hub to be connected again after the second sign-in',
    },
  );
  assert.ok(
    shim.opened.length >= 2,
    'a second sign-in page was opened and followed',
  );
  await submit(story, 'third message to the hub');
  // The same conversation: its number, and everything said in it so far, in order
  assert.equal(story.runtime.session.id, sessionId);
  assert.deepEqual(
    story.runtime.store
      .messages(sessionId)
      .filter((message) => message.role === 'user' && !message.internal)
      .map((message) => message.content),
    [
      'first message to the hub',
      'second message to the hub',
      'third message to the hub',
    ],
  );
  // And the Hub answers again: the call went out with a token of the second sign-in
  assert.equal(lastToolMessage(story)?.status, 'success');
  const calls = nodeCalls(hub);
  assert.equal(
    calls.length,
    2,
    'the first and the third message reached the Hub; the second was refused',
  );
  const sent = /^Bearer (.+)$/.exec(calls.at(-1)?.authorization ?? '')?.[1];
  assert.ok(sent && hub.tokens.has(sent), 'with a token the Hub accepts now');
});

test('S07-5 令牌被 Hub 作废以后，在 Circle 里重新填密码登录就接着用：用户名已记着，mcp-auth.json 更新，Hub 重新连上，不用执行重新连接的命令，会话编号不变，以前的消息都在', async (t) => {
  const hub = await fakeHub(t);
  hub.addAccount(USER, RIGHT);
  const shim = shimBrowser(t, { follow: false });
  const home = scratch(t);
  const story = await storySession(t, hubModel(), {
    home,
    settings: withHubExtension(home),
    integrations: true,
  });
  const url = new URL(hub.mcpUrl).href;
  // The person signs in with the password and asks something that uses the Hub
  const asked: Prompt[] = [];
  const first = await submit(story, `/hub login ${hub.address}`, {
    answer: typing({ username: USER, passwords: [RIGHT] }, asked),
  });
  assert.deepEqual(
    asked.map((prompt) => prompt.kind),
    ['username', 'password'],
  );
  await until(
    () =>
      story.runtime.mcp.isConnected(HUB_SERVER) &&
      story.runtime.harness.tools.some(
        (tool) => tool.name === 'mcp__Hub__get_nodes',
      ),
    { timeout: 15_000, label: 'the Hub to be connected, with its tools' },
  );
  const allow = (card: CardSeen): CardAction => 'enter';
  await submit(story, 'first message to the hub', { answer: allow });
  assert.equal(lastToolMessage(story)?.status, 'success');
  const sessionId = story.runtime.session.id;
  const firstToken = keptFor(story.home, url).tokens?.access_token;
  assert.ok(firstToken && hub.tokens.has(firstToken));
  // The Hub ends the sign-in; the next message finds out. If Circle asks for the password then and there, the person
  // gives it (the answers are the ones of this sign-in, to every prompt)
  hub.revokeAll();
  const prompts: Prompt[] = [];
  const signIn = typing({ username: USER, passwords: [RIGHT] }, prompts);
  const during = await submit(story, 'second message to the hub', {
    answer: (card) => (card.stage === 'other' ? 'enter' : signIn(card)),
    settle: 1500,
  });
  // Circle tells the person to sign in again: in words, or by asking for the password
  const told = [
    screenText(story.app),
    lastToolResult(story),
    story.runtime.mcp.describe(),
  ].join('\n');
  assert.ok(
    prompts.length > 0 || SIGN_IN_AGAIN.test(told),
    `Circle asks the person to sign in again: ${told}`,
  );
  // Otherwise the person signs in again in Circle with the command that signed in the first time
  const again = prompts.some((prompt) => prompt.kind === 'password')
    ? during
    : await submit(story, `/hub login ${hub.address}`, { answer: signIn });
  // Only the password is asked for: the user name is remembered
  assert.deepEqual(
    prompts.map((prompt) => prompt.kind),
    ['password'],
  );
  // mcp-auth.json holds the new token, which the Hub accepts
  const token = keptFor(story.home, url).tokens?.access_token;
  assert.ok(token && token !== firstToken, 'a new token is kept');
  assert.ok(hub.tokens.has(token), 'the Hub accepts it');
  // The Hub is connected again, with no reconnect command typed and no page opened
  await until(
    () => {
      const row = story.runtime.mcp.status.find(
        (item) => item.name === HUB_SERVER,
      );
      return (
        story.runtime.mcp.isConnected(HUB_SERVER) &&
        row !== undefined &&
        !row.authorize &&
        row.error === ''
      );
    },
    {
      timeout: 15_000,
      label: 'the Hub to be connected again after the password',
    },
  );
  // The conversation goes on: its number, everything said in it, and a call that goes out with the new token
  await submit(story, 'third message to the hub', { answer: allow });
  assert.equal(story.runtime.session.id, sessionId);
  assert.deepEqual(
    story.runtime.store
      .messages(sessionId)
      .filter((message) => message.role === 'user' && !message.internal)
      .map((message) => message.content),
    [
      'first message to the hub',
      'second message to the hub',
      'third message to the hub',
    ],
  );
  assert.equal(lastToolMessage(story)?.status, 'success');
  assert.equal(nodeCalls(hub).at(-1)?.authorization, `Bearer ${token}`);
  assert.deepEqual(shim.opened, [], 'no browser');
  assert.deepEqual(whereKept(story, [RIGHT], [first, during, again]), []);
});

// ---- S07-6: two computers -----------------------------------------------------------------------------------------

const context = { sessionId: 'test', signal: new AbortController().signal };

/** The manager's next change (a server connected or failed after its sign-in). */
function changes(): { onChange: () => void; next: () => Promise<void> } {
  let waiting: (() => void) | undefined;
  return {
    onChange: () => waiting?.(),
    next: () => new Promise<void>((resolve) => (waiting = resolve)),
  };
}

/** One computer: its own Circle home, connecting the Hub as the entry /hub saves, signing in on the Hub's page. */
async function connectComputer(
  t: TestContext,
  hub: FakeHub,
  home: string,
  opened: string[],
): Promise<McpManager> {
  const change = changes();
  const manager = new McpManager(scratch(t), 5000, undefined, {
    home,
    openUrl: browser(opened),
    onChange: change.onChange,
  });
  cleanup(t, () => manager.close());
  const connected = change.next();
  await manager.load({ [HUB_SERVER]: hubEntry(hub.mcpUrl) });
  if (manager.status[0]!.error === SIGN_IN_WAITING) await connected;
  await until(
    () => manager.status[0]!.error === '' && manager.tools.length > 0,
    {
      timeout: 15_000,
      label: () => `the Hub to be connected: ${manager.describe()}`,
    },
  );
  return manager;
}
const askHub = (manager: McpManager): Promise<string> =>
  manager.tools
    .find((tool) => tool.name === 'mcp__Hub__get_nodes')!
    .run({}, context) as Promise<string>;

test('S07-6 两台电脑各自连接同一个 Hub：各有各的登录，Hub 看得到连着的每一台', async (t) => {
  const hub = await fakeHub(t);
  const opened: string[] = [];
  const homeA = scratch(t);
  const homeB = scratch(t);
  const a = await connectComputer(t, hub, homeA, opened);
  const b = await connectComputer(t, hub, homeB, opened);
  // Each computer signed in on its own page
  assert.equal(opened.length, 2);
  // Each keeps its own sign-in in its own home
  const url = new URL(hub.mcpUrl).href;
  const tokenA = keptFor(homeA, url).tokens?.access_token;
  const tokenB = keptFor(homeB, url).tokens?.access_token;
  assert.ok(tokenA && tokenB && tokenA !== tokenB, 'two different tokens');
  // Both work at the same time, each with its own token
  await askHub(a);
  await askHub(b);
  assert.deepEqual(
    nodeCalls(hub).map((call) => call.authorization),
    [`Bearer ${tokenA}`, `Bearer ${tokenB}`],
  );
  assert.notEqual(
    keptFor(homeA, url).client?.client_id,
    keptFor(homeB, url).client?.client_id,
  );
  // What the Hub's page lists as connected: a client for each computer, each with a token the Hub accepts
  assert.equal(hub.clients.length, 2);
  assert.equal(hub.connectedClients().length, 2);
});

test('S07-6 一台电脑退出登录，另一台不受影响', async (t) => {
  const hub = await fakeHub(t);
  const opened: string[] = [];
  const homeA = scratch(t);
  const homeB = scratch(t);
  await connectComputer(t, hub, homeA, opened);
  const b = await connectComputer(t, hub, homeB, opened);
  const url = new URL(hub.mcpUrl).href;
  const tokenB = keptFor(homeB, url).tokens?.access_token;
  // Computer A signs out: its token is revoked at the Hub and forgotten at home
  assert.equal(await revokeAuthorization(homeA, url), true);
  assert.deepEqual(keptFor(homeA, url), {});
  assert.equal(hub.revocations.length > 0, true, 'the Hub was told');
  assert.equal(hub.connectedClients().length, 1, 'the Hub lists B only');
  // Computer B goes on with its own token, and its next start needs no sign-in
  await askHub(b);
  assert.equal(nodeCalls(hub).at(-1)?.authorization, `Bearer ${tokenB}`);
  const pages = opened.length;
  const again = new McpManager(scratch(t), 5000, undefined, {
    home: homeB,
    openUrl: browser(opened),
  });
  cleanup(t, () => again.close());
  await again.load({ [HUB_SERVER]: hubEntry(hub.mcpUrl) });
  assert.equal(again.status[0]!.error, '', again.describe());
  assert.equal(opened.length, pages, 'no second sign-in on B');
  // Computer A is signed out for good: its next start asks for a sign-in
  const signedOut = new McpManager(scratch(t), 5000, undefined, {
    home: homeA,
    openUrl: async () => {},
  });
  cleanup(t, () => signedOut.close());
  await signedOut.load({ [HUB_SERVER]: hubEntry(hub.mcpUrl) });
  assert.equal(signedOut.status[0]!.error, SIGN_IN_WAITING);
});

// ---- S07-7: a certificate that is not trusted ---------------------------------------------------------------------

test('S07-7 加密连接的证书不受信任：Circle 给出这张证书的 SHA-256 指纹并请使用者确认，而不是只说找不到 Hub', async (t) => {
  // A certificate no one Circle trusts has signed: the Hub's own, as a Hub on an internal address often has
  const { cert, key } = tlsCertificates(scratch(t), 'hub.example.test');
  const hub = await fakeHub(t, { tls: { key, cert } });
  const shim = shimBrowser(t, { follow: false });
  const home = scratch(t);
  const settings = withHubExtension(home);
  const story = await storySession(t, [], {
    home,
    settings,
    integrations: true,
  });
  // A card that asks the person is declined here; what it says is kept
  const { cards } = await submit(story, `/hub ${hub.origin}`, {
    answer: 'escape',
  });
  const said = (): string => [screenText(story.app), ...cards].join('\n');
  // The fingerprint of this certificate: compared without the colons and in lower case
  const plain = (text: string): string =>
    text.replace(/[:\s]/g, '').toLowerCase();
  const fingerprint = new X509Certificate(cert).fingerprint256;
  await until(() => plain(said()).includes(plain(fingerprint)), {
    timeout: 3000,
    label: () =>
      `the certificate's SHA-256 fingerprint (${fingerprint}) to be shown; the person saw: ${said()}`,
  });
  assert.match(
    said(),
    /confirm|trust|accept|approve|verify|allow|continue|确认|信任|同意/i,
    'the person is asked to confirm',
  );
  // No credential and no MCP call went to the Hub before the person confirmed, and no page was opened
  assert.deepEqual(hub.sentCredentialsOrCalls(), []);
  assert.deepEqual(shim.opened, []);
});

// ---- S07-7, a certificate that is asked about once ------------------------------------------------------------------------
// A Hub on an internal address often has a certificate of its own. The person confirms it once; then it is the Hub's,
// until the Hub shows another one.

/**
 * The fingerprint of a certificate as the Hub itself shows it, on its sign-in page and in `circle-hub tls status`:
 * SHA-256 in hex, compared without the colons and in lower case. The person checks what Circle shows against what the
 * Hub shows, so Circle has to show the same form; another encoding of the same digest cannot be compared by eye.
 */
function mentions(text: string, cert: Buffer | string): boolean {
  const hex = new X509Certificate(cert).fingerprint256
    .replace(/:/g, '')
    .toLowerCase();
  return text.replace(/[:\s]/g, '').toLowerCase().includes(hex);
}
/** An option that says no. */
const REFUSE = /reject|cancel|deny|decline|refuse|\bno\b|取消|拒绝|不/i;

/** A Hub served over HTTPS with a certificate of its own, and a person who signed in to it on this computer before. */
async function hubBehindItsOwnCertificate(t: TestContext) {
  const first = tlsCertificates(scratch(t), 'hub.example.test');
  const hub = await fakeHub(t, { tls: { key: first.key, cert: first.cert } });
  const shim = shimBrowser(t, { follow: false });
  const home = scratch(t);
  signedIn(hub, home, 'synthetic-token-1');
  const story = await storySession(t, [], {
    home,
    settings: withHubExtension(home),
    integrations: true,
  });
  return { hub, shim, story, first };
}
/** The person types the address, and confirms the certificate when asked. What the Hub had been sent when asked is told. */
async function confirmCertificate(
  story: Story,
  hub: FakeHub,
  since = 0,
  answer: 'confirm' | 'refuse' = 'confirm',
) {
  const sentWhenAsked: number[] = [];
  const sent = await submit(story, `/hub ${hub.origin}`, {
    answer: () => {
      sentWhenAsked.push(hub.sentCredentialsOrCalls(since).length);
      return answer === 'confirm' ? { avoid: REFUSE } : { choose: REFUSE };
    },
  });
  return { sent, sentWhenAsked };
}

test('S07-7 确认证书以后就连上了：只问一次，问的时候没有向 Hub 发过任何带凭据的请求', async (t) => {
  const { hub, shim, story, first } = await hubBehindItsOwnCertificate(t);
  const { sent, sentWhenAsked } = await confirmCertificate(story, hub);
  // Asked once, about this certificate, before anything with a credential went to the Hub
  assert.equal(sent.seen.length, 1, `asked once: ${sent.cards.join(' | ')}`);
  assert.ok(mentions(sent.seen[0]!.text, first.cert), 'about this certificate');
  assert.deepEqual(sentWhenAsked, [0]);
  // Confirmed: the Hub is connected, and it was reached with the person's sign-in only then
  await until(() => story.runtime.mcp.isConnected(HUB_SERVER), {
    timeout: 15_000,
    label: 'the Hub to be connected once the certificate is confirmed',
  });
  assert.ok(hub.sentCredentialsOrCalls().length > 0);
  assert.deepEqual(shim.opened, [], 'no page was opened');
});

test('S07-7 同一张证书不再问：再连一次 /hub 直接连上', async (t) => {
  const { hub, story } = await hubBehindItsOwnCertificate(t);
  const confirmed = await confirmCertificate(story, hub);
  assert.equal(confirmed.sent.seen.length, 1, 'asked the first time');
  await until(() => story.runtime.mcp.isConnected(HUB_SERVER), {
    timeout: 15_000,
    label: 'the Hub to be connected once the certificate is confirmed',
  });
  const mark = hub.requests.length;
  const again = await submit(story, `/hub ${hub.origin}`, { answer: 'escape' });
  assert.deepEqual(again.seen, [], 'not asked again');
  assert.equal(story.runtime.mcp.isConnected(HUB_SERVER), true);
  assert.ok(
    hub.requests.length > mark,
    'and it went to the Hub, which answered, with no card',
  );
});

test('S07-7 Hub 换了证书以后要重新确认：确认之前没有向它发送过任何带凭据的请求', async (t) => {
  const { hub, story, first } = await hubBehindItsOwnCertificate(t);
  const asked = await confirmCertificate(story, hub);
  assert.equal(asked.sent.seen.length, 1, 'asked the first time');
  await until(() => story.runtime.mcp.isConnected(HUB_SERVER), {
    timeout: 15_000,
    label: 'the Hub to be connected once the first certificate is confirmed',
  });
  // The Hub shows another certificate from now on
  const second = tlsCertificates(scratch(t), 'hub.example.test');
  hub.replaceCertificate({ key: second.key, cert: second.cert });
  const mark = hub.requests.length;
  // Circle reconnecting on its own does not take the person's sign-in to it
  await submit(story, `/mcp reconnect ${HUB_SERVER}`, { answer: 'escape' });
  assert.deepEqual(
    hub.sentCredentialsOrCalls(mark),
    [],
    'no credential before a confirm',
  );
  // The person types the address again: asked again, about the new certificate
  const declined = await confirmCertificate(story, hub, mark, 'refuse');
  assert.equal(declined.sent.seen.length, 1, 'asked again');
  assert.ok(
    mentions(declined.sent.seen[0]!.text, second.cert),
    'about the new certificate',
  );
  assert.ok(
    !mentions(declined.sent.seen[0]!.text, first.cert),
    'not the old one',
  );
  assert.deepEqual(declined.sentWhenAsked, [0]);
  // Refused: still nothing with a credential went to it
  assert.deepEqual(hub.sentCredentialsOrCalls(mark), []);
  // Confirmed the second time: connected again, and only then reached with the sign-in
  const confirmed = await confirmCertificate(story, hub, mark);
  assert.equal(confirmed.sent.seen.length, 1);
  assert.deepEqual(confirmed.sentWhenAsked, [0]);
  await until(() => hub.sentCredentialsOrCalls(mark).length > 0, {
    timeout: 15_000,
    label: 'the Hub to be reached after the new certificate is confirmed',
  });
  assert.equal(story.runtime.mcp.isConnected(HUB_SERVER), true);
});
