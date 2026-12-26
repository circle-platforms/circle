import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openCodeFailure, reachedLimit } from '../src/opencode.js';
import { friendlyTitleFailure } from '../src/session_title.js';

test('a title transport failure is one short reason', () => {
  assert.equal(
    friendlyTitleFailure(
      'TLS failure on open.bigmodel.cn: Connection error.; fetch failed; ERR_SSL_WRONG_VERSION_NUMBER',
    ),
    'could not reach the endpoint',
  );
  assert.equal(friendlyTitleFailure('title exploded'), 'title exploded');
});

test('what Circle says of OpenCode is not cut before the way out it names', () => {
  const plan = 'https://opencode.ai/inference/go';
  const refused = (type: string, message: string) =>
    openCodeFailure([{ type, message }], 403, plan, 'glm-5.4')!;
  for (const said of [
    openCodeFailure([], 401, plan)!,
    refused('EntitlementError', 'No active subscription.'),
    'This key has a character that no key has: copy it whole from https://opencode.ai/console, under API keys.',
    refused('ForbiddenError', 'x'.repeat(300)),
    reachedLimit(
      [
        {
          kind: 'monthly',
          status: 'rate-limited',
          percent: 100,
          reached: true,
          resetsAt: '2027-01-20T10:00:00.000Z',
        },
      ],
      plan,
    )!.said,
  ]) {
    assert.ok(said.length > 80, said);
    assert.equal(friendlyTitleFailure(said), said);
  }
  // An endpoint's own words are, and so is a page that a proxy sends in OpenCode's place
  assert.equal(friendlyTitleFailure('x'.repeat(200)), 'x'.repeat(77) + '…');
  assert.equal(
    friendlyTitleFailure('OpenCode ' + 'x'.repeat(1000)).length,
    398,
  );
});
