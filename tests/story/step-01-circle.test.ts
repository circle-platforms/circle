// Step 01 of the owner's story: Circle is installed and has a model to talk to.
//
// S01-1 (his own computer is Windows) needs a Windows machine and is not a test here.
// S01-2: when the model cannot be reached, Circle says why and what to do about it, in the terminal's own words.
// S01-3: a Circle too old for the Hub or for a pack says which version it needs and upgrades itself.
//
// The tests state the target. Where a case already works they pass today; where it does not they fail on an assertion.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { friendlyModelError } from '../../src/model_error.js';
import { networkError } from '../../src/net.js';
import { BUILTIN_SLASH } from '../../src/tui/slash_commands.js';
import { setTimeout as delay } from 'node:timers/promises';
import { VERSION } from '../../src/version.js';
import { cleanup, scratch, until } from '../helpers.js';
import { shimBrowser } from './support/browser-shim.js';
import {
  buildPack,
  fakeHub,
  seedSignIn,
  type FakeHubOptions,
} from './support/fake-hub.js';
import {
  screenText,
  storySession,
  submit,
  toolUser,
  withHubExtension,
  type CardAction,
  type CardSeen,
} from './support/session.js';

type Cause = 'key' | 'quota' | 'network';

// What each cause is called, in the words an explanation of it may use. The words of the endpoint's own error are taken
// out first (withoutRaw): they stay on the screen, but they are not Circle explaining.
const VOCABULARY: Record<Cause, RegExp> = {
  key: /\bkey\b|credential|authenticat|unauthori[sz]ed|\bsign[ -]?in\b|\blog[ -]?in\b/i,
  quota:
    /quota|credit|balance|billing|top[ -]?up|payment|funds|exhaust|recharge/i,
  network:
    /network|connect|resolv|\bDNS\b|proxy|\bVPN\b|offline|internet|unreachable|(?:not|n't|unable to|failed to) (?:be )?reach|time[ds]? ?out/i,
};
// A cause's explanation may not be another cause's. A quota or network failure may still name the key, since changing
// the key is one way out; and a key's may say "reconnect", so it is only kept from talking about the quota.
const NOT_THESE: Record<Cause, Cause[]> = {
  key: ['quota'],
  quota: ['network'],
  network: ['quota'],
};
// The commands that are the way out of each cause: /login changes the key and the endpoint, /models the model.
const WAYS_OUT: Record<Cause, string[]> = {
  key: ['login'],
  quota: ['login', 'models'],
  network: ['login'],
};
const COMMANDS = new Set(BUILTIN_SLASH.map((command) => command.name));
const escaped = (text: string): string =>
  text.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');

/** The slash commands Circle has that a text names. */
function commandsIn(text: string): string[] {
  return [...text.matchAll(/(?<![\w/])\/([a-z][a-z-]*)/g)]
    .map((found) => found[1]!)
    .filter((name) => COMMANDS.has(name));
}
/** What is left of what a person is shown once the endpoint's own words are taken out. */
function withoutRaw(shown: string, raw: string[]): string {
  let rest = shown;
  for (const piece of [...raw].sort((a, b) => b.length - a.length))
    rest = rest.replace(new RegExp(escaped(piece), 'gi'), ' ');
  return rest.replace(/\s+/g, ' ').trim();
}

/**
 * The target for a model that cannot be used: the endpoint's own words are still shown; Circle says in its own words
 * what the cause is, and not another cause; and it names a command Circle has that is the way out.
 */
function assertExplained(
  cause: Cause,
  shown: string,
  { raw, visible }: { raw: string[]; visible: string },
): void {
  assert.ok(
    shown.toLowerCase().includes(visible.toLowerCase()),
    `the original error stays visible (${visible}): ${shown}`,
  );
  const rest = withoutRaw(shown, [...raw, visible]);
  assert.match(
    rest,
    VOCABULARY[cause],
    `Circle says what the cause is, beyond the endpoint's own words: ${shown}`,
  );
  for (const other of NOT_THESE[cause])
    assert.doesNotMatch(
      rest,
      VOCABULARY[other],
      `it is not ${other}: ${shown}`,
    );
  assert.ok(
    commandsIn(rest).some((name) => WAYS_OUT[cause].includes(name)),
    `it names the way out, /${WAYS_OUT[cause].join(' or /')}: ${shown}`,
  );
}

/** What an endpoint's failure looks like in the terminal: the red line the person reads after sending a message. */
async function redLine(
  t: Parameters<typeof storySession>[0],
  failure: Error,
): Promise<string> {
  const story = await storySession(t, [
    async () => {
      throw failure;
    },
  ]);
  await story.app.submit('hello');
  const line = story.app.state.notices.findLast((notice) =>
    notice.startsWith('✖ '),
  );
  assert.ok(line, 'a failed turn ends in a red line');
  return line;
}
const httpFailure = (message: string, status?: number): Error =>
  Object.assign(new Error(message), status === undefined ? {} : { status });
/** The error fetch gives for a connection that fails with this code, as Circle words it for an endpoint. */
const unreachable = (code: string, detail: string, endpoint: string): Error =>
  networkError(
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(detail), { code }),
    }),
    endpoint,
  );

// ---- S01-2: the key is wrong ------------------------------------------------------------------------------------
// A 401 or 403 already ends the red line with where to change the key, and tests/turn-flow.test.ts pins that. What is
// not pinned is a key the endpoint refuses in words, with no status or another one.

test('S01-2 密钥不对：报文只写 invalid api key（没有状态码）时，也说明是密钥的问题并指向 /login', async (t) => {
  const message = 'invalid api key';
  const shown = await redLine(t, httpFailure(message));
  assertExplained('key', shown, { raw: [message], visible: message });
});

test('S01-2 密钥不对：别的状态码（400）带着 Incorrect API key 的报文，也说明是密钥的问题并指向 /login', async (t) => {
  const message = '400 Incorrect API key provided: synthetic-key-0000';
  const shown = await redLine(t, httpFailure(message, 400));
  assertExplained('key', shown, {
    raw: [message],
    visible: 'Incorrect API key provided',
  });
});

// ---- S01-2: the quota is used up --------------------------------------------------------------------------------

test('S01-2 额度用完：402 说明是额度或余额用完了，并指向 /login 或 /models', () => {
  const message = '402 Request refused by the gateway';
  const shown = friendlyModelError(message, 402);
  assertExplained('quota', shown, {
    raw: [message],
    visible: 'refused by the gateway',
  });
});

test('S01-2 额度用完：429 加 insufficient_quota 的报文，说明是额度用完了而不是请求太快', () => {
  const detail =
    'You exceeded your current quota, please check your plan and billing details.';
  const message = `429 {"error":{"message":"${detail}","type":"insufficient_quota","code":"insufficient_quota"}}`;
  const shown = friendlyModelError(message, 429);
  assertExplained('quota', shown, {
    raw: [message, detail],
    visible: 'exceeded your current quota',
  });
  assert.doesNotMatch(
    shown,
    /rate limit|too many requests/i,
    'a used-up quota is not a request that came too fast',
  );
});

test('S01-2 额度用完：429 的报文只在 code 里写 insufficient_quota 时，也说明是额度用完了', () => {
  const message =
    '429 {"error":{"message":"Request refused","type":"insufficient_quota","code":"insufficient_quota"}}';
  const shown = friendlyModelError(message, 429);
  assertExplained('quota', shown, {
    raw: [message],
    visible: 'Request refused',
  });
});

test('S01-2 额度用完：400 的报文写着 credit balance is too low，也说明是余额用完了', () => {
  const detail = 'Your credit balance is too low to access the API.';
  const message = `400 {"error":{"type":"invalid_request_error","message":"${detail}"}}`;
  const shown = friendlyModelError(message, 400);
  assertExplained('quota', shown, {
    raw: [message, detail],
    visible: 'credit balance is too low',
  });
});

test('S01-2 额度用完：终端里的红字也说明原因和改法（402）', async (t) => {
  const message = '402 Request refused by the gateway';
  const shown = await redLine(t, httpFailure(message, 402));
  assertExplained('quota', shown, {
    raw: [message],
    visible: 'refused by the gateway',
  });
});

// ---- S01-2: the network does not reach the endpoint ---------------------------------------------------------------

const NETWORK = [
  {
    name: 'ECONNREFUSED：那个地址没有程序在听',
    visible: 'ECONNREFUSED',
    error: () =>
      unreachable(
        'ECONNREFUSED',
        'connect ECONNREFUSED 127.0.0.1:9',
        'http://127.0.0.1:9/v1',
      ),
  },
  {
    name: 'ENOTFOUND：找不到这个域名',
    visible: 'ENOTFOUND',
    error: () =>
      unreachable(
        'ENOTFOUND',
        'getaddrinfo ENOTFOUND api.example.test',
        'https://api.example.test/v1',
      ),
  },
  {
    name: 'ETIMEDOUT：连接超时',
    visible: 'ETIMEDOUT',
    error: () =>
      unreachable(
        'ETIMEDOUT',
        'connect ETIMEDOUT 192.0.2.1:443',
        'https://api.example.test/v1',
      ),
  },
  {
    name: 'fetch failed：只有这一句',
    visible: 'fetch failed',
    error: () => new TypeError('fetch failed'),
  },
] as const;

for (const failure of NETWORK)
  test(`S01-2 网络不通：${failure.name}，说明是连不上服务地址，并指向 /login`, () => {
    const message = failure.error().message;
    const shown = friendlyModelError(message);
    assertExplained('network', shown, {
      raw: [message],
      visible: failure.visible,
    });
    // A name that cannot be found is the network's, not a model's, though the code's name has "not found" in it.
    assert.doesNotMatch(shown, /unknown model/i);
  });

test('S01-2 网络不通：终端里的红字也说明原因和改法（ECONNREFUSED）', async (t) => {
  const failure = NETWORK[0];
  const error = failure.error();
  const shown = await redLine(t, error);
  assertExplained('network', shown, {
    raw: [error.message],
    visible: failure.visible,
  });
});

// ---- S01-2: the three causes are three different explanations ----------------------------------------------------

test('S01-2 三类原因（密钥、额度、网络）得到的说明互不相同，各讲各的原因', async (t) => {
  const key = httpFailure('401 Incorrect API key provided', 401);
  const quotaMessage = '402 Request refused by the gateway';
  const networkMessage = NETWORK[0].error().message;
  const shown = {
    key: await redLine(t, key),
    quota: friendlyModelError(quotaMessage, 402),
    network: friendlyModelError(networkMessage),
  };
  const said = {
    key: withoutRaw(shown.key, [key.message, 'Incorrect API key provided']),
    quota: withoutRaw(shown.quota, [quotaMessage, 'refused by the gateway']),
    network: withoutRaw(shown.network, [networkMessage, 'ECONNREFUSED']),
  };
  for (const cause of ['key', 'quota', 'network'] as const) {
    assert.match(said[cause], VOCABULARY[cause], `${cause}: ${shown[cause]}`);
    for (const other of NOT_THESE[cause])
      assert.doesNotMatch(
        said[cause],
        VOCABULARY[other],
        `${cause} is not ${other}: ${shown[cause]}`,
      );
  }
  assert.equal(new Set(Object.values(said)).size, 3, JSON.stringify(said));
});

// ---- S01-2: no step back ------------------------------------------------------------------------------------------

test('S01-2 别的错误（404 找不到模型、400、500、请求太快）不会被说成额度或网络问题', () => {
  const others: [string, number][] = [
    [
      '404 {"error":{"message":"The model nope-1 does not exist","type":"invalid_request_error"}}',
      404,
    ],
    ['404 Not Found', 404],
    ['400 Bad Request', 400],
    ['500 Internal Server Error', 500],
    ['429 Rate limit reached for requests', 429],
  ];
  for (const [message, status] of others) {
    const shown = friendlyModelError(message, status);
    assert.doesNotMatch(
      shown,
      VOCABULARY.quota,
      `${status} is not the quota: ${shown}`,
    );
    assert.doesNotMatch(
      shown,
      VOCABULARY.network,
      `${status} is not the network: ${shown}`,
    );
  }
  // Plain 404 without a structured model error code stays neutral and still points at /models.
  const plain404 = friendlyModelError(others[0]![0], 404);
  assert.match(plain404, /HTTP 404/);
  assert.doesNotMatch(plain404, /unknown model/i);
  assert.ok(commandsIn(plain404).includes('models'), plain404);
  // A structured model_not_found code names Unknown model and points at /models.
  const unknown = friendlyModelError(
    '404 {"error":{"code":"model_not_found","message":"The model nope-1 does not exist","type":"invalid_request_error"}}',
    404,
  );
  assert.match(unknown, /unknown model/i);
  assert.ok(commandsIn(unknown).includes('models'), unknown);
});

// ---- S01-3: a Circle that is too old -----------------------------------------------------------------------------------
// A Hub (in its discovery document) or a workflow pack (in its summary) can say the lowest Circle it needs. A Circle
// that is older says which version it is and which one is needed, and upgrades: in the automatic mode at once, in the
// manual mode after it asked. A Circle that is new enough says nothing about versions. The upgrade itself is a stand-in:
// nothing is downloaded or replaced.

const NEWER = '99.0.0';
/** The version just below this Circle's. */
function lowerThan(version: string): string {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  return patch
    ? `${major}.${minor}.${patch - 1}`
    : minor
      ? `${major}.${minor - 1}.0`
      : `${major - 1}.0.0`;
}
/** What a person reads of a Circle that is too old. */
const OLD_CIRCLE =
  /older than|minimum version|requires? (?:Circle|a newer)|circle update|upgrad|更新|升级/i;
/** A card about the upgrade, not about a tool: it names a version and what to do. */
const isVersionCard = (card: CardSeen): boolean =>
  /older|minimum|update|upgrade|更新|升级/i.test(card.text) &&
  /\d+\.\d+\.\d+/.test(card.text);
const LATER = /later|\bno\b|skip|not now|keep|稍后|以后|否|不/i;

/** An upgrade that changes nothing: it only notes that it was asked for. */
function standInUpgrade(t: Parameters<typeof scratch>[0]) {
  const asked: { currentVersion: string; requiredVersion: string }[] = [];
  // Whatever runs the upgrade, a real one of this program cannot start from a source tree without an installation
  const saved = process.env.CIRCLE_INSTALL_PREFIX;
  delete process.env.CIRCLE_INSTALL_PREFIX;
  cleanup(t, () => {
    if (saved === undefined) delete process.env.CIRCLE_INSTALL_PREFIX;
    else process.env.CIRCLE_INSTALL_PREFIX = saved;
  });
  return {
    asked,
    run: async (requirement: {
      currentVersion: string;
      requiredVersion: string;
    }) => {
      asked.push(requirement);
      return {
        status: 'upgraded' as const,
        message: 'The stand-in upgrade ran.',
        restartRequired: true,
      };
    },
  };
}

/** A Circle in this mode, connected to a Hub that has what the options say, with an upgrade that changes nothing. */
async function circleAtAHub(
  t: Parameters<typeof scratch>[0],
  mode: 'auto' | 'manual',
  hubOptions: Parameters<typeof fakeHub>[1],
) {
  const hub = await fakeHub(t, hubOptions);
  const shim = shimBrowser(t, { follow: false });
  const home = scratch(t);
  seedSignIn(hub, home, 'synthetic-token-1');
  const story = await storySession(t, toolUser('mcp__Hub__list_packs'), {
    home,
    settings: withHubExtension(home),
    integrations: true,
  });
  story.runtime.setMode(mode);
  const upgrade = standInUpgrade(t);
  (story.app as unknown as { upgradeRunner?: unknown }).upgradeRunner =
    upgrade.run;
  return { hub, shim, story, upgrade };
}
/**
 * How the person answers: a tool is allowed; a card about the upgrade says yes or later, and is noted with how many
 * upgrades had started when it was asked.
 */
function answering(
  decision: 'yes' | 'later',
  upgrade: { asked: unknown[] },
  questions: { text: string; upgradesStarted: number }[] = [],
) {
  return (card: CardSeen): CardAction => {
    if (!isVersionCard(card)) return 'enter';
    questions.push({ text: card.text, upgradesStarted: upgrade.asked.length });
    return decision === 'yes' ? { avoid: LATER } : { choose: LATER };
  };
}
const saysBothVersions = (text: string): boolean =>
  text.includes(VERSION) && text.includes(NEWER);

test('S01-3 连接的 Hub 要求更高的 Circle（自动模式）：说明当前版本和要求的版本，不问，直接开始升级', async (t) => {
  const { hub, story, upgrade } = await circleAtAHub(t, 'auto', {
    minCircleVersion: NEWER,
  });
  const sent = await submit(story, `/hub ${hub.address}`, {
    answer: 'escape',
    settle: 500,
  });
  const said = [screenText(story.app), ...sent.cards].join('\n');
  assert.ok(saysBothVersions(said), `both versions are said: ${said}`);
  assert.deepEqual(sent.seen, [], 'nothing is asked in the automatic mode');
  await until(() => upgrade.asked.length > 0, {
    timeout: 5000,
    label: 'the upgrade to start',
  });
  assert.equal(upgrade.asked.length, 1);
});

test('S01-3 连接的 Hub 要求更高的 Circle（手动模式）：说明当前版本和要求的版本，先问一次，答“升级”才开始升级', async (t) => {
  const { hub, story, upgrade } = await circleAtAHub(t, 'manual', {
    minCircleVersion: NEWER,
  });
  const questions: { text: string; upgradesStarted: number }[] = [];
  await submit(story, `/hub ${hub.address}`, {
    answer: answering('yes', upgrade, questions),
    settle: 500,
  });
  assert.equal(questions.length, 1, 'asked once');
  assert.ok(saysBothVersions(questions[0]!.text), questions[0]!.text);
  assert.equal(
    questions[0]!.upgradesStarted,
    0,
    'not started before the answer',
  );
  await until(() => upgrade.asked.length > 0, {
    timeout: 5000,
    label: 'the upgrade to start after the yes',
  });
  assert.equal(upgrade.asked.length, 1);
});

test('S01-3 连接的 Hub 要求更高的 Circle（手动模式）：答“以后再说”就不升级', async (t) => {
  const { hub, story, upgrade } = await circleAtAHub(t, 'manual', {
    minCircleVersion: NEWER,
  });
  const questions: { text: string; upgradesStarted: number }[] = [];
  await submit(story, `/hub ${hub.address}`, {
    answer: answering('later', upgrade, questions),
    settle: 500,
  });
  assert.equal(questions.length, 1, 'asked once');
  assert.ok(saysBothVersions(questions[0]!.text), questions[0]!.text);
  // Nothing starts afterwards either
  await delay(300);
  assert.deepEqual(upgrade.asked, []);
});

test('S01-3 工作流包的摘要要求更高的 Circle（自动模式）：开始用这个包的时候说明两个版本，不问，直接开始升级', async (t) => {
  const pack = buildPack('demo-tools', '1.0.0', {}, { circle: NEWER });
  const { hub, story, upgrade } = await circleAtAHub(t, 'auto', {
    packs: [pack],
  });
  const connected = await submit(story, `/hub ${hub.address}`, {
    answer: 'escape',
    settle: 500,
  });
  // The person starts using the packs: the model lists them
  const asked = answering('yes', upgrade);
  const using = await submit(story, 'show me the packs', {
    answer: asked,
    settle: 500,
  });
  const said = [screenText(story.app), ...connected.cards, ...using.cards].join(
    '\n',
  );
  assert.ok(saysBothVersions(said), `both versions are said: ${said}`);
  assert.deepEqual(using.seen.filter(isVersionCard), [], 'nothing is asked');
  await until(() => upgrade.asked.length > 0, {
    timeout: 5000,
    label: 'the upgrade to start',
  });
  assert.equal(upgrade.asked.length, 1);
});

test('S01-3 工作流包的摘要要求更高的 Circle（手动模式）：开始用这个包的时候说明两个版本，先问一次，答“升级”才开始升级', async (t) => {
  const pack = buildPack('demo-tools', '1.0.0', {}, { circle: NEWER });
  const { hub, story, upgrade } = await circleAtAHub(t, 'manual', {
    packs: [pack],
  });
  const questions: { text: string; upgradesStarted: number }[] = [];
  const answer = answering('yes', upgrade, questions);
  await submit(story, `/hub ${hub.address}`, { answer, settle: 500 });
  await submit(story, 'show me the packs', { answer, settle: 500 });
  assert.equal(questions.length, 1, 'asked once');
  assert.ok(saysBothVersions(questions[0]!.text), questions[0]!.text);
  assert.equal(
    questions[0]!.upgradesStarted,
    0,
    'not started before the answer',
  );
  await until(() => upgrade.asked.length > 0, {
    timeout: 5000,
    label: 'the upgrade to start after the yes',
  });
  assert.equal(upgrade.asked.length, 1);
});

const NOT_OLD: [string, FakeHubOptions][] = [
  ['Hub 要求的版本和当前一样', { minCircleVersion: VERSION }],
  ['Hub 要求的版本比当前低', { minCircleVersion: lowerThan(VERSION) }],
  [
    '工作流包要求的版本和当前一样',
    { packs: [buildPack('demo-tools', '1.0.0', {}, { circle: VERSION })] },
  ],
  [
    '工作流包要求的版本比当前低',
    {
      packs: [
        buildPack('demo-tools', '1.0.0', {}, { circle: lowerThan(VERSION) }),
      ],
    },
  ],
];

for (const [name, hubOptions] of NOT_OLD)
  test(`S01-3 ${name}：什么都不提示，也不升级`, async (t) => {
    const { hub, story, upgrade } = await circleAtAHub(t, 'manual', hubOptions);
    const answer = answering('yes', upgrade);
    const connected = await submit(story, `/hub ${hub.address}`, {
      answer,
      settle: 500,
    });
    const using = await submit(story, 'show me the packs', {
      answer,
      settle: 500,
    });
    const said = [
      screenText(story.app),
      ...connected.cards,
      ...using.cards,
    ].join('\n');
    assert.doesNotMatch(said, OLD_CIRCLE);
    assert.deepEqual(
      [...connected.seen, ...using.seen].filter(isVersionCard),
      [],
    );
    await delay(300);
    assert.deepEqual(upgrade.asked, []);
  });
