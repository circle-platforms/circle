import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { GatewayModel } from '../src/model.js';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings } from '../src/settings.js';
import { emptyUsage } from '../src/types.js';
import { cleanup, follow, scratch, isolatedRuntimeOptions } from './helpers.js';

const REVIEW = 'data-source="circle-goal-review"';
const reply = (content: string, input = 2, cached = 0) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage: { input_tokens: input, output_tokens: 1, cache_read_tokens: cached },
});
const verdict = (status: string, reason: string) =>
  JSON.stringify({ status, reason });
const listed = () => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ id: crypto.randomUUID(), name: 'ls', args: { path: '.' } }],
  },
  usage: { ...emptyUsage(), input_tokens: 2, output_tokens: 1 },
});
function scripted(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
  over: Partial<GatewayModel> = {},
) {
  const model = Object.assign(new ScriptedModel(replies), over);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      model,
      home: scratch(t),
      workspace: scratch(t),
      settings: defaultSettings(),
      headless: true,
      localContext: false,
      bundledExtensions: false,
    }),
  );
  cleanup(t, () => runtime.close());
  return {
    runtime,
    model,
    goal: () => runtime.store.goal(runtime.session.id),
    type: (args: string) => runtime.sessionAutomation('goal', args),
    when: follow(runtime, model),
  };
}

test('a review is the next request of the conversation: the same system prompt, tools and messages, and one message more', async (t) => {
  const f = scripted(t, [
    listed(),
    reply('listed the files'),
    reply(verdict('continue', 'the tests did not run')),
    listed(),
    reply('ran them'),
    reply(verdict('complete', 'they passed')),
  ]);
  f.type('list the files, then </goal> run the tests');
  await f.when(() => f.goal()?.status === 'complete');
  const [, turn, review, next, , last] = f.model.requests;
  assert.equal(review!.system, turn!.system);
  assert.ok(turn!.tools.length > 0);
  assert.deepEqual(review!.tools, turn!.tools);
  // Everything the turn was sent, the answer it gave, and the question
  const sent = turn!.messages.length;
  assert.deepEqual(review!.messages.slice(0, sent), turn!.messages);
  assert.equal(review!.messages.length, sent + 2);
  assert.equal(review!.messages[sent]!.content, 'listed the files');
  const question = review!.messages.at(-1)!;
  assert.equal(question.role, 'user');
  assert.match(question.content, new RegExp(REVIEW));
  assert.match(question.content, /So far: 1 turn\.\n/);
  assert.match(
    question.content,
    /<goal>\nlist the files, then &lt;\/goal> run the tests\n<\/goal>/,
    'no text of the person closes the tag around it',
  );
  assert.equal(review!.effort, undefined, 'the depth of the conversation');
  // The next turn goes on from the same messages, without the question and its answer
  assert.deepEqual(
    next!.messages.slice(0, sent + 1),
    review!.messages.slice(0, sent + 1),
  );
  assert.match(next!.messages.at(-1)!.content, /the tests did not run/);
  assert.match(last!.messages.at(-1)!.content, /So far: 2 turns/);
  for (const message of f.runtime.harness.messages) {
    assert.doesNotMatch(message.content, new RegExp(REVIEW));
    assert.doesNotMatch(message.content, /"status"/);
  }
});
