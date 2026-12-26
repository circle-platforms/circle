import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { PlanLimit, PlanUsageView } from '../../../src/plan_usage.ts';
import {
  LIMIT_NAMES,
  openCodeFailure,
  OpenCodeLists,
  openCodeNote,
  parseOpenCodeUsage,
  reachedLimit,
} from '../../../src/opencode.ts';
import { classifyModelConnectionFailure } from '../../../src/model_error.ts';
import { PlanUsageRows, PlanUsageSummary } from '../src/features/PlanUsage.tsx';
import { setLanguage } from '../src/i18n/index.ts';
import { completionNoticeText } from '../src/model/completion.ts';
import { modelNote, openCodeText } from '../src/model/opencode-text.ts';
import {
  limitState,
  nearestLimit,
  nextReading,
  nextReset,
  usedPercent,
} from '../src/model/plan-usage.ts';
import {
  cycledModels,
  matchesModel,
  PreviewRuntime,
} from '../src/model/state.ts';
import type { Model } from '../src/model/types.ts';
import { createFixtures } from '../src/preview/fixtures.ts';

type PlanRead = Extract<PlanUsageView, { state: 'read' }>;
const at = (day: number, hour: number, minute = 0) => {
  const time = new Date();
  time.setDate(time.getDate() + day);
  time.setHours(hour, minute, 0, 0);
  return time;
};
const read = (
  rolling: number,
  weekly = 4,
  monthly = 2,
  more: Partial<PlanRead> = {},
): PlanRead => ({
  state: 'read',
  plan: 'OpenCode Go',
  readAt: at(0, 19, 2).toISOString(),
  limits: parseOpenCodeUsage({
    rolling: {
      status: 'ok',
      percent: rolling,
      resetsAt: at(0, 23, 25).toISOString(),
    },
    weekly: {
      status: 'ok',
      percent: weekly,
      resetsAt: at(2, 9).toISOString(),
    },
    monthly: { status: 'ok', percent: monthly },
  })!,
  ...more,
});
const rows = (usage: PlanRead) =>
  renderToStaticMarkup(createElement(PlanUsageRows, { usage }));
const summary = (usage: PlanRead) =>
  renderToStaticMarkup(createElement(PlanUsageSummary, { usage }));
const inChinese = (t: TestContext) => {
  setLanguage('zh-CN');
  t.after(() => setLanguage('en'));
};

test('a limit is near its end from 80 percent and used up only where the service says so', () => {
  const limit = (percent: number, reached = false): PlanLimit => ({
    kind: 'rolling',
    status: reached ? 'rate-limited' : 'ok',
    percent,
    reached,
  });
  for (const [percent, state] of [
    [0, undefined],
    [79, undefined],
    [80, 'near'],
    [99.7, 'near'],
  ] as const)
    assert.equal(limitState(limit(percent)), state, String(percent));
  assert.equal(limitState(limit(97, true)), 'over');
  // 100 % is said of a limit that is reached, and of no other
  assert.equal(usedPercent(limit(99.7)), 99);
  assert.equal(usedPercent(limit(97, true)), 100);
});

test('each limit is a row with its name, a bar, what is used and when it starts again', () => {
  setLanguage('en');
  const markup = rows(read(11, 84, 2));
  assert.equal(markup.match(/<li class="ch-usage-row"/g)?.length, 3);
  assert.match(
    markup,
    /<li class="ch-usage-row"><span class="ch-usage-name">5 hours<\/span><span class="ch-meter ch-meter--thin"><span class="ch-meter-track" role="meter" aria-label="5 hours usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="11" aria-valuetext="used 11%, resets 23:25"><span class="ch-meter-fill" style="--v:11%"><\/span><\/span><\/span><span class="ch-usage-pct">11%<\/span><span class="ch-usage-reset" title="[^"]+">resets 23:25<\/span><\/li>/,
  );
  assert.match(
    markup,
    /<li class="ch-usage-row" data-state="near"><span class="ch-usage-name">week<\/span><span class="ch-meter ch-meter--thin" data-state="near">/,
  );
  // Another day has its date before the clock, and a limit without a reset says none
  assert.match(markup, />resets \d{1,2} \w{3,4}(?: \d{4})? 09:00<\/span>/);
  assert.match(
    markup,
    /aria-valuetext="used 2%">.*<span class="ch-usage-reset"><\/span><\/li><\/ul>$/,
  );
  const over = rows(read(100));
  assert.match(
    over,
    /<li class="ch-usage-row" data-state="over">.*aria-valuenow="100" aria-valuetext="used up, resets 23:25".*style="--v:100%".*<span class="ch-usage-pct">used up<\/span>/,
  );
  assert.doesNotMatch(over, /ch-usage-note/);
  assert.match(
    rows(read(11, 4, 2, { problem: 'http 503' })),
    /<\/ul><p class="ch-usage-note">as of 19:02; nothing newer could be read<\/p>$/,
  );
});

test('the rows read in Chinese as the design writes them', (t) => {
  inChinese(t);
  const markup = rows(read(100, 84, 2, { problem: 'http 503' }));
  assert.match(
    markup,
    /<span class="ch-usage-name">5 小时<\/span>.*aria-label="5 小时用量".*aria-valuetext="已用完，23:25 重置".*>已用完<\/span>.*>23:25 重置<\/span>/,
  );
  assert.match(
    markup,
    /aria-label="每周用量"[^>]*aria-valuetext="已用 84%，(?:\d{4}年)?\d{1,2}月\d{1,2}日 09:00 重置"/,
  );
  assert.match(markup, /<span class="ch-usage-name">每月<\/span>/);
  assert.match(markup, />19:02 读取，之后没有读到新的<\/p>$/);
  assert.match(summary(read(11)), /^<span>5 小时 11%<\/span>/);
  assert.match(summary(read(100)), /^<span>5 小时已用完<\/span>/);
  assert.match(summary(read(11, 100)), /^<span>每周已用完<\/span>/);
});

test('the folded card says the limit nearest to its end, the shorter period where two are equal', () => {
  setLanguage('en');
  const nearest = (...used: Parameters<typeof read>) =>
    nearestLimit(read(...used).limits)?.kind;
  assert.equal(nearest(11, 4, 2), 'rolling');
  assert.equal(nearest(11, 84, 2), 'weekly');
  assert.equal(nearest(11, 11, 11), 'rolling');
  assert.equal(nearest(99.9, 4, 100), 'monthly');
  assert.equal(nearestLimit([]), undefined);
  assert.equal(
    summary(read(11, 84)),
    '<span>week 84%</span><span class="ch-meter ch-meter--thin ch-usage-top" data-state="near" aria-hidden="true"><span class="ch-meter-track"><span class="ch-meter-fill" style="--v:84%"></span></span></span>',
  );
  assert.match(
    summary(read(100)),
    /^<span>5 hours used up<\/span><span [^>]*data-state="over"/,
  );
});

test('the usage is asked for a moment after a turn, and no sooner than a minute after the last reading', () => {
  const now = 1_000_000;
  assert.equal(nextReading(now - 90_000, now), 600);
  assert.equal(nextReading(now - 20_000, now), 40_600);
  // The clock was put back since
  assert.equal(nextReading(now + 3_600_000, now), 60_600);
});

test('the usage is out of date from the first reset that its reading does not know of', () => {
  const usage = read(100);
  const [rolling, weekly] = usage.limits.map(({ resetsAt }) =>
    Date.parse(resetsAt ?? ''),
  );
  assert.equal(nextReset(usage), rolling);
  // Read after that reset: the next one counts, also where the service still names the old one
  assert.equal(
    nextReset({ ...usage, readAt: at(0, 23, 26).toISOString() }),
    weekly,
  );
  assert.equal(
    nextReset({ ...usage, readAt: at(3, 0).toISOString() }),
    undefined,
  );
  for (const view of [undefined, { state: 'none' } as const])
    assert.equal(nextReset(view), undefined);
});

test('a search finds a model by any words of its id, its name and its provider', () => {
  const found = (query: string) =>
    matchesModel(query, 'kimi-k3.2-flash', 'Kimi K3.2 Flash', 'opencode');
  for (const query of [
    '',
    ' ',
    'kimi k3.2 flash',
    'FLASH kimi',
    'k3.2-flash opencode',
  ])
    assert.equal(found(query), true, query);
  assert.equal(found('kimi pro'), false);
  // A model without a name leaves no gap between the other two
  assert.equal(
    matchesModel('other-1 custom', 'other-1', undefined, 'custom'),
    true,
  );
  assert.equal(matchesModel('undefined', 'other-1', undefined), false);
});

test('/usage opens the overview on its card', () => {
  assert.deepEqual(new PreviewRuntime().command('usage'), {
    panel: 'overview',
    selection: 'usage',
  });
});

test('alt+m passes over a model that trains on what it is sent, until a person has chosen it', () => {
  const { settings } = createFixtures();
  const model = (id: string, training = false): Model => ({
    id,
    provider: 'opencode',
    contextWindow: null,
    inputPrice: null,
    outputPrice: null,
    vision: false,
    ...(training ? { training } : {}),
  });
  const models = [model('one'), model('two'), model('contributor', true)];
  const cycled = (enabledModels: string[]) =>
    cycledModels({ models, settings: { ...settings, enabledModels } });
  assert.deepEqual(cycled([]), ['one', 'two']);
  assert.deepEqual(cycled(['two', 'contributor']), ['two', 'contributor']);
});

/**
 * Every text of a source file that is put together from words, with `x` for each part that is known
 * only when it runs. Where a part is one of several, each of them is a text of its own.
 */
function wordsOf(path: string): string[] {
  const file = ts.createSourceFile(
    path,
    readFileSync(new URL('../../../' + path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const constants = new Map<string, ts.Expression>();
  const found = new Set<string>();
  // Parts whose text is not known here may have texts within them
  let within: ts.Node[] = [];
  const join = (parts: string[][]) =>
    parts.reduce(
      (all, part) => all.flatMap((head) => part.map((tail) => head + tail)),
      [''],
    );
  const texts = (node: ts.Expression): string[] | undefined => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isParenthesizedExpression(node)) return texts(node.expression);
    if (ts.isIdentifier(node)) {
      const value = constants.get(node.text);
      if (!value) return undefined;
      // A name may stand in the value of another one that is called the same
      constants.delete(node.text);
      const parts = within.length;
      const said = texts(value);
      // What stands within its value is found where that is written
      within.length = parts;
      constants.set(node.text, value);
      return said?.every(Boolean) ? said : undefined;
    }
    if (ts.isConditionalExpression(node)) {
      const either = [node.whenTrue, node.whenFalse].map(texts);
      return either.some(Boolean)
        ? either.flatMap((one) => one ?? ['x'])
        : undefined;
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const both = [node.left, node.right].map(texts);
      return both.some(Boolean)
        ? join(both.map((one) => one ?? ['x']))
        : undefined;
    }
    if (ts.isTemplateExpression(node))
      return join([
        [node.head.text],
        ...node.templateSpans.flatMap(({ expression, literal }) => [
          texts(expression) ?? ['x'],
          [literal.text],
        ]),
      ]);
    const said = node.getText(file);
    if (said.startsWith('LIMIT_NAMES[')) return Object.values(LIMIT_NAMES);
    if (said.startsWith('openCodeName(')) return ['OpenCode Go'];
    within.push(node);
    return undefined;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    )
      constants.set(node.name.text, node.initializer);
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    within = [];
    const said = ts.isExpression(node) ? texts(node) : undefined;
    if (!said) return ts.forEachChild(node, visit);
    for (const text of said) found.add(text);
    for (const part of within) ts.forEachChild(part, visit);
  };
  visit(file);
  return [...found].filter((text) => /[a-z]{2} [a-z]/i.test(text));
}
test('no sentence of the core about OpenCode is missing in the language of the window', (t) => {
  inChinese(t);
  const untold = [
    'src/opencode.ts',
    'src/connection_models.ts',
    'src/plan_usage.ts',
    'apps/desktop/src/runtime-controller.ts',
  ]
    .flatMap((path) =>
      wordsOf(path).filter(
        (text) => !path.startsWith('apps/') || text.includes('OpenCode'),
      ),
    )
    .filter((text) => openCodeText(text) === text && modelNote(text) === text);
  // A new sentence belongs in SENTENCES (src/model/opencode-text.ts); here is only what no person reads there
  assert.deepEqual([...new Set(untold)].sort(), [
    // A request's header
    'Bearer x',
    // Names, and a part of the sentences above
    'Chat Completions',
    // The terminal's setup: in a conversation the way to the list stands behind it
    "Only OpenCode's own client may use x",
    'OpenCode Go',
    "OpenCode Go's model list",
    // The core words it in the person's language itself
    'missing API key',
    // The terminal's setup
    'provider presets; model and key are unverified',
    // The end of a sentence that is checked whole below
    'the others',
    // What a key may not use, where no model is named
    'the service',
    'what it offers',
    // The terminal's setup, as above
    "x is no longer in OpenCode Go's model list",
    "x is not in OpenCode Go's model list",
    // The terminal's line of the usage: the window draws the limits
    'x used up',
    'x used up until x',
    'x · /models lists x',
    'x · as of x',
    // A print run
    'x · circle --list-models lists x',
  ]);
});

test('what the core says of OpenCode is read in the language of the window', (t) => {
  const plan = 'https://opencode.ai/inference/go';
  const payAsYouGo = 'https://opencode.ai/inference';
  const refusal = (type: string, message = '') => [{ type, message }];
  const lists = new OpenCodeLists('/nowhere');
  lists.list = () => ({
    readAt: '',
    models: [],
    reserved: ['nova-free'],
    gone: ['glm-5'],
  });
  const { limits } = read(100);
  const reached = (kind: PlanLimit['kind'], resetsAt?: string) =>
    reachedLimit([{ ...limits[0]!, kind, resetsAt }], plan, 0)!.said;
  const said = [
    openCodeFailure([], 401, plan)!,
    openCodeFailure(refusal('EntitlementError'), 403, plan)!,
    openCodeFailure(refusal('EntitlementError'), 403, payAsYouGo)!,
    openCodeFailure(
      refusal('ForbiddenError', 'Only for OpenCode.'),
      403,
      plan,
      'glm-5.4',
    )!,
    openCodeFailure([], 403, plan, 'glm-5.4')!,
    lists.notListed(plan, 'glm-6').message,
    lists.notListed(payAsYouGo, 'glm-6').message,
    reached('rolling', at(0, 23, 25).toISOString()),
    reached('weekly'),
    reached('monthly'),
    'OpenCode did not answer within 10 seconds.',
    'OpenCode could not be asked.',
    'OpenCode did not say what this key may use. Check the address, or try again later.',
    'OpenCode did not say what is used (http 503).',
    'OpenCode did not list its models (http 503).',
    'OpenCode listed no model to talk to.',
    'OpenCode now serves glm-5.4 over Messages (Chat Completions before) · reasoning of earlier answers is not sent back',
    'glm-6 is not used: the model or the connection was changed while OpenCode was asked for it',
    lists.notListed(plan, 'nova-free').message,
    lists.notListed(plan, 'glm-5').message,
    'This key has a character that no key has: copy it whole from https://opencode.ai/console, under API keys.',
    "This address did not answer with OpenCode's model list. Check the address, and whether your network asks you to sign in.",
    openCodeFailure(
      refusal('EntitlementError', 'The card was declined.'),
      403,
      plan,
    )!,
    'OpenCode does not let this key use the service: This workspace is suspended.',
    'OpenCode does not let this key use the service.',
    'saved connection changed in another Circle runtime; reconnect before continuing',
    'the list of 2026-12-26 19:02 · OpenCode could not be asked.',
  ];
  setLanguage('en');
  for (const text of said) {
    assert.equal(openCodeText(text), text);
    // No headline of another failure stands before them in the connection form
    assert.equal(classifyModelConnectionFailure(text), undefined, text);
  }
  inChinese(t);
  for (const text of said) {
    const shown = openCodeText(text);
    assert.match(shown, /[\u4e00-\u9fff]/, text);
    assert.doesNotMatch(shown, /[{}]/, text);
  }
  assert.equal(
    openCodeText(said[7]!),
    said[7]!.replace(
      /^.* · resets (.*)$/,
      '已达到用量限额 · OpenCode Go 套餐的 5 小时限额 · $1 重置',
    ),
  );
  assert.equal(
    openCodeText(said.at(-1)!),
    '2026-12-26 19:02 的列表 · 没有连上 OpenCode。',
  );
  // “The service” is no model's name, and what the service says stands at the end as it was sent
  assert.deepEqual(said.slice(-5, -2).map(openCodeText), [
    'OpenCode Go 不接受这个密钥：The card was declined. 请在 https://opencode.ai/console 订阅，或改用“OpenCode · pay as you go”连接。',
    'OpenCode 不允许这个密钥使用该服务：This workspace is suspended.',
    'OpenCode 不允许这个密钥使用该服务。',
  ]);
  // The check before a turn says this of every connection
  assert.equal(
    completionNoticeText({ text: `✖ ${said.at(-2)}` }),
    '✖ 保存的连接已在另一个 Circle 中更改，请重新连接后再继续',
  );
  // A failure line keeps its mark and, under it, the service's own words
  assert.equal(
    completionNoticeText({ text: `✖ ${said[8]}\nUsageLimitError: no` }),
    '✖ 已达到用量限额 · OpenCode Go 套餐的每周限额\nUsageLimitError: no',
  );
  // So does a title that could not be written
  assert.equal(
    completionNoticeText({ text: `title failed · ${said[0]}` }),
    '标题失败 · OpenCode 不接受这个密钥。请在 https://opencode.ai/console 的 API keys 页创建一个。',
  );
  const other = 'the answer is about OpenCode';
  assert.equal(openCodeText(other), other);
  const note = openCodeNote({
    id: 'x',
    name: 'X',
    protocol: 'openai',
    path: '/openai/v1',
    training: true,
    limited: true,
    beta: true,
  });
  assert.equal(modelNote(note), '会用收到的内容训练 · 部分地区不可用 · 测试版');
  assert.equal(modelNote(undefined), '');
});
