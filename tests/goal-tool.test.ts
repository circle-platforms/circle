import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings } from '../src/settings.js';
import { automationText } from '../src/session_automation_text.js';
import { emptyUsage, type Message } from '../src/types.js';
import type { SessionGoal } from '../src/session_goal.js';
import {
  cleanup,
  follow,
  scratch,
  summaryOf,
  isolatedRuntimeOptions,
} from './helpers.js';

type Replies = NonNullable<ConstructorParameters<typeof ScriptedModel>[0]>;
const usage = { ...emptyUsage(), input_tokens: 2, output_tokens: 1 };
const say = (content: string) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage,
});
const kept = (over: Partial<SessionGoal> = {}): SessionGoal => ({
  id: 'g1',
  objective: 'migrate the parser',
  status: 'paused',
  pause: { by: 'interrupt', reason: 'you stopped it', at: Date.now() - 1_000 },
  turns: 2,
  tokens: 0,
  ms: 0,
  reviews: [],
  ...over,
});
function world(
  t: TestContext,
  replies: Replies,
  { saved, home = scratch(t) }: { saved?: SessionGoal; home?: string } = {},
) {
  const model = new ScriptedModel(replies);
  let asked = 0;
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      model,
      home,
      workspace: scratch(t),
      settings: defaultSettings(),
      localContext: false,
      bundledExtensions: false,
      approve: async () => {
        asked++;
        return 'reject';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  if (saved) runtime.store.setGoal(runtime.session.id, saved);
  const lines: string[] = [];
  runtime.bus.subscribe((event) => {
    const notice = event.payload.automation_notice;
    if (event.kind === 'info' && notice)
      lines.push(
        automationText(notice as Parameters<typeof automationText>[0]),
      );
  });
  return {
    runtime,
    model,
    lines,
    cards: () => asked,
    goal: () => runtime.store.goal(runtime.session.id),
    type: (args: string) => runtime.sessionAutomation('goal', args),
    when: follow(runtime, model),
    /** What each call of the tool was answered. */
    answers: () =>
      runtime.harness.messages
        .filter((message) => message.name === 'goal')
        .map(({ status, content }) => `${status}: ${content}`),
  };
}
const notes = (messages: Message[]) =>
  messages.filter((message) => message.internal === 'goal-note');
const { pause: _pause, ...ENDED } = kept({ status: 'complete' });
test('the model hears of a paused goal again when a summary took the note away, and never of one that is not paused', async (t) => {
  const f = world(
    t,
    [
      say('word '.repeat(3_000)),
      say(summaryOf('a talk about the parser')),
      say('after'),
      say('hello'),
    ],
    { saved: kept() },
  );
  await f.runtime.harness.run('question '.repeat(3_000));
  assert.equal(notes(f.model.requests[0]!.messages).length, 1);
  // Enough of the conversation follows it for the summary to take it in
  f.runtime.store.append(
    f.runtime.session.id,
    Array.from({ length: 8 }, (_, index) => ({
      id: 'old-' + index,
      role: index % 2 ? ('assistant' as const) : ('user' as const),
      content: 'short',
    })),
  );
  await f.runtime.compact();
  await f.runtime.harness.run('and now?');
  const { messages } = f.model.requests.at(-1)!;
  assert.match(messages[0]!.content, /a talk about the parser/);
  assert.equal(notes(messages).length, 1);
  assert.equal(messages.at(-1), notes(messages)[0]);
  f.type('clear');
  await f.runtime.harness.run('hi');
  const cleared = notes(f.model.requests.at(-1)!.messages);
  assert.equal(cleared.length, 2);
  assert.match(cleared[1]!.content, /is no longer set: the user cleared it/);
});
