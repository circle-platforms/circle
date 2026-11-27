import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { ENV_PRECHECK_SCHEMA } from '../src/env_precheck.js';
import { FOREIGN_ACTIVITY_SCHEMA } from '../src/foreign_activity.js';
import {
  ONBOARDING_CHECKPOINT_SCHEMA,
  loadOnboardingCheckpoint,
} from '../src/onboarding_checkpoint.js';
import { onboardingTools } from '../src/onboarding_tools.js';
import { saveSecret } from '../src/secrets.js';
import { defaultSettings, saveSettings, trustFolder } from '../src/settings.js';
import { saveProfiles } from '../src/terminal/profiles.js';
import type { TerminalPort } from '../src/terminal/tools.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import { emptyUsage, type ToolCall } from '../src/types.js';
import { cleanup, scratch } from './helpers.js';

const SECRET_VAL = 'top-secret-jump-password';

test('onboardingTools wire env_precheck, env_residual_cleanup, foreign_activity_scan, and onboarding_checkpoint into AgentRuntime and SessionApp', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  saveSecret(home, 'JUMP_PASS', SECRET_VAL);
  saveProfiles(join(home, 'terminal-sessions.json'), [
    {
      name: 'jump-host',
      transport: 'ssh',
      host: '192.0.2.50',
      port: 22,
      user: 'operator',
      passwordSecret: 'JUMP_PASS',
      cols: 80,
      rows: 24,
    },
    {
      name: 'dut-1',
      transport: 'ssh',
      host: '192.0.2.101',
      port: 22,
      user: 'operator',
      passwordSecret: 'JUMP_PASS',
      cols: 80,
      rows: 24,
    },
  ]);

  const terminalSent: string[] = [];
  const terminalPort: TerminalPort = {
    async request(_sessionId, action, args) {
      if (action === 'send') {
        const cmd = String(args.text ?? '');
        terminalSent.push(cmd);
        if (cmd.startsWith('ps ')) {
          return {
            text: `4201 alice python3 python3 runner.py --pass=${SECRET_VAL}`,
          };
        }
        return { text: 'ok' };
      }
      return { text: 'ok' };
    },
  };

  const tools = onboardingTools({
    home: () => home,
    secrets: () => ({ JUMP_PASS: SECRET_VAL }),
    terminal: terminalPort,
  });
  const byName = Object.fromEntries(tools.map((item) => [item.name, item]));
  assert.deepEqual(Object.keys(byName).sort(), [
    'env_precheck',
    'env_residual_cleanup',
    'foreign_activity_scan',
    'onboarding_checkpoint',
  ]);
  assert.equal(byName.env_precheck!.effect, 'read');
  assert.equal(byName.env_residual_cleanup!.personApproval, true);
  assert.equal(
    byName.foreign_activity_scan!.callEffect?.({ confirmed: true }, []),
    'write',
  );
  assert.equal(
    byName.foreign_activity_scan!.callEffect?.({ confirmed: false }, []),
    'read',
  );

  // 1. Read-only env_precheck aggregates profiles without leaking secrets and never cleans residuals.
  const precheckRaw = await byName.env_precheck!.run(
    {
      bed_id: 'bed-wired',
      devices: [{ name: 'dut-1' }, { name: 'dut-missing' }],
      residuals: [{ device: 'dut-1', known_ledger_items: ['acl 3001'] }],
    },
    { sessionId: 's1', signal: new AbortController().signal },
  );
  assert.equal(precheckRaw.includes(SECRET_VAL), false);
  const precheckParsed = JSON.parse(precheckRaw) as {
    summary: string;
    report: {
      schema: string;
      ready: boolean;
      residual_cleanup: { detected: boolean; user_confirmed: boolean };
    };
  };
  assert.equal(precheckParsed.report.schema, ENV_PRECHECK_SCHEMA);
  assert.equal(precheckParsed.report.ready, false);
  assert.equal(precheckParsed.report.residual_cleanup.detected, true);
  assert.equal(precheckParsed.report.residual_cleanup.user_confirmed, false);
  assert.equal(terminalSent.length, 0);

  // 2. Unconfirmed residual cleanup refuses without sending device commands.
  await assert.rejects(
    byName.env_residual_cleanup!.run(
      {
        bed_id: 'bed-wired',
        residuals: [{ device: 'dut-1', known_ledger_items: ['acl 3001'] }],
        confirmed: false,
        terminal_session: 't1',
        cleanup_commands: ['undo acl 3001'],
      },
      { sessionId: 's1', signal: new AbortController().signal },
    ),
    /ENV_PRECHECK_CLEANUP_UNCONFIRMED/,
  );
  assert.equal(terminalSent.length, 0);

  // 3. Read-only foreign_activity_scan probes terminal session, redacts secret, and persists unconfirmed checkpoint.
  const scanRaw = await byName.foreign_activity_scan!.run(
    {
      endpoint: '192.0.2.50:22',
      terminal_session: 't1',
      probes: ['ps -eo pid=,user=,comm=,args='],
    },
    { sessionId: 's1', signal: new AbortController().signal },
  );
  assert.equal(scanRaw.includes(SECRET_VAL), false);
  const scanParsed = JSON.parse(scanRaw) as {
    report: { schema: string; detected: boolean; disclosure_zh: string };
    gate: { proceed: boolean; requires_confirmation: boolean };
  };
  assert.equal(scanParsed.report.schema, FOREIGN_ACTIVITY_SCHEMA);
  assert.equal(scanParsed.report.detected, true);
  assert.equal(scanParsed.gate.proceed, false);
  assert.match(scanParsed.report.disclosure_zh, /%JUMP_PASS%/);

  // 4. onboarding_checkpoint persists and reloads onboarding-checkpoint@1 across sessions.
  const chkRaw = await byName.onboarding_checkpoint!.run(
    {
      action: 'record_device',
      bed_endpoint: '192.0.2.50:22',
      device: 'dut-1',
      status: 'reachable',
      target: '192.0.2.101:22',
    },
    { sessionId: 's1', signal: new AbortController().signal },
  );
  const chkParsed = JSON.parse(chkRaw) as {
    contract: { schema: string; checkpoint_id: string };
  };
  assert.equal(chkParsed.contract.schema, ONBOARDING_CHECKPOINT_SCHEMA);
  assert.ok(loadOnboardingCheckpoint('192.0.2.50:22', home));

  // 5. SessionApp exposes all 4 tools in active session runtime and enforces ASK_FORCED + /terminals subcommands.
  const settings = trustFolder(defaultSettings(), workspace);
  const asked: string[] = [];
  const replies = [
    {
      message: {
        id: 'call-chk',
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          {
            id: 'c1',
            name: 'env_residual_cleanup',
            args: {
              bed_id: 'bed-wired',
              residuals: [
                { device: 'dut-1', known_ledger_items: ['acl 3001'] },
              ],
              confirmed: true,
            },
          },
          {
            id: 'c2',
            name: 'foreign_activity_scan',
            args: { endpoint: '192.0.2.50:22', confirmed: true },
          },
        ],
      },
      usage: emptyUsage(),
    },
    {
      message: { id: 'done', role: 'assistant' as const, content: 'done' },
      usage: emptyUsage(),
    },
  ];
  const app = new SessionApp(workspace, home, settings);
  const ui = app as unknown as {
    screen: { render: () => void };
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: ReturnType<typeof setTimeout>;
    input: { close: () => void };
    views: Map<string, { interactions: { close: () => void } }>;
    sessions?: { close: () => Promise<void> };
    browsers: Map<string, { close: () => Promise<void> }>;
  };
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings,
    model: new ScriptedModel(replies),
    headless: false,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await (ui.sessions?.close() ?? app.runtime?.close());
    await Promise.all([...ui.browsers.values()].map((b) => b.close()));
  });

  const runtime = app.runtime!;
  runtime.setMode('auto');
  assert.ok(
    [
      'env_precheck',
      'env_residual_cleanup',
      'foreign_activity_scan',
      'onboarding_checkpoint',
    ].every((name) => runtime.harness.tools.some((tool) => tool.name === name)),
  );
  runtime.harness.options.approve = async (call: ToolCall) => {
    asked.push(call.name);
    return 'reject';
  };
  await runtime.harness.run('cleanup and mark confirmed');
  assert.deepEqual(asked, ['env_residual_cleanup', 'foreign_activity_scan']);

  // /terminals precheck & /terminals checkpoint invoke the wired modules.
  await app.submit('/terminals precheck bed-wired');
  await app.submit('/terminals checkpoint 192.0.2.50:22');
  const joined = app.state.notices.join('\n');
  assert.match(joined, /环境预检查（bed-wired）/);
  assert.match(joined, /192\.0\.2\.50:22/);
});
