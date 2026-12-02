import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandEcho, commandHistory } from '../src/tui/command_echo.js';

const VALUE = 'synthetic-value-0123456789';

test('whatever follows the name of a secret is in neither the conversation nor the input history', () => {
  for (const [typed, echo, history] of [
    // After the sign
    [`/secrets API_KEY=${VALUE}`, '/secrets API_KEY=…', '/secrets API_KEY'],
    [`/secrets API_KEY = ${VALUE}`, '/secrets API_KEY=…', '/secrets API_KEY'],
    [
      `/SECRETS api_key=${VALUE} and more`,
      '/SECRETS api_key=…',
      '/SECRETS api_key',
    ],
    [`/secrets API_KEY=\n${VALUE}`, '/secrets API_KEY=…', '/secrets API_KEY'],
    [`/secrets   API_KEY==${VALUE}`, '/secrets API_KEY=…', '/secrets API_KEY'],
    // After a space, which the command refuses as well
    [`/secrets API_KEY ${VALUE}`, '/secrets API_KEY …', '/secrets API_KEY'],
    [`/secrets A B=${VALUE}`, '/secrets A …', '/secrets A'],
    // A space after the slash runs the command too
    [`/ secrets API_KEY=${VALUE}`, '/ secrets API_KEY=…', '/ secrets API_KEY'],
    // A word that is no name may be the value itself
    [`/secrets ${VALUE}`, '/secrets …', '/secrets'],
    [`/secrets =${VALUE}`, '/secrets …', '/secrets'],
    [`/secrets\t${VALUE}=x`, '/secrets …', '/secrets'],
  ] as const) {
    assert.equal(commandEcho(typed), echo, typed);
    assert.equal(commandHistory(typed), history, typed);
  }
  // A name alone opens the masked card, and a name with nothing after the sign takes the secret away: both as typed
  for (const typed of [
    '/secrets',
    '/secrets API_KEY',
    '/secrets api_key',
    '/secrets API_KEY=',
    '/secrets API_KEY = ',
    '/ secrets API_KEY',
  ]) {
    assert.equal(commandEcho(typed), typed);
    assert.equal(commandHistory(typed), typed);
  }
});

test('the body of a proposal to memory or knowledge is in neither', () => {
  const body = `A long note.\n\nWith ${VALUE} in it.`;
  for (const head of [
    '/memory write',
    '/memory edit',
    '/knowledge edit',
    '/MEMORY WRITE',
    '/ knowledge  edit',
  ]) {
    assert.equal(commandEcho(`${head} ${body}`), `${head} …`);
    assert.equal(commandEcho(`${head}\n${body}`), `${head} …`);
    assert.equal(commandHistory(`${head} ${body}`), undefined);
    // Without a body there is nothing to leave out of the conversation
    assert.equal(commandEcho(head), head);
    assert.equal(commandEcho(head + '  '), head + '  ');
  }
});

test('any other command is kept as it was typed', () => {
  for (const typed of [
    '/plan on',
    '/variables REGION=eu-west-1',
    '/memory',
    '/memory writer notes',
    '/memory editing notes',
    '/knowledge search secrets=1',
    '/knowledge editor',
    '/hub https://hub.example',
    '/secretsmanager A=b',
    '/secrets-old A=b',
  ]) {
    assert.equal(commandEcho(typed), typed);
    assert.equal(commandHistory(typed), typed);
  }
});
