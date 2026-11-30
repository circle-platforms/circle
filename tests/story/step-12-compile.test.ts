// Step 12 of the owner's story: the compile runs, on the person's own computer and through his Circle.
//
// S12-1 (no progress broadcast of its own: it is Circle's usual output) and S12-3 (what the compile skill and the model
// do with an original case nothing can settle) are not tests here.
// S12-2 many commands on his computer: auto mode asks nothing, manual mode asks for each.
// S12-13 a model service that fails for a moment: Circle sends the request again, and he does nothing.
// S12-14 the quota is used up or the key no longer works: Circle stops and says so; once it is put right the same
//        conversation goes on from where it broke.
// S12-16 he closes Circle, the computer sleeps or the network goes: what was already sent to the devices is left
//        alone, and opened again the same conversation goes on without doing it again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { GatewayModel } from '../../src/model.js';
import { saveSecret } from '../../src/secrets.js';
import { defaultSettings, saveCredentials } from '../../src/settings.js';
import { cleanupServer, scratch, until } from '../helpers.js';
import { PASSWORD, startDevice } from './support/terminal-device.js';
import {
  openStory,
  submitAnswering,
  type Replies,
} from './support/reopen-session.js';
import {
  answer,
  saveDeviceProfiles,
  sshProfile,
  step,
  toolResults,
} from './support/terminal-steps.js';
import {
  jobCutShort,
  modelService,
  signInAgain,
  signedInTo,
  toldByTools,
  typedByHim,
  userTexts,
} from './support/resume-turn.js';

type TestContext = Parameters<typeof scratch>[0];

// A card that waits for an answer nobody gives would hold a test forever: a hang is caught by the test's own limit.
const LIMIT = { timeout: 120_000 };

// ---- S12-2: many commands on his computer -----------------------------------------------------------------------------

const COMMANDS = [
  'echo compile-step-1',
  'echo compile-step-2',
  'echo compile-step-3',
  'echo compile-step-4',
  'echo compile-step-5',
  'echo compile-step-6',
];

/** The model runs these commands one after another, and Circle is in this mode: the cards it showed, and what ran. */
async function runCommands(t: TestContext, auto: boolean) {
  const replies: Replies = [
    ...COMMANDS.map((command, index) =>
      step('e' + index, 'execute', { command }),
    ),
    answer('all six commands ran'),
  ];
  const story = await openStory(t, { replies, auto });
  const { cards } = await submitAnswering(story, 'run the six steps');
  const outputs = toolResults(story).map((message) => String(message.content));
  return { cards, outputs };
}

test(
  'S12-2 自动模式：在他电脑上连续执行很多条命令，一条都不问',
  LIMIT,
  async (t) => {
    const { cards, outputs } = await runCommands(t, true);
    assert.deepEqual(cards, []);
    assert.equal(outputs.length, COMMANDS.length);
    COMMANDS.forEach((command, index) =>
      assert.match(outputs[index]!, new RegExp(command.slice('echo '.length))),
    );
  },
);

test('S12-2 手动模式：每条命令都问一次，答应了才执行', LIMIT, async (t) => {
  const { cards, outputs } = await runCommands(t, false);
  assert.equal(cards.length, COMMANDS.length, 'one card for each command');
  COMMANDS.forEach((command, index) => {
    assert.match(cards[index]!, new RegExp(command), 'the card says what runs');
    assert.match(outputs[index]!, new RegExp(command.slice('echo '.length)));
  });
});

test('S12-2 手动模式：他拒绝的命令不执行，只那一条', LIMIT, async (t) => {
  const replies: Replies = [
    step('e1', 'execute', { command: 'echo compile-step-1' }),
    answer('stopped at the first command'),
  ];
  const story = await openStory(t, { replies });
  const { cards } = await submitAnswering(story, 'run the first step', {
    answer: 'escape',
  });
  assert.equal(cards.length, 1);
  const [result] = toolResults(story) as { status?: string; content: string }[];
  assert.equal(result?.status, 'error');
  assert.doesNotMatch(result?.content ?? '', /compile-step-1\n?$/m);
});

// ---- S12-13: a model service that fails for a moment ------------------------------------------------------------------

type Behaviour =
  'server error' | 'bad gateway' | 'unavailable' | 'reset' | 'ok';

/** An endpoint on loopback that does what the plan says to each request, in order, and answers the last behaviour after. */
async function endpoint(t: TestContext, plan: (Behaviour | number)[]) {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      let body = '';
      for await (const data of request) body += data;
      bodies.push(body ? JSON.parse(body) : {});
      const next = plan[Math.min(bodies.length - 1, plan.length - 1)]!;
      if (next === 'reset') return void request.socket.destroy();
      const status =
        typeof next === 'number'
          ? next
          : next === 'server error'
            ? 500
            : next === 'bad gateway'
              ? 502
              : next === 'unavailable'
                ? 503
                : 200;
      if (status !== 200) {
        response.writeHead(status, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: {
              message:
                status === 402
                  ? 'You exceeded your current quota, please check your plan and billing details.'
                  : 'the service is busy',
              type: status === 402 ? 'insufficient_quota' : 'server_error',
            },
          }),
        );
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: ' +
          JSON.stringify({
            choices: [
              { index: 0, delta: { content: 'all good' }, finish_reason: null },
            ],
          }) +
          '\n\n',
      );
      response.write(
        'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }) +
          '\n\n',
      );
      response.end('data: [DONE]\n\n');
    },
  );
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    base: 'http://127.0.0.1:' + port + '/v1',
    /** What the conversation itself asked: the side request that names the session is not one of them. */
    asked: () =>
      bodies.filter(
        (body) =>
          Array.isArray(body.tools) && (body.tools as unknown[]).length > 0,
      ),
  };
}

/** Circle with a model that is reached over HTTP, as a person's is; the waits between tries are skipped. */
function realModel(t: TestContext, base: string, home = scratch(t)) {
  const settings = defaultSettings();
  settings.auth.base_url = base;
  settings.auth.model = 'test-model';
  saveCredentials({ api_key: 'fake-key' }, home);
  return {
    home,
    settings,
    model: new GatewayModel(settings, home, undefined, {
      wait: async () => {},
    }),
  };
}

test(
  'S12-13 大模型服务临时出错（500、502、503、连接被重置）：Circle 自己重发，他什么都不用做，这一轮照常结束',
  LIMIT,
  async (t) => {
    const { base, asked } = await endpoint(t, [
      'server error',
      'bad gateway',
      'unavailable',
      'reset',
      'ok',
    ]);
    const { home, settings, model } = realModel(t, base);
    const story = await openStory(t, { home, settings, model });
    const { cards } = await submitAnswering(story, 'say hello');
    assert.equal(asked().length, 5, 'four failures, then the answer');
    // The answer is in the conversation, once, and nothing was asked of the person or shown as a failure
    const said = story.app.state.messages.filter(
      (message) => message.role === 'assistant',
    );
    assert.deepEqual(
      said.map((message) => message.content),
      ['all good'],
    );
    assert.deepEqual(cards, []);
    assert.equal(story.app.state.dialog, undefined);
    assert.deepEqual(
      story.app.state.notices.filter((notice) => notice.startsWith('✖')),
      [],
    );
    assert.deepEqual(
      story.app.state.messages
        .filter((message) => message.role === 'user')
        .map((message) => message.content),
      ['say hello'],
      'he typed one message',
    );
  },
);

// ---- S12-14: the quota is used up, or the key no longer works -----------------------------------------------------------

test(
  'S12-14 额度用完（402）：只请求一次就停下来，红字里有原因，不再反复重试',
  LIMIT,
  async (t) => {
    const { base, asked } = await endpoint(t, [402]);
    const { home, settings, model } = realModel(t, base);
    const story = await openStory(t, { home, settings, model });
    await submitAnswering(story, 'compile the cases');
    assert.equal(asked().length, 1, 'asked once, not again');
    const red = story.app.state.notices.findLast((notice) =>
      notice.startsWith('✖ '),
    );
    assert.ok(red, 'the turn ends in a red line');
    assert.match(red, /402|quota/i, red);
  },
);

test(
  'S12-14 密钥失效（401）：只请求一次就停下来，红字里有原因，不再反复重试',
  LIMIT,
  async (t) => {
    const { base, asked } = await endpoint(t, [401]);
    const { home, settings, model } = realModel(t, base);
    const story = await openStory(t, { home, settings, model });
    await submitAnswering(story, 'compile the cases');
    assert.equal(asked().length, 1, 'asked once, not again');
    const red = story.app.state.notices.findLast((notice) =>
      notice.startsWith('✖ '),
    );
    assert.ok(red, 'the turn ends in a red line');
    assert.match(red, /401|key|credential|unauthor/i, red);
  },
);

test(
  'S12-14 补好以后接着做：同一个会话，断之前的步骤和结果都在，做完的步骤不重做',
  LIMIT,
  async (t) => {
    const workspace = scratch(t);
    const quotaUsedUp = Object.assign(
      new Error('402 You exceeded your current quota'),
      { status: 402 },
    );
    const story = await openStory(t, {
      workspace,
      auto: true,
      replies: [
        // The first step of the compile writes a line to its log; the model is then refused for its quota
        step('e1', 'execute', { command: 'echo step-one-done >> compile.log' }),
        async () => {
          throw quotaUsedUp;
        },
        answer('step two done, continuing from there'),
      ],
    });
    await story.app.submit('compile the cases');
    const sessionId = story.app.runtime!.session.id;
    const before = toolResults(story).map((message) => String(message.content));
    assert.equal(before.length, 1);
    assert.ok(
      story.app.state.notices.some((notice) => notice.startsWith('✖ ')),
    );
    // The quota is back; he tells Circle to go on, in the same conversation
    await story.app.submit('the quota is back, go on');
    assert.equal(story.app.runtime!.session.id, sessionId);
    const request = story.model.requests.at(-1)!;
    assert.deepEqual(
      request.messages
        .filter((message) => message.role === 'tool')
        .map((message) => String(message.content)),
      before,
      'the step that was done is in front of the model',
    );
    assert.equal(request.messages.at(-1)!.content, 'the quota is back, go on');
    // It was not done again
    assert.equal(
      readFileSync(join(workspace, 'compile.log'), 'utf8'),
      'step-one-done\n',
    );
    assert.equal(
      story.app.state.messages.at(-1)?.content,
      'step two done, continuing from there',
    );
  },
);

// S12-14, the rest: after the quota or the key is put right, Circle goes on from where it broke without being told to. He types
// no message to the model, the request that failed is asked again with everything before it, and nothing that was done is done
// twice. The page does not say how Circle learns that the quota is back, so three ways are tried: a key is put right in Circle
// itself (/login); a quota that is back is met by telling the open Circle to read its settings again (/reload); and the page's own
// item 12-1 says "额度用完补好以后，重新打开接着做", so he opens Circle again in the same folder, as circle -c does. Nothing here
// waits for Circle to find out by itself while nobody does anything.
const REFUSED_QUOTA =
  'You exceeded your current quota, please check your plan and billing details.';

test(
  'S12-14 密钥失效，他在 Circle 里换上新的密钥：Circle 自己从断的地方接着做，不用他再说一句，做完的步骤不重做',
  LIMIT,
  async (t) => {
    const workspace = scratch(t);
    const { base, asked } = await modelService(t, [
      {
        tool: 'execute',
        args: { command: 'echo step-one-done >> compile.log' },
      },
      { status: 401, message: 'Incorrect API key provided' },
      { key: 'new-key', text: 'step two done, continuing from there' },
    ]);
    const { home, settings, model } = signedInTo(t, base, 'old-key');
    const story = await openStory(t, {
      home,
      settings,
      model,
      workspace,
      auto: true,
    });
    await story.app.submit('compile the cases');
    const before = toolResults(story).map((message) => String(message.content));
    assert.equal(before.length, 1, 'the first step was done');
    assert.equal(
      asked().length,
      2,
      'the key was refused once, not tried again',
    );
    assert.ok(
      story.app.state.notices.some((notice) => notice.startsWith('✖ ')),
      'it stopped with a red line',
    );
    // The key is put right in Circle itself, and he types nothing to the model
    await signInAgain(story, base, 'new-key');
    await until(() => asked().length >= 3, {
      timeout: 8000,
      label: 'Circle to ask the model again by itself once the key is right',
    });
    await until(
      () =>
        !story.app.runtime!.busy &&
        story.app.state.messages.at(-1)?.content ===
          'step two done, continuing from there',
      { label: 'the turn to end' },
    );
    assert.equal(asked().length, 3, 'asked once more, not again and again');
    const again = asked()[2]!;
    assert.equal(again.authorization, 'Bearer new-key');
    assert.deepEqual(
      toldByTools(again.body),
      before,
      'the request that failed is asked again with the step that was done in front of it',
    );
    assert.deepEqual(userTexts(again.body), ['compile the cases']);
    assert.deepEqual(
      typedByHim(story),
      ['compile the cases'],
      'he typed one message',
    );
    // The step that was done is not done again
    assert.equal(
      readFileSync(join(workspace, 'compile.log'), 'utf8'),
      'step-one-done\n',
    );
  },
);

test(
  'S12-14 额度用完，补好以后他重新打开 Circle：自己从断的地方接着做，不用他再说一句，做完的步骤不重做',
  LIMIT,
  async (t) => {
    const workspace = scratch(t);
    const { base, asked } = await modelService(t, [
      {
        tool: 'execute',
        args: { command: 'echo step-one-done >> compile.log' },
      },
      { status: 402, message: REFUSED_QUOTA },
      { text: 'step two done, continuing from there' },
    ]);
    const signedIn = signedInTo(t, base, 'a-key');
    const story = await openStory(t, {
      home: signedIn.home,
      settings: signedIn.settings,
      model: signedIn.model,
      workspace,
      auto: true,
    });
    await story.app.submit('compile the cases');
    const before = toolResults(story).map((message) => String(message.content));
    const sessionId = story.app.runtime!.session.id;
    assert.equal(before.length, 1, 'the first step was done');
    assert.equal(
      asked().length,
      2,
      'the quota was refused once, not tried again',
    );
    assert.ok(
      story.app.state.notices.some((notice) => notice.startsWith('✖ ')),
      'it stopped with a red line',
    );
    await story.close();
    // The quota is back. He opens Circle again in the same folder and types nothing
    const again = signedInTo(t, base, 'a-key', signedIn.home);
    const second = await openStory(t, {
      home: signedIn.home,
      settings: again.settings,
      model: again.model,
      workspace,
      auto: true,
      continue: true,
    });
    await until(() => asked().length >= 3, {
      timeout: 8000,
      label:
        'Circle to ask the model again by itself once it is opened again, without a word from him',
    });
    await until(
      () =>
        !second.app.runtime!.busy &&
        second.app.state.messages.at(-1)?.content ===
          'step two done, continuing from there',
      { label: 'the turn to end' },
    );
    assert.equal(
      second.app.runtime!.session.id,
      sessionId,
      'the same conversation',
    );
    assert.equal(asked().length, 3, 'asked once more, not again and again');
    const last = asked()[2]!;
    assert.deepEqual(
      toldByTools(last.body),
      before,
      'the request that failed is asked again with the step that was done in front of it',
    );
    assert.deepEqual(userTexts(last.body), ['compile the cases']);
    assert.deepEqual(
      typedByHim(second),
      ['compile the cases'],
      'he typed one message',
    );
    assert.equal(
      readFileSync(join(workspace, 'compile.log'), 'utf8'),
      'step-one-done\n',
    );
  },
);

test(
  'S12-14 额度用完，补好以后他在 Circle 里输入 /reload：自己从断的地方接着做，不用再给模型发一句话，做完的步骤不重做',
  LIMIT,
  async (t) => {
    const workspace = scratch(t);
    const { base, asked } = await modelService(t, [
      {
        tool: 'execute',
        args: { command: 'echo step-one-done >> compile.log' },
      },
      { status: 402, message: REFUSED_QUOTA },
      { text: 'step two done, continuing from there' },
    ]);
    const { home, settings, model } = signedInTo(t, base, 'a-key');
    const story = await openStory(t, {
      home,
      settings,
      model,
      workspace,
      auto: true,
    });
    await story.app.submit('compile the cases');
    const before = toolResults(story).map((message) => String(message.content));
    assert.equal(before.length, 1, 'the first step was done');
    assert.equal(
      asked().length,
      2,
      'the quota was refused once, not tried again',
    );
    // The quota is back; he tells Circle to read its settings again, and writes nothing to the model
    await story.app.submit('/reload');
    await until(() => asked().length >= 3, {
      timeout: 8000,
      label: 'Circle to ask the model again by itself after /reload',
    });
    await until(
      () =>
        !story.app.runtime!.busy &&
        story.app.state.messages.at(-1)?.content ===
          'step two done, continuing from there',
      { label: 'the turn to end' },
    );
    assert.equal(asked().length, 3, 'asked once more, not again and again');
    const again = asked()[2]!;
    assert.deepEqual(toldByTools(again.body), before);
    assert.deepEqual(userTexts(again.body), ['compile the cases']);
    assert.deepEqual(typedByHim(story), ['compile the cases']);
    assert.equal(
      readFileSync(join(workspace, 'compile.log'), 'utf8'),
      'step-one-done\n',
    );
  },
);

// ---- S12-16: he closes Circle, the computer sleeps, the network goes -----------------------------------------------------

test(
  'S12-16 关掉 Circle 再打开：同一个会话，消息都在，没做完的一轮可以接着做，做完的步骤不重做',
  LIMIT,
  async (t) => {
    const home = scratch(t);
    const workspace = scratch(t);
    const device = await startDevice(t, { name: 'DEVICE' });
    saveSecret(home, 'DEVICE_PASS', PASSWORD);
    saveDeviceProfiles(home, [sshProfile('device-a', device.port)]);
    const first = await openStory(t, {
      home,
      workspace,
      auto: true,
      replies: [
        step('c1', 'terminal_connect', { profile: 'device-a' }),
        step('s1', 'terminal_send', {
          session: 't1',
          text: 'start-job',
          enter: true,
        }),
        step('e1', 'execute', {
          command: 'echo sent-to-device >> progress.log',
        }),
        // The computer goes to sleep here: the model's next answer never comes
        async () => {
          throw new TypeError('fetch failed');
        },
      ],
    });
    await first.app.submit('start the job on the device');
    const sessionId = first.app.runtime!.session.id;
    const said = first.app.state.messages.map((message) => [
      message.role,
      message.content,
    ]);
    const done = toolResults(first).map((message) => String(message.content));
    assert.equal(done.length, 3);
    await first.close();
    // Opened again: the conversation is the same, in the same order
    const second = await openStory(t, {
      home,
      workspace,
      auto: true,
      replies: [answer('the job is running on the device, nothing is redone')],
    });
    await second.app.submit('/continue');
    assert.equal(second.app.runtime!.session.id, sessionId);
    assert.deepEqual(
      second.app.state.messages
        .slice(0, said.length)
        .map((message) => [message.role, message.content]),
      said,
    );
    // He tells it to go on: the model has everything that was done in front of it and answers once
    await second.app.submit('go on');
    const told = second.model.requests[0]!.messages.filter(
      (message) => message.role === 'tool',
    ).map((message) => String(message.content));
    assert.deepEqual(told, done);
    assert.equal(second.model.requests.length, 1);
    // Nothing was sent again to the device or run again here
    assert.deepEqual(device.input, ['start-job']);
    assert.equal(
      readFileSync(join(workspace, 'progress.log'), 'utf8'),
      'sent-to-device\n',
    );
  },
);

// S12-16, the rest: opened again, Circle goes on with the turn that was not finished by itself, without being told to. He types
// nothing, the model is asked again with what was done in front of it, and nothing that was done is done twice: not what
// was sent to the device, not what ran on this computer. Two ways the turn was cut short: Circle was closed while it worked,
// and the network went, so that the turn stopped with its red line before Circle was closed.

/** Circle is opened again in the same folder, as circle -c does, and nobody types: the unfinished turn goes on by itself. */
async function openedAgainAndGoesOn(
  t: TestContext,
  cut: Awaited<ReturnType<typeof jobCutShort>>,
) {
  assert.equal(cut.done.length, 3, 'three steps were done before it was cut');
  const second = await openStory(t, {
    home: cut.home,
    workspace: cut.workspace,
    auto: true,
    continue: true,
    replies: [answer('the job is running on the device, nothing is redone')],
  });
  await until(() => second.model.requests.length >= 1, {
    timeout: 8000,
    label: 'Circle to ask the model again by itself, without a word from him',
  });
  await until(() => !second.app.runtime!.busy, { label: 'the turn to end' });
  assert.equal(
    second.app.runtime!.session.id,
    cut.sessionId,
    'the same conversation',
  );
  assert.equal(
    second.model.requests.length,
    1,
    'asked once, not again and again',
  );
  assert.deepEqual(
    toldByTools(second.model.requests[0]!),
    cut.done,
    'the model has everything that was done in front of it',
  );
  assert.deepEqual(typedByHim(second), cut.typed, 'he typed nothing');
  // Nothing was sent again to the device or run again here
  assert.deepEqual(cut.device.input, ['start-job']);
  assert.equal(
    readFileSync(join(cut.workspace, 'progress.log'), 'utf8'),
    'sent-to-device\n',
  );
}

test(
  'S12-16 他关掉 Circle 时它正在做：重新打开以后，没做完的一轮自己接着做，不用他再说一句，发到设备上的和已经做完的都不重做',
  LIMIT,
  async (t) => {
    await openedAgainAndGoesOn(t, await jobCutShort(t, 'closed'));
  },
);

test(
  'S12-16 断了网，这一轮停在红字上，他关掉 Circle，网通了再打开：没做完的一轮自己接着做，不用他再说一句，发到设备上的和已经做完的都不重做',
  LIMIT,
  async (t) => {
    await openedAgainAndGoesOn(t, await jobCutShort(t, 'network'));
  },
);

test(
  'S12-16 他关掉 Circle：已经发到设备上的命令不受影响，Circle 不替它按 Ctrl-C，也不再往设备里输入任何东西',
  LIMIT,
  async (t) => {
    const home = scratch(t);
    const device = await startDevice(t, {
      name: 'DEVICE',
      respond: (line) => (line === 'start-job' ? 'job started' : undefined),
    });
    saveSecret(home, 'DEVICE_PASS', PASSWORD);
    saveDeviceProfiles(home, [sshProfile('device-a', device.port)]);
    const story = await openStory(t, {
      home,
      auto: true,
      replies: [
        step('c1', 'terminal_connect', { profile: 'device-a' }),
        step('s1', 'terminal_send', {
          session: 't1',
          text: 'start-job',
          enter: true,
        }),
        answer('the job is running'),
      ],
    });
    await story.app.submit('start the job on the device');
    assert.deepEqual(device.input, ['start-job']);
    const received = device.raw.join('');
    // He closes Circle: its console is closed, with nothing typed to the device on the way out
    await story.close();
    await until(() => device.open() === 0, {
      timeout: 5000,
      label: 'Circle to let go of the device',
    });
    assert.equal(device.raw.join(''), received, 'nothing more arrived');
    assert.doesNotMatch(
      device.raw.join(''),
      /[\x03\x04\x1a]/,
      'no Ctrl-C, Ctrl-D or Ctrl-Z',
    );
    assert.deepEqual(device.input, ['start-job']);
  },
);

test(
  'S12-16 断了网（设备那条连接断了）：会话里写明这一台已断开，重新连接就能接着用，以前的内容都在',
  LIMIT,
  async (t) => {
    const home = scratch(t);
    const device = await startDevice(t, { name: 'DEVICE' });
    saveSecret(home, 'DEVICE_PASS', PASSWORD);
    saveDeviceProfiles(home, [sshProfile('device-a', device.port)]);
    const replies: Replies = [
      step('c1', 'terminal_connect', { profile: 'device-a' }),
      step('s1', 'terminal_send', {
        session: 't1',
        text: 'show clock',
        enter: true,
      }),
      answer('connected and checked'),
    ];
    const story = await openStory(t, { home, auto: true, replies });
    await story.app.submit('check the device');
    // The network goes: the device's end of the wire is cut
    device.hangUp();
    await until(() => device.open() === 0, {
      timeout: 5000,
      label: 'the wire to be cut',
    });
    replies.push(
      step('l1', 'terminal_sessions', {}),
      step('c2', 'terminal_connect', { profile: 'device-a' }),
      step('s2', 'terminal_send', {
        session: 't2',
        text: 'show version',
        enter: true,
      }),
      answer('connected again'),
    );
    await story.app.submit('the network was down, go on');
    const results = toolResults(story).map((message) =>
      String(message.content),
    );
    // The list says this console is gone, and why, instead of showing it as alive
    assert.match(
      results[2] ?? '',
      /- t1 · device-a · ssh 127\.0\.0\.1:\d+ · (?:closed|error)\b/,
      results[2],
    );
    assert.match(results[3] ?? '', /^Connected: t2 · device-a /, results[3]);
    assert.match(results[4] ?? '', /ran: show version/);
    // What was said and done before the cut is still in the conversation
    assert.match(String(results[1]), /ran: show clock/);
    assert.equal(
      story.app.state.messages.filter((message) => message.role === 'user')
        .length,
      2,
    );
  },
);
