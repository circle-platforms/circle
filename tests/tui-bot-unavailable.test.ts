import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { HUB_SERVER } from '../src/hub_connection.js';
import { saveSettingsChange } from '../src/settings.js';
import { cleanupServer, scratch } from './helpers.js';
import { storySession, submit, type Story } from './story/support/session.js';

type TestContext = Parameters<typeof scratch>[0];

/** A Hub at a loopback address that answers every call of the bot with this status and body. */
async function hubAnswering(
  t: TestContext,
  status: number,
  body: Record<string, unknown>,
): Promise<string> {
  const server = createServer((request, response) => {
    request.resume();
    response
      .writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify(body));
  });
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The Hub entry the bot is reached through, as a person's settings.json has it. */
function connectHub(story: Story, origin: string): void {
  saveSettingsChange(story.home, (settings) => {
    settings.mcpServers = {
      [HUB_SERVER]: {
        type: 'http',
        url: `${origin}/mcp`,
        headers: { Authorization: 'Bearer synthetic-member-token' },
      },
    };
  });
}

/**
 * The person types a /bot command that cannot reach the bot, and goes on with another command. The first, as it was
 * typed, and what it said must still be in the conversation, and on the screen: a footer flash is gone after a second or
 * two.
 */
async function saidAndKept(story: Story, command: string): Promise<string[]> {
  const before = story.app.state.notices.length;
  await submit(story, command);
  const said = story.app.state.notices.slice(before);
  await submit(story, '/bot help');
  for (const line of said)
    assert.ok(
      story.app.state.notices.includes(line),
      `still in the conversation after the next command: ${line}`,
    );
  return said;
}

test('/bot with no Hub connected says so as a failure line of the conversation, which stays', async (t) => {
  const story = await storySession(t, [], { integrations: false });
  const said = await saidAndKept(story, '/bot status');
  assert.deepEqual(said, [
    '› /bot status',
    '✖ no hub mcp server configured · connect a hub in /mcp first',
  ]);
  assert.match(
    story.screen(),
    /✖ no hub mcp server configured · connect a hub in \/mcp first/,
  );
});

test('/bot says in the conversation that the Hub did not take the sign-in, and the line stays', async (t) => {
  const origin = await hubAnswering(t, 401, {
    code: 'BOT_UNAUTHENTICATED',
    message: 'sign in again',
  });
  const story = await storySession(t, [], { integrations: false });
  connectHub(story, origin);
  assert.deepEqual(await saidAndKept(story, '/bot status'), [
    '› /bot status',
    '✖ hub bot sign-in required or expired · open /mcp to reauthorize',
  ]);
});

test('/bot says in the conversation that the bot is disabled, with what the Hub said and without its control codes', async (t) => {
  const origin = await hubAnswering(t, 503, {
    code: 'BOT_DISABLED',
    message: '\u001b[31mthe bot is off\u001b[0m for this account',
  });
  const story = await storySession(t, [], { integrations: false });
  connectHub(story, origin);
  const said = await saidAndKept(story, '/bot send hello');
  assert.deepEqual(said, [
    '› /bot send hello',
    '✖ personal hub bot is disabled or unavailable (the bot is off for this account)',
  ]);
});

test('/bot says in the conversation that the Hub did not answer, and the line stays', async (t) => {
  // An address nothing listens on: the Hub answered none, as when it is off or the network does not reach it
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const story = await storySession(t, [], { integrations: false });
  connectHub(story, `http://127.0.0.1:${port}`);
  const said = await saidAndKept(story, '/bot history');
  assert.equal(said.length, 2);
  assert.equal(said[0], '› /bot history');
  assert.match(said[1]!, /^✖ hub bot unavailable: /);
});
