// His Circle's side of the passwords his bot may use: the named secrets he saved in his own Circle are sealed with a key of this
// Circle's own and kept on the Hub as sealed copies, and the key goes with each call he makes to his bot.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { HUB_SERVER } from '../src/hub_connection.js';
import {
  MEMBER_SECRET_KEY_HEADER,
  decodeMemberSecretKey,
  isSealedSecret,
  memberSecretKeyId,
  openMemberSecret,
  sealMemberSecret,
  newMemberSecretKey,
  type SealedSecret,
} from '../src/member_secret_seal.js';
import {
  RemoteBotError,
  remoteBotPort,
  remoteBotRequest,
} from '../src/remote_bot_client.js';
import {
  MEMBER_SECRETS_PATH,
  MEMBER_SECRET_KEY_FILE,
  SYNC_RETRY_MS,
  ensureMemberSecretKey,
  forgetMemberSecretSyncs,
  memberSecretKeyPath,
  prepareMemberSecrets,
  readMemberSecretKey,
  sharedSecrets,
  type HubRequest,
} from '../src/remote_bot_secrets.js';
import { removeSecret, saveSecret } from '../src/secrets.js';
import { defaultSettings, saveSettings } from '../src/settings.js';
import { cleanupServer, scratch, until } from './helpers.js';

const PASSWORD = 'sw1pass-never-shown-to-the-model';
const SERVER = 'http://127.0.0.1:9/mcp';
const port = (home: string | undefined) => ({ home, server: SERVER }) as never;

/** The Hub's routes for the copies of a member (hub/server/bot-sync.ts), in memory: one copy for a name, the last one kept. */
function memoryHub() {
  const copies = new Map<string, SealedSecret>();
  const seen: { method: string; name?: string; body?: unknown }[] = [];
  let failing: Error | undefined;
  let holding: Promise<void> | undefined;
  const request: HubRequest = async (method, path, body) => {
    const name = path.startsWith(MEMBER_SECRETS_PATH + '/')
      ? decodeURIComponent(path.slice(MEMBER_SECRETS_PATH.length + 1))
      : undefined;
    seen.push({
      method,
      ...(name ? { name } : {}),
      ...(body === undefined ? {} : { body }),
    });
    if (failing) throw failing;
    if (method === 'GET') {
      await holding;
      return { secrets: [...copies.values()] };
    }
    if (method === 'PUT') {
      assert.ok(isSealedSecret(body), "a sealed copy in the Hub's shape");
      copies.set(body.name, body);
      return { name: body.name, updated_at: body.updatedAt };
    }
    if (!copies.delete(name!))
      throw new RemoteBotError('not found', { status: 404 });
    return { deleted: true, name };
  };
  return {
    copies,
    seen,
    request,
    fail: (error: Error | undefined) => void (failing = error),
    /** Reading the copies waits for this. */
    hold: (until: Promise<void> | undefined) => void (holding = until),
    /** What was asked of the Hub since the last time, and forgotten. */
    asked: () =>
      seen
        .splice(0)
        .map(({ method, name }) => method + (name ? ' ' + name : '')),
  };
}

const keyOf = (home: string) => readMemberSecretKey(home)!;

test('nothing is sealed, kept or sent for a member who saved nothing', async (t) => {
  forgetMemberSecretSyncs();
  const home = scratch(t, 'rbs-');
  const hub = memoryHub();
  assert.equal(
    await prepareMemberSecrets(port(home), 'send', hub.request),
    undefined,
  );
  assert.deepEqual(hub.asked(), [], 'the Hub was asked nothing');
  assert.equal(readMemberSecretKey(home), undefined, 'no key was made');
});

test("a secret he saved is sealed with a key of this Circle's own and kept on the Hub, and the key is what goes with his call", async (t) => {
  forgetMemberSecretSyncs();
  const home = scratch(t, 'rbs-');
  const hub = memoryHub();
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  saveSecret(home, 'JUMP_PASS', 'jump-word-1');
  const sent = await prepareMemberSecrets(port(home), 'send', hub.request);
  assert.ok(sent, 'the call carries a key');
  const key = keyOf(home);
  assert.deepEqual(decodeMemberSecretKey(sent), key);
  assert.deepEqual(hub.asked(), ['GET', 'PUT DEVICE_PASS', 'PUT JUMP_PASS']);
  assert.deepEqual([...hub.copies.keys()].sort(), ['DEVICE_PASS', 'JUMP_PASS']);
  assert.equal(openMemberSecret(hub.copies.get('DEVICE_PASS')!, key), PASSWORD);
  assert.equal(
    hub.copies.get('JUMP_PASS')!.envelope.kid,
    memberSecretKeyId(key),
  );
  // The key's own file: only he can read it, and the model's file tools refuse it by its name
  assert.match(MEMBER_SECRET_KEY_FILE, /\.secrets\.json$/);
  if (process.platform !== 'win32')
    assert.equal(statSync(memberSecretKeyPath(home)).mode & 0o777, 0o600);
  // Nothing the Hub was given holds a value or the key
  const wire = JSON.stringify([...hub.copies.values()]);
  assert.doesNotMatch(wire, new RegExp(PASSWORD + '|jump-word-1|' + sent));
});

test('the key is made once, kept in his home for good, and is not any secret of his nor derived from one', (t) => {
  const home = scratch(t, 'rbs-');
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  const first = ensureMemberSecretKey(home);
  assert.deepEqual(ensureMemberSecretKey(home), first);
  assert.deepEqual(readMemberSecretKey(home), first);
  assert.doesNotMatch(
    readFileSync(memberSecretKeyPath(home), 'utf8'),
    new RegExp(PASSWORD),
  );
  // A home of another Circle makes another key, even with the same secrets
  const other = scratch(t, 'rbs-');
  saveSecret(other, 'DEVICE_PASS', PASSWORD);
  assert.notDeepEqual(ensureMemberSecretKey(other), first);
  // A file that holds no key is a key that was never made: the next one replaces it
  writeFileSync(
    memberSecretKeyPath(home),
    '{"schema":"bot-member-secret-key@1","key":"short"}',
  );
  assert.equal(readMemberSecretKey(home), undefined);
  assert.equal(readMemberSecretKey(scratch(t, 'rbs-')), undefined);
  assert.equal(ensureMemberSecretKey(home).length, 32);
});

test('what he saved reaches the Hub when he talks to his bot and the store changed since, and a message he sends makes sure', async (t) => {
  forgetMemberSecretSyncs();
  const home = scratch(t, 'rbs-');
  const hub = memoryHub();
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  // How a window learns whether he has a bot at all: nothing of his is sent for one who has none
  await prepareMemberSecrets(port(home), 'discover', hub.request);
  assert.deepEqual(hub.asked(), []);
  await prepareMemberSecrets(port(home), 'history', hub.request);
  assert.deepEqual(hub.asked(), ['GET', 'PUT DEVICE_PASS']);
  // A window asks for a conversation every second: nothing of that goes to the Hub's secret routes while the store is as it was
  for (let poll = 0; poll < 3; poll++)
    await prepareMemberSecrets(port(home), 'history', hub.request);
  assert.deepEqual(hub.asked(), []);
  // A message he sends looks again, and finds the copy as it should be
  await prepareMemberSecrets(port(home), 'send', hub.request);
  assert.deepEqual(hub.asked(), ['GET']);
  // He changes a value: the next call of any kind seals that one again and leaves the other alone
  saveSecret(home, 'JUMP_PASS', 'jump-word-1');
  saveSecret(home, 'DEVICE_PASS', 'a-new-password');
  await prepareMemberSecrets(port(home), 'history', hub.request);
  assert.deepEqual(hub.asked(), ['GET', 'PUT DEVICE_PASS', 'PUT JUMP_PASS']);
  assert.equal(
    openMemberSecret(hub.copies.get('DEVICE_PASS')!, keyOf(home)),
    'a-new-password',
  );
  // He deletes one: its copy is taken away
  removeSecret(home, 'JUMP_PASS');
  await prepareMemberSecrets(port(home), 'history', hub.request);
  assert.deepEqual(hub.asked(), ['GET', 'DELETE JUMP_PASS']);
  assert.deepEqual([...hub.copies.keys()], ['DEVICE_PASS']);
  // He deletes the last: the copy goes, and the key stays for the next secret he saves
  removeSecret(home, 'DEVICE_PASS');
  await prepareMemberSecrets(port(home), 'send', hub.request);
  assert.deepEqual(hub.asked(), ['GET', 'DELETE DEVICE_PASS']);
  assert.equal(hub.copies.size, 0);
  assert.ok(readMemberSecretKey(home));
});

test("a copy the Hub lost is made again with the next message, and the copies of his other computers are not this Circle's to take away", async (t) => {
  forgetMemberSecretSyncs();
  const home = scratch(t, 'rbs-');
  const hub = memoryHub();
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  await prepareMemberSecrets(port(home), 'send', hub.request);
  hub.asked();
  hub.copies.clear();
  await prepareMemberSecrets(port(home), 'send', hub.request);
  assert.deepEqual(hub.asked(), ['GET', 'PUT DEVICE_PASS']);
  // Another computer of his, with a key of its own, keeps a secret this one does not have, and a different value of one it has
  const elsewhere = newMemberSecretKey();
  hub.copies.set(
    'LAB_PASS',
    sealMemberSecret('LAB_PASS', 'from-the-other-computer', elsewhere),
  );
  hub.copies.set(
    'DEVICE_PASS',
    sealMemberSecret('DEVICE_PASS', 'its-own-value', elsewhere),
  );
  await prepareMemberSecrets(port(home), 'send', hub.request);
  assert.deepEqual(
    hub.asked(),
    ['GET', 'PUT DEVICE_PASS'],
    'LAB_PASS was left alone',
  );
  assert.deepEqual([...hub.copies.keys()].sort(), ['DEVICE_PASS', 'LAB_PASS']);
  assert.equal(
    openMemberSecret(hub.copies.get('DEVICE_PASS')!, keyOf(home)),
    PASSWORD,
  );
  assert.equal(
    openMemberSecret(hub.copies.get('LAB_PASS')!, elsewhere),
    'from-the-other-computer',
  );
});

test('only what is in his own store is sealed: not the secret the Hub connection signs in with, and nothing of extensions or providers', async (t) => {
  forgetMemberSecretSyncs();
  const home = scratch(t, 'rbs-');
  const hub = memoryHub();
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  await prepareMemberSecrets(port(home), 'send', hub.request);
  saveSecret(home, 'HUB_TOKEN', 'the-hub-sign-in-token');
  saveSecret(home, 'HUB_ADDRESS_PART', 'the-address-part');
  saveSecret(home, 'OTHER_SERVER_TOKEN', 'another-servers-token');
  // The Hub's own entry names two of them, in a header and in its address, in both ways a reference is written
  const settings = defaultSettings();
  settings.mcpServers = {
    [HUB_SERVER]: {
      type: 'http',
      url: 'http://127.0.0.1:9/mcp?part=${HUB_ADDRESS_PART}',
      headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
    },
    other: {
      type: 'http',
      url: 'http://127.0.0.1:9/other',
      headers: { Authorization: 'Bearer ${secret:OTHER_SERVER_TOKEN}' },
    },
  } as typeof settings.mcpServers;
  saveSettings(settings, home);
  assert.deepEqual(Object.keys(sharedSecrets(home)).sort(), [
    'DEVICE_PASS',
    'OTHER_SERVER_TOKEN',
  ]);
  // Other stores of the home are none of this: an extension's secrets, the credentials of a model
  mkdirSync(join(home, 'extension_secrets'), { recursive: true });
  writeFileSync(
    join(home, 'extension_secrets', 'tool.secrets.json'),
    JSON.stringify({ secrets: { TOOL_TOKEN: 'an-extension-token' } }),
  );
  writeFileSync(
    join(home, 'credentials.json'),
    JSON.stringify({ api_key: 'a-model-key' }),
  );
  await prepareMemberSecrets(port(home), 'history', hub.request);
  const wire = JSON.stringify([...hub.copies.values()]);
  assert.deepEqual([...hub.copies.keys()].sort(), [
    'DEVICE_PASS',
    'OTHER_SERVER_TOKEN',
  ]);
  for (const kept of ['HUB_TOKEN', 'HUB_ADDRESS_PART', 'TOOL_TOKEN'])
    assert.ok(!wire.includes(kept), kept);
  // One sealed before the connection named it is taken away once it does
  const early = memoryHub();
  const later = scratch(t, 'rbs-');
  saveSecret(later, 'HUB_TOKEN', 'the-hub-sign-in-token');
  forgetMemberSecretSyncs();
  await prepareMemberSecrets(port(later), 'send', early.request);
  assert.deepEqual([...early.copies.keys()], ['HUB_TOKEN']);
  saveSettings(settings, later);
  await prepareMemberSecrets(port(later), 'history', early.request);
  assert.deepEqual(
    [...early.copies.keys()],
    [],
    "the sign-in is no secret of his bot's",
  );
});

test('a try that fails costs the call nothing, a poll does not try again for a while, and a message he sends does', async (t) => {
  forgetMemberSecretSyncs();
  const home = scratch(t, 'rbs-');
  const hub = memoryHub();
  let at = 1_000_000;
  const options = { now: () => at };
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  hub.fail(new Error('the Hub is not reachable: ' + PASSWORD));
  const sent = await prepareMemberSecrets(
    port(home),
    'history',
    hub.request,
    options,
  );
  assert.ok(sent, 'the call goes on with the key');
  assert.deepEqual(hub.asked(), ['GET']);
  at += SYNC_RETRY_MS - 1;
  await prepareMemberSecrets(port(home), 'history', hub.request, options);
  assert.deepEqual(hub.asked(), [], 'a poll waits');
  // A message he sends is the one that needs the copies: it tries at once, and the Hub is back
  hub.fail(undefined);
  await prepareMemberSecrets(port(home), 'send', hub.request, options);
  assert.deepEqual(hub.asked(), ['GET', 'PUT DEVICE_PASS']);
  // After the time a poll tries again where it failed
  hub.fail(new Error('down'));
  saveSecret(home, 'JUMP_PASS', 'jump-word-1');
  await prepareMemberSecrets(port(home), 'history', hub.request, options);
  hub.asked();
  at += SYNC_RETRY_MS;
  hub.fail(undefined);
  await prepareMemberSecrets(port(home), 'history', hub.request, options);
  assert.deepEqual(hub.asked(), ['GET', 'PUT JUMP_PASS']);
});

test('a message he sends waits for a try that began before he changed a secret, and the copies match what he saved when it goes', async (t) => {
  forgetMemberSecretSyncs();
  const home = scratch(t, 'rbs-');
  const hub = memoryHub();
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  let release!: () => void;
  hub.hold(new Promise<void>((resolve) => (release = resolve)));
  // A poll makes the copies match, and waits on the Hub; he changes the secret meanwhile, and sends his message
  const poll = prepareMemberSecrets(port(home), 'history', hub.request);
  await until(() => hub.seen.length > 0, {
    timeout: 5000,
    label: 'the try to reach the Hub',
  });
  saveSecret(home, 'DEVICE_PASS', 'a-new-password');
  const message = prepareMemberSecrets(port(home), 'send', hub.request);
  release();
  await Promise.all([poll, message]);
  assert.equal(
    openMemberSecret(hub.copies.get('DEVICE_PASS')!, keyOf(home)),
    'a-new-password',
    'the Hub holds what he saved last, not what the try that was under way read',
  );
});

test('calls that come together make the copies match once, and a connection that is not of a Circle home sends nothing', async (t) => {
  forgetMemberSecretSyncs();
  const home = scratch(t, 'rbs-');
  const hub = memoryHub();
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  const keys = await Promise.all([
    prepareMemberSecrets(port(home), 'send', hub.request),
    prepareMemberSecrets(port(home), 'send', hub.request),
    prepareMemberSecrets(port(home), 'history', hub.request),
  ]);
  assert.deepEqual(hub.asked(), ['GET', 'PUT DEVICE_PASS']);
  assert.equal(new Set(keys).size, 1);
  assert.equal(
    await prepareMemberSecrets(port(undefined), 'send', hub.request),
    undefined,
  );
  assert.deepEqual(hub.asked(), []);
});

/** The Hub as far as this Circle sees it: the chat door, and the routes of the copies, over HTTP on loopback. */
async function hubOverHttp(t: test.TestContext) {
  const copies = new Map<string, SealedSecret>();
  const requests: {
    method: string;
    path: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const path = request.url ?? '';
    requests.push({
      method: request.method ?? '',
      path,
      headers: request.headers,
      body,
    });
    const send = (status: number, value: unknown) =>
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(value));
    if (request.headers.authorization !== 'Bearer member-token')
      return send(401, { code: 'BOT_UNAUTHENTICATED', message: 'sign in' });
    if (path === '/api/bot/v1')
      return send(200, {
        id: 'bot',
        current: 'conversation',
        version: '1.0.0',
        conversations: [],
      });
    if (path.startsWith(MEMBER_SECRETS_PATH)) {
      const name = decodeURIComponent(
        path.slice(MEMBER_SECRETS_PATH.length + 1),
      );
      if (request.method === 'GET')
        return send(200, { secrets: [...copies.values()] });
      if (request.method === 'PUT') {
        const copy = JSON.parse(body) as SealedSecret;
        if (!isSealedSecret(copy) || copy.name !== name)
          return send(400, { code: 'BOT_INVALID_REQUEST', message: 'no' });
        copies.set(name, copy);
        return send(200, { name, updated_at: copy.updatedAt });
      }
      if (request.method === 'DELETE')
        return copies.delete(name)
          ? send(200, { deleted: true, name })
          : send(404, { code: 'BOT_NOT_FOUND', message: 'none' });
    }
    return send(404, {});
  });
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { origin, copies, requests };
}

/** A Circle home signed in to a Hub with a token of its own, as the desktop and the terminal are. */
function circleOf(t: test.TestContext, origin: string): string {
  const home = scratch(t, 'rbs-');
  const settings = defaultSettings();
  settings.mcpServers = {
    [HUB_SERVER]: {
      type: 'http',
      url: origin + '/mcp',
      headers: { Authorization: 'Bearer member-token' },
    },
  } as typeof settings.mcpServers;
  saveSettings(settings, home);
  return home;
}

test('every call of his Circle to his bot carries the key in a header, and no other call of it does', async (t) => {
  forgetMemberSecretSyncs();
  const hub = await hubOverHttp(t);
  const home = circleOf(t, hub.origin);
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  const connection = remoteBotPort(home);
  assert.equal(
    connection.home,
    home,
    'the connection knows the Circle it was made from',
  );
  const asked = (action: string, extra: object = {}) =>
    remoteBotRequest(connection, {
      action,
      binding: connection.binding,
      ...extra,
    });
  // The first call of a window learns whether he has a bot: nothing of his secrets is made or sent for it
  const { current } = (await asked('discover')) as unknown as {
    current: string;
  };
  await asked('history', { conversation: current, after: 0 });
  await asked('send', {
    conversation: current,
    request: crypto.randomUUID(),
    text: 'sign in to the device',
  });
  await asked('list');
  await asked('discover');
  const key = readMemberSecretKey(home)!;
  const chats = hub.requests.filter((one) => one.path === '/api/bot/v1');
  assert.equal(chats.length, 5);
  assert.equal(
    MEMBER_SECRET_KEY_HEADER in chats[0]!.headers,
    false,
    'no key existed yet',
  );
  for (const call of chats.slice(1))
    assert.deepEqual(
      decodeMemberSecretKey(call.headers[MEMBER_SECRET_KEY_HEADER]),
      key,
      call.body,
    );
  // The routes of the copies are asked in his own name, and the key goes nowhere with them
  const routes = hub.requests.filter((one) =>
    one.path.startsWith(MEMBER_SECRETS_PATH),
  );
  assert.ok(routes.length >= 2);
  for (const call of routes)
    assert.equal(MEMBER_SECRET_KEY_HEADER in call.headers, false, call.method);
  // Nothing sent anywhere holds a value, and only the header holds the key
  const everything = JSON.stringify(
    hub.requests.map(({ path, body }) => ({ path, body })),
  );
  assert.ok(!everything.includes(PASSWORD));
  assert.ok(
    !everything.includes(
      readFileSync(memberSecretKeyPath(home), 'utf8').match(
        /"key": "([^"]+)"/,
      )![1]!,
    ),
  );
  assert.equal(openMemberSecret(hub.copies.get('DEVICE_PASS')!, key), PASSWORD);
});

test('a Circle with nothing saved sends no key, and the call goes as it always did', async (t) => {
  forgetMemberSecretSyncs();
  const hub = await hubOverHttp(t);
  const home = circleOf(t, hub.origin);
  const connection = remoteBotPort(home);
  await remoteBotRequest(connection, { action: 'discover' });
  assert.deepEqual(
    hub.requests.map((one) => one.path),
    ['/api/bot/v1'],
  );
  assert.equal(MEMBER_SECRET_KEY_HEADER in hub.requests[0]!.headers, false);
  assert.equal(readMemberSecretKey(home), undefined);
});
