// What the bot host asks a member to approve is written in English with fixed words around the tool's name, the command and the names
// of secrets and devices, and read back by the clients that show it in the member's own language. The sentences the host writes
// and the reader are one module (src/remote_bot_approval.ts): every sentence the host can write is read back whole, and nothing the
// model wrote is read as the host's words in the place of its own.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hostKeySummary,
  mcpEntrySummary,
  parseApprovalSummary,
  secretHostSummary,
  secretsSentence,
} from '../src/remote_bot_approval.js';
import { approvalSummary } from '../src/remote_bot_runtime.js';

test("every sentence the host writes is read back with the words that are the member's and the model's kept exactly as they were", () => {
  const run = approvalSummary({
    id: 'c1',
    name: 'execute',
    args: { command: 'printf %s %JUMP_PW% > out.txt', description: 'save it' },
    secrets_used: ['JUMP_PW'],
  });
  assert.equal(
    run,
    'run printf %s %JUMP_PW% > out.txt (save it); puts your saved secret JUMP_PW in, and asks every time',
  );
  assert.deepEqual(parseApprovalSummary('execute', run), {
    kind: 'run',
    text: 'printf %s %JUMP_PW% > out.txt (save it)',
    secrets: { names: ['JUMP_PW'], more: 0 },
  });
  assert.deepEqual(
    parseApprovalSummary(
      'execute',
      approvalSummary({ id: 'c2', name: 'execute', args: { command: 'ls' } }),
    ),
    { kind: 'run', text: 'ls' },
  );
  // A call of another tool has no fixed word of its own, and a card that puts secrets in says so after it
  const call = approvalSummary({
    id: 'c3',
    name: 'mcp__own__send',
    args: { text: 'pw=%JUMP_PW%' },
    secrets_used: ['JUMP_PW', 'OTHER_PW'],
  });
  assert.deepEqual(parseApprovalSummary('mcp__own__send', call), {
    kind: 'call',
    text: 'send (own) {"text":"pw=%JUMP_PW%"}',
    secrets: { names: ['JUMP_PW', 'OTHER_PW'], more: 0 },
  });
  assert.equal(
    parseApprovalSummary(
      'mcp__own__send',
      approvalSummary({ id: 'c4', name: 'mcp__own__send', args: {} }),
    ),
    undefined,
    'nothing of the host is in it',
  );
  // More secrets than a card names
  const many = Array.from({ length: 11 }, (_, i) => 'SECRET_' + i);
  assert.deepEqual(
    parseApprovalSummary('execute', 'run ls' + secretsSentence(many)),
    {
      kind: 'run',
      text: 'ls',
      secrets: { names: many.slice(0, 8), more: 3 },
    },
  );
  assert.deepEqual(
    parseApprovalSummary(
      'terminal_connect',
      hostKeySummary('ssh-ed25519', 'SHA256:ab+/cd', '192.0.2.10:22'),
    ),
    {
      kind: 'host_key',
      keyType: 'ssh-ed25519',
      fingerprint: 'SHA256:ab+/cd',
      host: '192.0.2.10:22',
    },
  );
  assert.deepEqual(
    parseApprovalSummary(
      'terminal_connect',
      hostKeySummary('', 'SHA256:ab+/cd', '192.0.2.10:22'),
    ),
    {
      kind: 'host_key',
      keyType: '',
      fingerprint: 'SHA256:ab+/cd',
      host: '192.0.2.10:22',
    },
  );
  assert.deepEqual(
    parseApprovalSummary(
      'terminal_send',
      secretHostSummary(['DEVICE_PASS'], '192.0.2.20:23'),
    ),
    { kind: 'secret_host', names: ['DEVICE_PASS'], host: '192.0.2.20:23' },
  );
  assert.deepEqual(
    parseApprovalSummary(
      'terminal_send',
      secretHostSummary(['A_PW', 'B_PW'], '[2001:db8::1]:23'),
    ),
    { kind: 'secret_host', names: ['A_PW', 'B_PW'], host: '[2001:db8::1]:23' },
  );
  const entry = mcpEntrySummary('docs "server"; v2', {
    type: 'http',
    url: 'https://192.0.2.30/mcp',
    headers: { Authorization: 'Bearer ${secret:JUMP_PW}' },
    headersHelper: 'helper.sh\n--team lab',
  });
  assert.equal(entry.includes('\n'), false, 'one line');
  assert.deepEqual(parseApprovalSummary('mcp_connect', entry), {
    kind: 'mcp_entry',
    name: 'docs "server"; v2',
    verb: 'reach',
    details:
      'https://192.0.2.30/mcp [headers Authorization: Bearer ${secret:JUMP_PW}] [headersHelper helper.sh --team lab]',
  });
  assert.equal(
    (
      parseApprovalSummary(
        'mcp_connect',
        mcpEntrySummary('tools', { command: 'npx', args: ['-y', 'pkg@1'] }),
      ) as { verb: string }
    ).verb,
    'run',
  );
});

test("what is read as the host's words is read by the tool the question is for: a command that looks like one of the sentences stays a command", () => {
  // The model writes the command, and a command can say anything
  const fake = secretHostSummary(['DEVICE_PASS'], '192.0.2.20:23');
  const command = approvalSummary({
    id: 'c1',
    name: 'execute',
    args: { command: fake },
  });
  assert.deepEqual(parseApprovalSummary('execute', command), {
    kind: 'run',
    text: fake,
  });
  assert.equal(parseApprovalSummary('execute', fake), undefined);
  for (const [tool, summary] of [
    ['terminal_send', mcpEntrySummary('x', { url: 'https://192.0.2.1' })],
    ['mcp_connect', fake],
    ['terminal_connect', fake],
    ['read_file', hostKeySummary('t', 'f', 'h')],
  ] as const)
    assert.equal(parseApprovalSummary(tool, summary), undefined, tool);
  // A sentence of the host's inside a command, not at its end, is part of the command
  const inside = approvalSummary({
    id: 'c2',
    name: 'execute',
    args: {
      command:
        'echo "; puts your saved secret FAKE in, and asks every time" > x',
    },
    secrets_used: ['REAL_PW'],
  });
  assert.deepEqual(parseApprovalSummary('execute', inside), {
    kind: 'run',
    text: 'echo "; puts your saved secret FAKE in, and asks every time" > x',
    secrets: { names: ['REAL_PW'], more: 0 },
  });
  // Words an older host wrote are not the host's words as far as the reader knows
  assert.equal(
    parseApprovalSummary('terminal_connect', 'trust the key'),
    undefined,
  );
});
