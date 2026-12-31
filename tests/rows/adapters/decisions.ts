// Replay adapter for runtime, workbench, and i18n parity decisions.
// All apps/desktop and apps/workbench imports are dynamic so root tsc (NodeNext)
// never parses extensionless bundler-mode imports inside apps/.
import { execFile } from 'node:child_process';
import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { deserialize } from 'node:v8';
import { promisify } from 'node:util';
import stripAnsi from 'strip-ansi';
import { browserPage } from '../../../src/browser/page.js';
import { CheckpointStore } from '../../../src/checkpoint_store.js';
import { CompactionEngine } from '../../../src/compaction_engine.js';
import * as compactionMessage from '../../../src/compaction_message.js';
import {
  assertAutoFixBindings,
  BUILTIN_PRECHECK_ITEMS,
  formatEnvPrecheckReport,
  loadPrecheckChecklist,
  parsePrecheckChecklist,
  residualItemLine,
  runEnvPrecheck,
  type PrecheckChecklist,
} from '../../../src/env_precheck.js';
import { register as registerHub } from '../../../src/extensions/hub/extension.js';
import type { CommandContext, ExtensionAPI } from '../../../src/extensions.js';
import {
  foreignActivityScan,
  gateForeignActivity,
} from '../../../src/foreign_activity.js';
import { HeadlessProgress } from '../../../src/headless.js';
import { HubLoginError, loginToHub } from '../../../src/hub_connection.js';
import {
  buildPalette,
  DEFAULT_DARK,
  setPalette,
} from '../../../src/ink/theme.js';
import * as instructionDemand from '../../../src/instruction_demand.js';
import * as instructionFiles from '../../../src/instruction_files.js';
import {
  closeRun,
  discardOutput,
  endedRuns,
  KEY_FOLDER,
  openRun,
  OUTPUT_FOLDER,
  SCRATCH_FOLDER,
} from '../../../src/job_output.js';
import * as jobWake from '../../../src/job_wake.js';
import { JobRegistry } from '../../../src/jobs.js';
import { computeObjectDigest } from '../../../src/knowledge/canonical.js';
import { KnowledgeConnection } from '../../../src/knowledge/connection.js';
import { validateLocalSyncObject } from '../../../src/knowledge/local-objects.js';
import { KnowledgeService } from '../../../src/knowledge/service.js';
import * as sessionMemory from '../../../src/knowledge/session-memory.js';
import { KnowledgeStore } from '../../../src/knowledge/store.js';
import { KnowledgeSync } from '../../../src/knowledge/sync.js';
import { operationDigest, SyncHttp } from '../../../src/knowledge/sync-http.js';
import { McpManager } from '../../../src/mcp_loader.js';
import { readCapped } from '../../../src/memory_sources.js';
import { addMemory, memoryState } from '../../../src/memory_write.js';
import { pruneMessages } from '../../../src/middleware/tool_result_prune.js';
import { GatewayModel } from '../../../src/model.js';
import {
  friendlyModelError,
  modelErrorFolded,
} from '../../../src/model_error.js';
import {
  onboardingTools,
  runOnboardingPrecheck,
} from '../../../src/onboarding_tools.js';
import {
  classifyDeviceLine,
  classifyShellLine,
  parseReads,
  readableItemsFromChecklist,
  takeReadings,
} from '../../../src/precheck_reads.js';
import { priceCall } from '../../../src/pricing.js';
import { pricedPerCall } from '../../../src/protocols.js';
import { RemoteBot } from '../../../src/remote_bot.js';
import { defaultRunOptions } from '../../../src/run_options.js';
import { AgentRuntime } from '../../../src/runtime.js';
import { Sandbox } from '../../../src/sandbox.js';
import { saveSecret, secretRedactor } from '../../../src/secrets.js';
import {
  fallbackDiscovery,
  parseDiscovery,
  SYNC_ITEM_KINDS,
  syncedItemKinds,
} from '../../../src/server_resolution.js';
import { SessionAutomation } from '../../../src/session_automation.js';
import type { SessionGoal } from '../../../src/session_goal.js';
import {
  flushPendingDeletes,
  loadPendingDeletes,
  pendingDeletesPath,
  readPendingDeletes,
  removePendingDelete,
  savePendingDelete,
} from '../../../src/session_manager.js';
import { defaultSettings, saveCredentials } from '../../../src/settings.js';
import { TrustedHostKeys } from '../../../src/terminal/hostkeys.js';
import type { TerminalProfile } from '../../../src/terminal/profiles.js';
import type { TerminalPort } from '../../../src/terminal/tools.js';
import { ScriptedModel } from '../../../src/testing.js';
import { texToText } from '../../../src/tex_text.js';
import { buildTools } from '../../../src/tools.js';
import { detailRows } from '../../../src/tui/agent_rows.js';
import { structuredMemoryCommand } from '../../../src/tui/knowledge_commands.js';
import { transcriptRows, type ScreenState } from '../../../src/tui/render.js';
import { SessionApp } from '../../../src/tui/session_app.js';
import type { CommandHost } from '../../../src/tui/slash_handlers.js';
import { turnUsageRow } from '../../../src/tui/status_rows.js';
import { reasoningSummary, thinkingRows } from '../../../src/tui/tool_rows.js';
import type {
  ChatModel,
  Message,
  ModelRequest,
  ModelResponse,
} from '../../../src/types.js';
import { emptyUsage } from '../../../src/types.js';
import { workflowOutputPreview } from '../../../src/workflow_command.js';
import { prepareWorkflowScript } from '../../../src/workflow_script.js';
import { workflowCommandEnv, WorkflowRun } from '../../../src/workflows.js';
import { FakeSyncServer } from '../../fixtures/knowledge-sync/fake-server.js';
import type { Row } from '../../rows.test.js';

type AnyRecord = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMod = Record<string, any>;

const DAY = 86_400_000;
const HAN = /\p{Script=Han}/u;

const load = (repo: string, rel: string): Promise<AnyMod> =>
  import(pathToFileURL(join(repo, rel)).href) as Promise<AnyMod>;

const execFileAsync = promisify(execFile);
const permissionsHold =
  process.platform !== 'win32' && process.getuid?.() !== 0;

async function withTempDir<T>(
  prefix: string,
  run: (dir: string) => T | Promise<T>,
  opts: { real?: boolean } = {},
): Promise<T> {
  const raw = mkdtempSync(join(tmpdir(), prefix));
  const dir = opts.real ? realpathSync.native(raw) : raw;
  try {
    return await run(dir);
  } finally {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 25,
    });
  }
}

async function withHttpServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse, body: AnyRecord) => void,
  run: (url: string) => Promise<T>,
): Promise<T> {
  const instance = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    handler(req, res, raw ? (JSON.parse(raw) as AnyRecord) : {});
  });
  await new Promise<void>((resolve) =>
    instance.listen(0, '127.0.0.1', resolve),
  );
  try {
    const addr = instance.address();
    if (!addr || typeof addr !== 'object')
      throw new Error('HTTP server did not bind a port');
    return await run(`http://127.0.0.1:${addr.port}`);
  } finally {
    instance.closeAllConnections();
    await new Promise<void>((resolve) => instance.close(() => resolve()));
  }
}

async function withFixture<T>(
  repo: string,
  options: { native?: boolean },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (fixture: any) => Promise<T>,
): Promise<T> {
  const cleanups: Array<() => unknown> = [];
  const shim = {
    after(fn: () => unknown) {
      cleanups.push(fn);
    },
  };
  const mod = await load(
    repo,
    'apps/desktop/test/helpers/command-terminal-controller-fixture.ts',
  );
  const fixture = await mod.createCommandTerminalControllerFixture(
    shim,
    options,
  );
  try {
    return await run(fixture);
  } finally {
    for (const fn of cleanups.reverse()) await fn();
  }
}

function sendSse(res: ServerResponse, events: AnyRecord[]): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const event of events)
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

function gatewayModel(
  home: string,
  protocol: 'responses' | 'anthropic' | 'openai',
  baseUrl: string,
  model: string,
) {
  const settings = defaultSettings();
  settings.auth = {
    protocol,
    base_url: baseUrl,
    model,
    api_key_ref: 'api_key',
  };
  saveCredentials({ api_key: 'sk-test' }, home);
  return new GatewayModel(settings, home);
}

function baseRequest(messages: Message[]): ModelRequest {
  return {
    system: 'You are a test model.',
    messages,
    tools: [],
    signal: new AbortController().signal,
    token: () => {},
  };
}

function unsealLedgerValue(raw: string, key: Buffer): unknown {
  const bytes = Buffer.from(raw, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const plain = Buffer.concat([
    decipher.update(bytes.subarray(28)),
    decipher.final(),
  ]).toString('utf8');
  if (!plain.startsWith('v8:')) throw new Error('unexpected ledger encoding');
  return deserialize(Buffer.from(plain.slice(3), 'base64'));
}

const SAMPLE_PROFILES: TerminalProfile[] = [
  {
    name: 'jump-host',
    transport: 'ssh',
    host: '127.0.0.10',
    port: 22,
    user: 'tester',
    passwordSecret: 'JH_PASS',
    cols: 80,
    rows: 24,
  },
  {
    name: 'dut-1',
    transport: 'ssh',
    host: '127.0.0.20',
    port: 22,
    user: 'admin',
    passwordSecret: 'DUT_PASS',
    cols: 80,
    rows: 24,
  },
];

const SAMPLE_CHECKLIST: PrecheckChecklist = {
  version: 'sample-pack-v1',
  default_layer: 'sample_gate',
  layers: {
    sample_gate: [
      'sample_mirror',
      'sample_status',
      'sample_device_view',
      'residual_config',
    ],
    light_gate: ['residual_config'],
  },
  items: {
    sample_mirror: {
      key: 'sample_mirror',
      name: 'Sample mirror check',
      owner_component: 'automation_platform',
      read_scope: 'jump_host',
      remediation_kind: 'auto_fix',
      auto_fix: {
        action_id: 'resync_sample_mirror',
        target: 'sample-pack',
        summary: 'Resync sample mirror directory from pack source',
      },
      what: 'sample mirror directory on the jump host',
      read_hint: 'e.g. ls /opt/sample',
    },
    sample_status: {
      key: 'sample_status',
      name: 'Sample status check',
      owner_component: 'knowledge_flow',
      read_scope: 'jump_host',
      remediation_kind: 'human_action',
      what: 'sample status file on the jump host',
    },
    sample_device_view: {
      key: 'sample_device_view',
      name: 'Sample device view',
      owner_component: 'automation_platform',
      read_scope: 'device',
      remediation_kind: 'human_action',
      what: 'sample device interface view',
    },
  },
};

function makeFakeTerminal(
  sessions: Record<
    string,
    { host: string; prompt: string; outputs: Record<string, string[]> }
  >,
): { port: TerminalPort; sent: Array<{ session: string; text: string }> } {
  const screens = new Map<string, string[]>();
  const sent: Array<{ session: string; text: string }> = [];
  for (const [id, spec] of Object.entries(sessions))
    screens.set(id, [spec.prompt]);
  const render = (id: string, spec: { host: string; prompt: string }) => {
    const lines = screens.get(id) ?? [spec.prompt];
    return {
      text: `### Output\n${lines.join('\n')}\n### Prompt\n${spec.prompt}\n`,
      host: spec.host,
    };
  };
  const port: TerminalPort = {
    async request(_conversation, action, args) {
      const id = String(args.session ?? '');
      const spec = sessions[id];
      if (!spec) throw new Error(`unknown terminal ${id}`);
      if (action === 'read') return render(id, spec);
      if (action === 'wait') return { text: 'quiet', host: spec.host };
      if (action === 'send') {
        const command = String(args.text ?? '');
        sent.push({ session: id, text: command });
        const lines = [...(screens.get(id) ?? [spec.prompt])];
        lines[lines.length - 1] = `${spec.prompt}${command}`;
        lines.push(...(spec.outputs[command] ?? []), spec.prompt);
        screens.set(id, lines);
        return render(id, spec);
      }
      throw new Error(`unsupported action ${action}`);
    },
  };
  return { port, sent };
}

function makeTrustedKeys(home: string, hosts: string[]): TrustedHostKeys {
  const keys = new TrustedHostKeys(join(home, 'terminal-host-keys.json'));
  for (const host of hosts)
    keys.add(host, `SHA256:test-${host}`, 'ssh-ed25519');
  return keys;
}

const botConfig = {
  name: 'test-model',
  protocol: 'openai' as const,
  endpoint: 'http://127.0.0.1:9/v1',
  model: 'fake',
  key: 'test-key-123',
};

const handlers: Record<
  string,
  (input: AnyRecord, repo: string) => unknown | Promise<unknown>
> = {
  browserCaptureUncapped() {
    const g = globalThis as AnyRecord;
    const saved = {
      window: g.window,
      document: g.document,
      Node: g.Node,
      MutationObserver: g.MutationObserver,
      innerWidth: g.innerWidth,
      innerHeight: g.innerHeight,
      scrollX: g.scrollX,
      scrollY: g.scrollY,
    };
    try {
      const rect = { left: 1, top: 1, right: 10, bottom: 10 };
      const fakeView = {
        innerWidth: 1000,
        innerHeight: 1000,
        getComputedStyle: () => ({ pointerEvents: 'auto' }),
        addEventListener: () => {},
      };
      const makeEl = (localName = 'div', shadowRoot: unknown = null) => ({
        localName,
        shadowRoot,
        hasAttribute: () => false,
        getBoundingClientRect: () => rect,
        checkVisibility: () => true,
      });
      const makeRoot = (nodeType: number, els: unknown[]) => ({
        nodeType,
        defaultView: nodeType === 9 ? fakeView : undefined,
        host: undefined as unknown,
        querySelectorAll: () => els,
        addEventListener: () => {},
      });
      const deepestLeaf = makeEl('span');
      const deepestRoot = makeRoot(11, [deepestLeaf]);
      let currentRoot = deepestRoot;
      for (let i = 0; i < 24; i++) {
        const hostEl = makeEl('div', currentRoot);
        const parentRoot = makeRoot(11, [hostEl]);
        currentRoot.host = { ownerDocument: { defaultView: fakeView } };
        currentRoot = parentRoot;
      }
      currentRoot.host = { ownerDocument: { defaultView: fakeView } };
      const shadowEntryHost = makeEl('div', currentRoot);
      const manyEls = Array.from({ length: 20_005 }, () => makeEl('div'));
      manyEls.push(shadowEntryHost);
      const fakeWindow: AnyRecord = {};
      g.Node = { ELEMENT_NODE: 1, DOCUMENT_NODE: 9 };
      g.MutationObserver = class {
        observe() {}
        takeRecords() {
          return [];
        }
      };
      g.document = makeRoot(9, manyEls);
      g.window = fakeWindow;
      g.innerWidth = 1000;
      g.innerHeight = 1000;
      g.scrollX = 0;
      g.scrollY = 0;
      browserPage('capture-state', { record: true });
      const state = fakeWindow.circleBrowser as {
        captures: { boxes: Map<unknown, unknown> }[];
        observedRoots: WeakSet<object>;
      };
      return {
        captureCount: state.captures.length,
        boxCount: state.captures[0]!.boxes.size,
        hasDeepestLeaf: state.captures[0]!.boxes.has(deepestLeaf),
        observesDeepestRoot: state.observedRoots.has(deepestRoot),
      };
    } finally {
      Object.assign(g, saved);
    }
  },

  browserSnapshotAndPageUncapped() {
    const g = globalThis as AnyRecord;
    const keys = [
      'window',
      'document',
      'Node',
      'MutationObserver',
      'location',
      'getComputedStyle',
      'innerWidth',
      'innerHeight',
      'scrollX',
      'scrollY',
    ] as const;
    const saved = new Map<string, { present: boolean; value: unknown }>(
      keys.map((key) => [
        key,
        { present: Object.hasOwn(g, key), value: g[key] },
      ]),
    );

    type FakeStyle = Record<string, string>;
    type FakeRect = {
      left: number;
      top: number;
      right: number;
      bottom: number;
      width: number;
      height: number;
    };
    type FakeView = {
      innerWidth: number;
      innerHeight: number;
      getComputedStyle: (el: FakeEl) => FakeStyle;
      addEventListener: () => void;
      frameElement: FakeEl | null;
    };
    type FakeNode = {
      nodeType: number;
      parentElement: FakeEl | null;
      parentNode: FakeNode | null;
      ownerDocument: FakeDoc | null;
      childNodes?: FakeNode[];
      children?: FakeEl[];
      shadowRoot?: FakeShadow | null;
      textContent?: string;
      getRootNode?: () => FakeNode;
    };
    type FakeShadow = FakeNode & {
      host: FakeEl | null;
      activeElement: FakeEl | null;
      childNodes: FakeNode[];
      children: FakeEl[];
      addEventListener: () => void;
      querySelectorAll: (sel: string) => FakeEl[];
      getElementById: () => null;
      elementFromPoint: () => null;
    };
    type FakeEl = FakeNode & {
      localName: string;
      isConnected: boolean;
      type: string;
      value: string;
      disabled: boolean;
      assignedSlot: null;
      shadowRoot: FakeShadow | null;
      contentDocument: FakeDoc | null;
      childNodes: FakeNode[];
      children: FakeEl[];
      offsetWidth: number;
      offsetHeight: number;
      clientLeft: number;
      clientTop: number;
      _attrs: Record<string, string>;
      _style: FakeStyle;
      _modal?: boolean;
      _textContent?: string;
      hasAttribute: (k: string) => boolean;
      getAttribute: (k: string) => string | null;
      setAttribute: (k: string, v: string) => void;
      removeAttribute: (k: string) => void;
      matches: (sel: string) => boolean;
      closest: (sel: string) => FakeEl | null;
      getRootNode: () => FakeNode;
      getBoundingClientRect: () => FakeRect;
      getClientRects: () => FakeRect[];
      checkVisibility: () => boolean;
      scrollIntoView: () => void;
      querySelectorAll: (sel: string) => FakeEl[];
      querySelector: (sel: string) => FakeEl | null;
      getElementsByTagName: (tag: string) => FakeEl[];
      readonly textContent: string;
    };
    type FakeDoc = FakeNode & {
      URL: string;
      compatMode: string;
      location: { protocol: string; origin: string };
      defaultView: FakeView;
      activeElement: FakeEl | null;
      documentElement: FakeEl | null;
      body: FakeEl | null;
      _hit: FakeEl | null;
      addEventListener: () => void;
      getAnimations: () => AnyRecord[];
      getElementById: () => null;
      createRange: () => {
        selectNodeContents: () => void;
        getClientRects: () => FakeRect[];
      };
      elementFromPoint: () => FakeEl | null;
      elementsFromPoint: () => (FakeEl | null)[];
      querySelectorAll: (sel: string) => FakeEl[];
      querySelector: (sel: string) => FakeEl | null;
    };

    const baseStyle: FakeStyle = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      contentVisibility: 'visible',
      pointerEvents: 'auto',
      cursor: 'default',
      position: 'static',
      transform: 'none',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
    };
    const defaultRect: FakeRect = {
      left: 10,
      top: 10,
      right: 100,
      bottom: 40,
      width: 90,
      height: 30,
    };

    const matchesSimple = (el: FakeEl, selector: string): boolean => {
      const tag = el.localName;
      const attrs = el._attrs;
      return selector
        .split(',')
        .map((part) => part.trim())
        .some((part) => {
          if (part === '*') return true;
          if (part === 'dialog[open]')
            return tag === 'dialog' && Object.hasOwn(attrs, 'open');
          if (part === 'dialog:modal')
            return tag === 'dialog' && Boolean(el._modal);
          if (part === '[aria-modal="true"]')
            return attrs['aria-modal'] === 'true';
          if (part === '[role="dialog"]') return attrs.role === 'dialog';
          if (part === '[role="alertdialog"]')
            return attrs.role === 'alertdialog';
          if (part === '[aria-label]')
            return Object.hasOwn(attrs, 'aria-label');
          if (part === '[title]') return Object.hasOwn(attrs, 'title');
          if (part === 'img[alt]')
            return tag === 'img' && Object.hasOwn(attrs, 'alt');
          if (part === '[class*="title"]')
            return (attrs.class ?? '').includes('title');
          if (part === '[inert]') return Object.hasOwn(attrs, 'inert');
          if (part === '[aria-disabled="true"]')
            return attrs['aria-disabled'] === 'true';
          if (part === ':disabled') return el.disabled;
          if (part === '[data-circle-browser-overlay]')
            return Object.hasOwn(attrs, 'data-circle-browser-overlay');
          if (part === 'input[type=checkbox]')
            return tag === 'input' && el.type === 'checkbox';
          if (part === 'input[type=radio]')
            return tag === 'input' && el.type === 'radio';
          if (part === 'a[href]')
            return tag === 'a' && Object.hasOwn(attrs, 'href');
          return tag === part;
        });
    };

    const collectMatching = (
      root: FakeNode,
      selector: string,
      includeShadow: boolean,
    ): FakeEl[] => {
      const out: FakeEl[] = [];
      const visit = (node: FakeNode) => {
        for (const child of node.childNodes ?? []) {
          if (child.nodeType !== 1) continue;
          const el = child as FakeEl;
          if (matchesSimple(el, selector)) out.push(el);
          visit(el);
          if (includeShadow && el.shadowRoot) visit(el.shadowRoot);
        }
      };
      visit(root);
      return out;
    };

    const makeText = (ownerDocument: FakeDoc, value: string): FakeNode => ({
      nodeType: 3,
      textContent: value,
      parentElement: null,
      parentNode: null,
      ownerDocument,
      getRootNode() {
        return this.parentElement?.getRootNode() ?? ownerDocument;
      },
    });

    const makeEl = (
      ownerDocument: FakeDoc,
      localName: string,
      opts: {
        attrs?: Record<string, string>;
        type?: string;
        rect?: FakeRect;
        children?: FakeNode[];
        shadowRoot?: FakeShadow | null;
        contentDocument?: FakeDoc | null;
        textContent?: string;
        style?: FakeStyle;
      } = {},
    ): FakeEl => {
      const attrs = { ...(opts.attrs ?? {}) };
      const rect = opts.rect ?? defaultRect;
      const el: FakeEl = {
        nodeType: 1,
        localName,
        isConnected: true,
        type: opts.type ?? '',
        value: '',
        disabled: false,
        ownerDocument,
        parentElement: null,
        parentNode: null,
        assignedSlot: null,
        shadowRoot: opts.shadowRoot ?? null,
        contentDocument: opts.contentDocument ?? null,
        childNodes: [],
        children: [],
        offsetWidth: rect.width,
        offsetHeight: rect.height,
        clientLeft: 0,
        clientTop: 0,
        _attrs: attrs,
        _style: { ...baseStyle, ...(opts.style ?? {}) },
        _textContent: opts.textContent,
        hasAttribute: (k: string) => Object.hasOwn(attrs, k),
        getAttribute: (k: string) =>
          Object.hasOwn(attrs, k) ? (attrs[k] ?? null) : null,
        setAttribute: (k: string, v: string) => {
          attrs[k] = v;
        },
        removeAttribute: (k: string) => {
          delete attrs[k];
        },
        matches(sel: string) {
          return matchesSimple(this, sel);
        },
        closest(sel: string) {
          for (let cur: FakeEl | null = this; cur; cur = cur.parentElement)
            if (matchesSimple(cur, sel)) return cur;
          return null;
        },
        getRootNode() {
          let cur: FakeNode = this;
          while (cur.parentNode) cur = cur.parentNode;
          return cur;
        },
        getBoundingClientRect: () => rect,
        getClientRects: () => [rect],
        checkVisibility: () => true,
        scrollIntoView: () => {},
        querySelectorAll(sel: string) {
          return collectMatching(this, sel, false);
        },
        querySelector(sel: string) {
          return collectMatching(this, sel, false)[0] ?? null;
        },
        getElementsByTagName(tag: string) {
          return collectMatching(this, tag, false);
        },
        get textContent(): string {
          if (this._textContent !== undefined) return this._textContent;
          return this.childNodes
            .map((child) => child.textContent ?? '')
            .join('');
        },
      };
      for (const child of opts.children ?? []) {
        child.parentElement = el;
        child.parentNode = el;
        el.childNodes.push(child);
        if (child.nodeType === 1) el.children.push(child as FakeEl);
      }
      if (opts.shadowRoot) {
        opts.shadowRoot.host = el;
        opts.shadowRoot.ownerDocument = ownerDocument;
      }
      return el;
    };

    const makeShadow = (
      ownerDocument: FakeDoc,
      children: FakeNode[],
      activeElement: FakeEl | null = null,
    ): FakeShadow => {
      const root: FakeShadow = {
        nodeType: 11,
        parentElement: null,
        parentNode: null,
        host: null,
        ownerDocument,
        activeElement,
        childNodes: [],
        children: [],
        addEventListener: () => {},
        querySelectorAll(sel: string) {
          return collectMatching(this, sel, false);
        },
        getElementById: () => null,
        elementFromPoint: () => null,
      };
      for (const child of children) {
        child.parentNode = root;
        child.parentElement = null;
        root.childNodes.push(child);
        if (child.nodeType === 1) root.children.push(child as FakeEl);
      }
      return root;
    };

    const makeDoc = (
      url = 'https://example.test/',
      animations: AnyRecord[] = [],
    ): FakeDoc => {
      const view: FakeView = {
        innerWidth: 1000,
        innerHeight: 1000,
        getComputedStyle: (el: FakeEl) => el._style ?? baseStyle,
        addEventListener: () => {},
        frameElement: null,
      };
      const doc: FakeDoc = {
        nodeType: 9,
        parentElement: null,
        parentNode: null,
        ownerDocument: null,
        URL: url,
        compatMode: 'CSS1Compat',
        location: { protocol: 'https:', origin: 'https://example.test' },
        defaultView: view,
        activeElement: null,
        documentElement: null,
        body: null,
        _hit: null,
        addEventListener: () => {},
        getAnimations: () => animations,
        getElementById: () => null,
        createRange: () => ({
          selectNodeContents() {},
          getClientRects: () => [defaultRect],
        }),
        elementFromPoint() {
          return this._hit;
        },
        elementsFromPoint() {
          return this._hit ? [this._hit, this.body, this.documentElement] : [];
        },
        querySelectorAll(sel: string) {
          return this.documentElement
            ? collectMatching(this.documentElement, sel, false)
            : [];
        },
        querySelector(sel: string) {
          return this.querySelectorAll(sel)[0] ?? null;
        },
      };
      return doc;
    };

    const attachBody = (doc: FakeDoc, children: FakeNode[]) => {
      const body = makeEl(doc, 'body', {
        rect: {
          left: 0,
          top: 0,
          right: 1000,
          bottom: 1000,
          width: 1000,
          height: 1000,
        },
        children,
      });
      const html = makeEl(doc, 'html', {
        rect: {
          left: 0,
          top: 0,
          right: 1000,
          bottom: 1000,
          width: 1000,
          height: 1000,
        },
        children: [body],
      });
      body.parentNode = doc;
      html.parentNode = doc;
      doc.body = body;
      doc.documentElement = html;
      return body;
    };

    const withDoc = <T>(
      doc: FakeDoc,
      run: (pendingMutations: AnyRecord[]) => T,
    ): T => {
      const pendingMutations: AnyRecord[] = [];
      g.Node = {
        ELEMENT_NODE: 1,
        TEXT_NODE: 3,
        DOCUMENT_NODE: 9,
        DOCUMENT_FRAGMENT_NODE: 11,
      };
      g.MutationObserver = class {
        observe() {}
        takeRecords() {
          return pendingMutations.splice(0);
        }
      };
      g.window = doc.defaultView;
      g.document = doc;
      g.location = doc.location;
      g.getComputedStyle = doc.defaultView.getComputedStyle;
      g.innerWidth = 1000;
      g.innerHeight = 1000;
      g.scrollX = 0;
      g.scrollY = 0;
      return run(pendingMutations);
    };

    try {
      // 1. snapshot: own 650-char label, 25th child 620-char label, 15th span 55-char icon, >35k text
      const ownLabel = 'a'.repeat(650);
      const innerLabel = 'b'.repeat(620);
      const iconName = 'c'.repeat(55);
      const longText = 't'.repeat(36_000);
      const snapDoc = makeDoc();
      const ownBtn = makeEl(snapDoc, 'button', {
        attrs: { 'aria-label': ownLabel },
      });
      const innerSpans = Array.from({ length: 24 }, () =>
        makeEl(snapDoc, 'span', { attrs: { title: '' } }),
      );
      innerSpans.push(
        makeEl(snapDoc, 'span', { attrs: { 'aria-label': innerLabel } }),
      );
      const innerBtn = makeEl(snapDoc, 'button', { children: innerSpans });
      const iconSpans = Array.from({ length: 14 }, () =>
        makeEl(snapDoc, 'span'),
      );
      iconSpans.push(
        makeEl(snapDoc, 'span', { attrs: { class: `icon-${iconName}` } }),
      );
      const iconBtn = makeEl(snapDoc, 'button', { children: iconSpans });
      const textNode = makeText(snapDoc, longText);
      const para = makeEl(snapDoc, 'p', { children: [textNode] });
      attachBody(snapDoc, [ownBtn, innerBtn, iconBtn, para]);
      const snap = withDoc(snapDoc, () => String(browserPage('snapshot', {})));

      // 2. settled: 8 nested iframes with a running finite animation in layer 8
      const animTarget = {
        hasAttribute: () => false,
        getRootNode: () => null as unknown,
      };
      const animDoc = makeDoc('https://example.test/depth-8', [
        {
          playState: 'running',
          effect: {
            getComputedTiming: () => ({ endTime: 1000 }),
            target: animTarget,
          },
        },
      ]);
      animTarget.getRootNode = () => animDoc;
      attachBody(animDoc, []);
      let settledChild = animDoc;
      for (let i = 0; i < 8; i++) {
        const parentDoc = makeDoc(`https://example.test/depth-${7 - i}`);
        const frame = makeEl(parentDoc, 'iframe', {
          contentDocument: settledChild,
        });
        settledChild.defaultView.frameElement = frame;
        attachBody(parentDoc, [frame]);
        settledChild = parentDoc;
      }
      const settled = withDoc(
        settledChild,
        () => browserPage('settled', {}) as { animating: boolean },
      );

      // 3. pick: 24 nested iframes with a 250-char button inside the deepest frame
      const pickText = 'p'.repeat(250);
      const frameRect = {
        left: 0,
        top: 0,
        right: 500,
        bottom: 500,
        width: 500,
        height: 500,
      };
      const pickLeafDoc = makeDoc('https://example.test/pick-24');
      const pickBtn = makeEl(pickLeafDoc, 'button', {
        rect: frameRect,
        textContent: pickText,
      });
      attachBody(pickLeafDoc, [pickBtn]);
      pickLeafDoc._hit = pickBtn;
      let pickChild = pickLeafDoc;
      for (let i = 0; i < 24; i++) {
        const parentDoc = makeDoc(`https://example.test/pick-${23 - i}`);
        const frame = makeEl(parentDoc, 'iframe', {
          rect: frameRect,
          contentDocument: pickChild,
        });
        pickChild.defaultView.frameElement = frame;
        attachBody(parentDoc, [frame]);
        parentDoc._hit = frame;
        pickChild = parentDoc;
      }
      const pick = withDoc(
        pickChild,
        () =>
          browserPage('pick', { x: 10, y: 10 }) as {
            tag: string;
            framed: boolean;
            text: string;
          },
      );

      // 4. point: 3,100 unchanged shadowRoot children succeed; mutating deep child throws stale
      const pointDoc = makeDoc();
      const deepChild = makeEl(pointDoc, 'span');
      const shadowChildren = Array.from({ length: 3099 }, () =>
        makeEl(pointDoc, 'div'),
      );
      shadowChildren.push(makeEl(pointDoc, 'div', { children: [deepChild] }));
      const pointShadow = makeShadow(pointDoc, shadowChildren);
      const pointBtn = makeEl(pointDoc, 'button', {
        shadowRoot: pointShadow,
      });
      attachBody(pointDoc, [pointBtn]);
      pointDoc._hit = pointBtn;
      const pointResult = withDoc(pointDoc, (pendingMutations) => {
        const capture = browserPage('capture-state', {
          record: true,
        }) as AnyRecord;
        let pointLargeShadowSucceeded = false;
        let pointLargeShadowError: string | null = null;
        try {
          browserPage('point', { x: 50, y: 20, capture });
          pointLargeShadowSucceeded = true;
        } catch (err) {
          pointLargeShadowError =
            err instanceof Error ? err.message : String(err);
        }
        pendingMutations.push({
          type: 'attributes',
          attributeName: 'data-changed',
          target: deepChild,
          addedNodes: [],
          removedNodes: [],
        });
        let pointDeepChangeError: string | null = null;
        try {
          browserPage('point', { x: 50, y: 20, capture });
        } catch (err) {
          pointDeepChangeError =
            err instanceof Error ? err.message : String(err);
        }
        return {
          pointLargeShadowSucceeded,
          pointLargeShadowError,
          pointDeepChangeError,
        };
      });

      // 5. prepare: 110-char obstruction name inside 110-char dialog title
      const obstructionName = 'o'.repeat(110);
      const dialogTitle = 'd'.repeat(110);
      const prepareDoc = makeDoc();
      const coveredBtn = makeEl(prepareDoc, 'button', {
        attrs: { 'aria-label': 'target button' },
      });
      const obstruction = makeEl(prepareDoc, 'div', {
        attrs: { 'aria-label': obstructionName },
      });
      const dialog = makeEl(prepareDoc, 'div', {
        attrs: { role: 'dialog', 'aria-label': dialogTitle },
        children: [obstruction],
      });
      attachBody(prepareDoc, [coveredBtn, dialog]);
      prepareDoc._hit = obstruction;
      const prepareError = withDoc(prepareDoc, () => {
        const snapOut = String(browserPage('snapshot', {}));
        const ref = snapOut.match(/\[(e\d+)\] button "target button"/)?.[1];
        if (!ref) throw new Error('missing ref for covered button');
        try {
          browserPage('prepare', { ref });
          return '';
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });

      // 6. guard-key: 24 nested shadowRoots ending at <input type="password">
      const guardDoc = makeDoc();
      const passwordInput = makeEl(guardDoc, 'input', { type: 'password' });
      let currentActive: FakeEl = passwordInput;
      for (let i = 0; i < 24; i++) {
        const shadow = makeShadow(guardDoc, [currentActive], currentActive);
        currentActive = makeEl(guardDoc, 'div', { shadowRoot: shadow });
      }
      guardDoc.activeElement = currentActive;
      attachBody(guardDoc, [currentActive]);
      let guardKeyError = '';
      withDoc(guardDoc, () => {
        try {
          browserPage('guard-key', { key: 'a', secret: false });
        } catch (err) {
          guardKeyError = err instanceof Error ? err.message : String(err);
        }
      });

      return {
        snapshotHasOwnLabel: snap.includes(ownLabel),
        snapshotHasInnerLabel: snap.includes(innerLabel),
        snapshotHasIcon: snap.includes(`icon=${iconName}`),
        snapshotLengthOver35000: snap.length > 35_000,
        snapshotHasTruncatedMarker: snap.includes('snapshot truncated'),
        settledAnimating: settled.animating,
        pickTag: pick.tag,
        pickFramed: pick.framed,
        pickTextLength: pick.text.length,
        pickHasFullText: pick.text === pickText,
        ...pointResult,
        prepareHasFullObstruction: prepareError.includes(obstructionName),
        prepareHasFullDialog: prepareError.includes(dialogTitle),
        guardKeyRejectedPassword: guardKeyError.includes(
          'a password field takes only a saved secret',
        ),
      };
    } finally {
      for (const [key, entry] of saved) {
        if (entry.present) g[key] = entry.value;
        else delete g[key];
      }
    }
  },

  responsesPlainReasoningReplay() {
    return withTempDir('circle-dec-12-', async (home) => {
      const seenBodies: AnyRecord[] = [];
      let mode: 'ok' | 'refuse' = 'ok';
      let refuseOnce = true;
      return withHttpServer(
        (_req, res, body) => {
          seenBodies.push(body);
          if (mode === 'refuse' && refuseOnce) {
            refuseOnce = false;
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  message: "Unsupported content type 'reasoning_text' in input",
                },
              }),
            );
            return;
          }
          sendSse(res, [
            {
              type: 'response.reasoning_text.delta',
              output_index: 0,
              delta: 'plain thought',
            },
            {
              type: 'response.output_text.delta',
              output_index: 1,
              delta: 'answer',
            },
            {
              type: 'response.completed',
              response: {
                id: 'resp_1',
                model: 'gpt-test',
                status: 'completed',
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            },
          ]);
        },
        async (url) => {
          const model = gatewayModel(home, 'responses', url, 'gpt-test');
          const first = await model.complete(
            baseRequest([{ id: 'u1', role: 'user', content: 'hi' }]),
          );
          const foreign: Message = {
            id: 'a-foreign',
            role: 'assistant',
            content: 'other answer',
            thinking: 'foreign thought',
            thinking_scope: 'other-scope',
          };
          const noCipherItem: Message = {
            id: 'a-no-cipher',
            role: 'assistant',
            content: 'kept answer',
            thinking: 'unencrypted thought',
            reasoning_items: [{ type: 'reasoning', id: 'rs_1', summary: [] }],
            thinking_scope: first.message.thinking_scope,
          };
          const encrypted: Message = {
            id: 'a-encrypted',
            role: 'assistant',
            content: 'enc answer',
            thinking: 'enc summary',
            reasoning_items: [
              {
                type: 'reasoning',
                id: 'rs_2',
                summary: [],
                encrypted_content: 'CIPHERTEXT',
              },
            ],
            thinking_scope: first.message.thinking_scope,
          };
          await model.complete(
            baseRequest([
              { id: 'u1', role: 'user', content: 'hi' },
              first.message,
              { id: 'u2', role: 'user', content: 'next' },
              foreign,
              { id: 'u3', role: 'user', content: 'next 2' },
              noCipherItem,
              { id: 'u4', role: 'user', content: 'next 3' },
              encrypted,
              { id: 'u5', role: 'user', content: 'next 4' },
            ]),
          );
          const sentInput = seenBodies[1]!.input as AnyRecord[];
          const reasoningItems = sentInput.filter(
            (item) => item.type === 'reasoning',
          );

          const refusingModel = gatewayModel(
            home,
            'responses',
            url,
            'gpt-test',
          );
          mode = 'refuse';
          refuseOnce = true;
          seenBodies.length = 0;
          await refusingModel.complete(
            baseRequest([
              { id: 'u1', role: 'user', content: 'hi' },
              first.message,
              { id: 'u2', role: 'user', content: 'again' },
            ]),
          );
          await refusingModel.complete(
            baseRequest([
              { id: 'u1', role: 'user', content: 'hi' },
              first.message,
              { id: 'u2', role: 'user', content: 'third' },
            ]),
          );
          const hasReasoning = (body: AnyRecord | undefined) =>
            ((body?.input as AnyRecord[]) ?? []).some(
              (item) => item.type === 'reasoning',
            );
          const pruned = pruneMessages(
            [
              { id: 'u1', role: 'user', content: 'go' },
              encrypted,
              { id: 'u2', role: 'user', content: 'more' },
            ],
            { prunedIds: [], offloaded: {}, stripThinkingIds: ['a-encrypted'] },
          );
          return {
            firstThinking: first.message.thinking,
            firstHasScope: Boolean(first.message.thinking_scope),
            firstReasoningItems: first.message.reasoning_items ?? null,
            replayedReasoning: reasoningItems,
            refuseRequests: seenBodies.length,
            retryHasReasoning: hasReasoning(seenBodies[1]),
            thirdHasReasoning: hasReasoning(seenBodies[2]),
            prunedStripped:
              pruned[1]!.reasoning_items === undefined &&
              pruned[1]!.thinking === undefined,
          };
        },
      );
    });
  },

  gatewayCacheBreakpoints() {
    return withTempDir('circle-dec-13-', (home) => {
      const chatModel = gatewayModel(
        home,
        'openai',
        'http://127.0.0.1:9',
        'claude-relay',
      ) as unknown as { markChatCache(body: AnyRecord): void };
      const toolBody: AnyRecord = {
        model: 'claude-relay',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'run tool' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: { name: 'ls', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'file.txt' },
        ],
      };
      chatModel.markChatCache(toolBody);
      const assistantBody: AnyRecord = {
        model: 'claude-relay',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'world' },
        ],
      };
      chatModel.markChatCache(assistantBody);

      const claude = gatewayModel(
        home,
        'anthropic',
        'http://127.0.0.1:9',
        'claude-test',
      ) as unknown as {
        markCache(body: AnyRecord, cacheKey?: string): boolean;
      };
      const markedAt = (body: AnyRecord): number[] => {
        const msgs = body.messages as { content: AnyRecord[] }[];
        return msgs.flatMap((m, i) =>
          m.content.some((b) => 'cache_control' in b) ? [i] : [],
        );
      };
      const msg = (role: string, text: string) => ({
        role,
        content: [{ type: 'text', text }],
      });
      const req1 = { system: 'sys', messages: [msg('user', 'm0')] };
      const req2 = {
        system: 'sys',
        messages: [
          msg('user', 'm0'),
          msg('assistant', 'm1'),
          msg('user', 'm2'),
        ],
      };
      const req2Retry = {
        system: 'sys',
        messages: [
          msg('user', 'm0'),
          msg('assistant', 'm1'),
          msg('user', 'm2'),
        ],
      };
      const req3 = {
        system: 'sys',
        messages: [
          msg('user', 'm0'),
          msg('assistant', 'm1'),
          msg('user', 'm2'),
          msg('assistant', 'm3'),
          msg('user', 'm4'),
        ],
      };
      const reqCompacted = {
        system: 'sys',
        messages: [
          msg('user', 'summary'),
          msg('assistant', 'ok'),
          msg('user', 'm5'),
        ],
      };
      claude.markCache(req1, 'conv-1');
      claude.markCache(req2, 'conv-1');
      claude.markCache(req2Retry, 'conv-1');
      claude.markCache(req3, 'conv-1');
      claude.markCache(reqCompacted, 'conv-1');
      const toolMsgs = toolBody.messages as { content: unknown }[];
      const asstMsgs = assistantBody.messages as { content: unknown }[];
      return {
        toolBodyCacheControl: toolBody.cache_control,
        toolLastContent: toolMsgs[3]!.content,
        assistantLastContent: asstMsgs[2]!.content,
        marks: [
          markedAt(req1),
          markedAt(req2),
          markedAt(req2Retry),
          markedAt(req3),
          markedAt(reqCompacted),
        ],
      };
    });
  },

  compactionQuotesAndHistory() {
    return withTempDir('circle-dec-14-', async (root) => {
      const historyPath =
        '/conversation_history/0123456789abcdef01234567.jsonl';
      const replaced: Message[] = [
        {
          id: 'g1',
          role: 'user',
          internal: 'goal',
          content: 'Work toward this goal: finish migration cleanly',
        },
        {
          id: 's1',
          role: 'user',
          internal: 'skill',
          content:
            '[Circle system] Skill `deploy` loaded via /skill.\nUser arguments: --env staging --dry-run\nFollow it for subsequent requests until the user says otherwise.\n\nLONG SKILL BODY THAT IS NOT USER WORDS',
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'asking',
          tool_calls: [{ id: 'q1', name: 'question', args: {} }],
        },
        {
          id: 't1',
          role: 'tool',
          name: 'question',
          tool_call_id: 'q1',
          status: 'success',
          content:
            'VARIABLES — region = "us-west" — kept as a Circle variable; write %region% where it is needed\n\n' +
            'The user answered in the question panel (an empty answer means the user left it unanswered):\n' +
            JSON.stringify([
              { question: 'Which region?', answer: ['us-west'] },
            ]) +
            '\n\nSECRET_QUESTIONS — collected via masked input, values never entered this conversation:\nTOKEN saved',
        },
        {
          id: 'a2',
          role: 'assistant',
          content: 'deleting',
          tool_calls: [
            { id: 'd1', name: 'delete', args: { path: 'keep.txt' } },
          ],
        },
        {
          id: 't2',
          role: 'tool',
          name: 'delete',
          tool_call_id: 'd1',
          status: 'error',
          content:
            'The user rejected this tool call. The user said: keep keep.txt for rollback',
        },
        { id: 'a3', role: 'assistant', content: 'Understood, keeping it.' },
        { id: 'u2', role: 'user', content: 'Now write the summary.' },
      ];
      const full = compactionMessage.summaryMessage(
        'u2',
        {
          text: 'Summary body.',
          historyPath,
          resumes: false,
          quoteTokens: 5_000,
        },
        replaced,
      ).content;
      const none = compactionMessage.summaryMessage(
        'u2',
        { text: 'Summary body.', historyPath, resumes: false, quoteTokens: 0 },
        replaced,
      ).content;
      const partial = compactionMessage.summaryMessage(
        'u2',
        { text: 'Summary body.', historyPath, resumes: false, quoteTokens: 60 },
        replaced,
      ).content;

      const store = new CheckpointStore(join(root, 'circle.sqlite'));
      try {
        const session = store.create(root, 'fake-128k', 'test');
        store.append(session.id, [
          {
            id: 'u1',
            role: 'user',
            content:
              'USER_KEEP_START ' + 'word '.repeat(22_000) + 'USER_KEEP_END',
          },
          { id: 'a1', role: 'assistant', content: 'ok '.repeat(500) },
          { id: 'u2', role: 'user', content: 'latest ask' },
          { id: 'a2', role: 'assistant', content: 'latest reply' },
        ]);
        const fakeModel: ChatModel = {
          model: 'fake-128k',
          contextWindow: 128_000,
          async complete(): Promise<ModelResponse> {
            return {
              message: {
                id: 'sum',
                role: 'assistant',
                content:
                  '## Goal\nKeep words.\n\n## Progress\nDone.\n\n## Current work\nNext.',
              },
              usage: emptyUsage(),
            };
          },
        };
        const engine = new CompactionEngine(
          store,
          root,
          (id) => store.projectedMessages(id),
          { contextWindow: 128_000 },
        );
        await engine.compact(
          session.id,
          fakeModel,
          new AbortController().signal,
          '',
          { system: 'sys', tools: [] },
        );
        const summary =
          store
            .projectedMessages(session.id)
            .find((m) => m.internal === 'summary')?.content ?? '';
        const historyMatch = /\/conversation_history\/[a-f0-9]{24}\.jsonl/.exec(
          summary,
        );
        return {
          hasQuoteTokensExport: 'QUOTE_TOKENS' in compactionMessage,
          fullKeepsAll:
            full.includes('Work toward this goal: finish migration cleanly') &&
            full.includes('--env staging --dry-run') &&
            full.includes('Which region?') &&
            full.includes('us-west') &&
            full.includes('keep keep.txt for rollback') &&
            full.includes('Now write the summary.'),
          fullOmitsNonUser:
            !full.includes('LONG SKILL BODY THAT IS NOT USER WORDS') &&
            !full.includes('SECRET_QUESTIONS'),
          emptyStatesAllOmissions:
            none.includes('left out') &&
            none.includes(historyPath) &&
            none.includes('goal text') &&
            none.includes('/skill arguments') &&
            none.includes('question-panel answer') &&
            none.includes('refusal reason') &&
            !none.includes('word for word:'),
          partialDisclosesOmissions:
            partial.includes('word for word:') &&
            partial.includes('left out') &&
            partial.includes(historyPath),
          engineKeptLongUser:
            summary.includes('USER_KEEP_START') &&
            summary.includes('USER_KEEP_END') &&
            !summary.includes('characters left out'),
          historyFileNonEmpty: Boolean(
            historyMatch &&
            readFileSync(join(root, historyMatch[0]!), 'utf8').length > 0,
          ),
        };
      } finally {
        store.close();
      }
    });
  },

  pricingZeroCacheRates() {
    const usage = {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_tokens: 400_000,
      cache_write_tokens: 100_000,
    };
    const zero = priceCall(
      {
        model: 'test',
        priceProvider: 'test',
        rates: { input: 2, output: 4, cache_read: 0, cache_write: 0 },
      } as Parameters<typeof priceCall>[0],
      usage,
    );
    const omitted = priceCall(
      {
        model: 'test',
        priceProvider: 'test',
        rates: { input: 2, output: 4 },
      } as Parameters<typeof priceCall>[0],
      usage,
    );
    return {
      zeroAmount: Number(zero.amount!.toFixed(6)),
      omittedAmount: Number(omitted.amount!.toFixed(6)),
    };
  },

  texFractionAndRootBrackets(input) {
    const samples = input.samples as string[];
    return samples.map((tex) => texToText(tex));
  },

  serverResolutionKinds() {
    return {
      syncItemKinds: [...SYNC_ITEM_KINDS],
      defaultKinds: [...syncedItemKinds(undefined)],
      filteredMixed: [
        ...syncedItemKinds({
          objectKinds: ['entry_revision', 'memory_revision', 'pack_manifest'],
        }),
      ],
      filteredRemovedOnly: [
        ...syncedItemKinds({
          objectKinds: ['entry_revision', 'memory_revision'],
        }),
      ],
    };
  },

  sessionMemoryPersonalOnly() {
    return withTempDir('circle-dec-3-', async (dir) => {
      const home = join(dir, 'home');
      mkdirSync(home, { recursive: true });
      const service = new KnowledgeService(home);
      const signal = new AbortController().signal;
      service.withStore((store) => {
        service
          .prepareMemory({
            expected_head: store.head,
            title: 'local pref',
            markdown: 'KEEP_LOCAL_PERSONAL_MEMORY',
          })
          .commit(signal);
      });
      const snapshot = await sessionMemory.loadSessionMemory(home);
      const bigMarkdown = 'm'.repeat(60_000) + 'TAIL_OK';
      const bigSnapshot = {
        documents: [
          {
            scope: 'personal' as const,
            id: 'mem-1',
            version: 'v1',
            title: 'big',
            path: '/big.md',
            markdown: bigMarkdown,
          },
        ],
        warnings: [],
        conflicts: 0,
      };
      const formattedDefault = sessionMemory.formatSessionMemory(bigSnapshot);
      const formattedCapped = sessionMemory.formatSessionMemory(
        bigSnapshot,
        400,
      );
      let refreshed = 0;
      let reloaded = 0;
      const notices: string[] = [];
      const host = {
        runtime: {
          refreshSessionMemory: async () => {
            refreshed++;
          },
          reloadInstructions: () => {
            reloaded++;
          },
        },
        notice: (text: string) => notices.push(text),
      } as unknown as CommandHost;
      const cmdRefresh = await structuredMemoryCommand(host, 'refresh');
      const cmdResults = {
        personal: await structuredMemoryCommand(host, 'personal'),
        team: await structuredMemoryCommand(host, 'team'),
        write: await structuredMemoryCommand(host, 'write a | b'),
        loaded: await structuredMemoryCommand(host, 'loaded'),
      };
      const settings = defaultSettings();
      settings.knowledge_sync = { server: 'hub', binding: 'b1' };
      const connection = new KnowledgeConnection(
        home,
        () => settings,
        () => ({}),
        new McpManager(dir),
      );
      try {
        return {
          hasTeamPreferences: 'teamPreferences' in sessionMemory,
          hasTeamMemoryUnsupported: 'TeamMemoryUnsupported' in sessionMemory,
          hasSessionMemoryBytes: 'SESSION_MEMORY_BYTES' in sessionMemory,
          hasConnectionReader: 'reader' in connection,
          warningCount: snapshot.warnings.length,
          docs: snapshot.documents,
          defaultKeepsWhole:
            formattedDefault.includes(bigMarkdown) &&
            !formattedDefault.includes('memory truncated'),
          cappedHonorsBudget:
            Buffer.byteLength(formattedCapped) <= 400 &&
            formattedCapped.includes('memory truncated'),
          cmdRefresh,
          refreshed,
          reloaded,
          notice: notices[0] ?? null,
          cmdResults,
        };
      } finally {
        await connection.close();
      }
    });
  },

  instructionsAndMemoryUncapped() {
    return withTempDir('circle-dec-5-', (dir) => {
      const workspace = join(dir, 'ws');
      const nested = join(workspace, 'packages', 'app');
      mkdirSync(nested, { recursive: true });
      const largeText = 'x'.repeat(30_000) + 'TAIL_MARKER';
      const rootPath = join(workspace, 'AGENTS.md');
      writeFileSync(rootPath, largeText);
      const capped = readCapped(rootPath);

      const nestedText = 'y'.repeat(55_000) + 'NESTED_END';
      const nestedPath = join(nested, 'AGENTS.md');
      writeFileSync(nestedPath, nestedText);
      const targetFile = join(nested, 'index.ts');
      writeFileSync(targetFile, 'export const ok = true;\n');
      const loaded = instructionDemand.instructionsFor([{ path: targetFile }], {
        workspace,
        snapshot: { seen: new Set(), rules: [] },
        given: () => [],
        gate: { workspace, external: false },
      });
      const bytes = instructionFiles.instructionBytes([
        { path: rootPath, scope: 'project', bytes: 30_011, truncated: false },
        { path: nestedPath, scope: 'project', bytes: 55_010, truncated: false },
      ]);

      const memoryPath = join(workspace, 'MEMORY.md');
      writeFileSync(memoryPath, '# Memory\n\n' + 'a'.repeat(30_000) + '\n');
      const before = memoryState(memoryPath);
      const changed = addMemory(
        { scope: 'project', path: memoryPath },
        'keep large memory writable',
        '2026-12-31',
      );
      return {
        removedExports: {
          demandCut: 'DEMAND_CUT' in instructionDemand,
          demandMessageCap: 'DEMAND_MESSAGE_CAP' in instructionDemand,
          instructionsLarge: 'INSTRUCTIONS_LARGE' in instructionFiles,
          instructionSizeNotice: 'instructionSizeNotice' in instructionFiles,
          memoryOverCap: 'overCap' in before,
        },
        readWhole: !capped.truncated && capped.text === largeText,
        demandWhole:
          loaded.length === 1 &&
          !loaded[0]!.truncated &&
          loaded[0]!.omitted === undefined &&
          loaded[0]!.text === nestedText,
        bytes,
        memoryWriteOk: changed.ok,
        memoryAppended: readFileSync(memoryPath, 'utf8').includes(
          '- 2026-12-31 · keep large memory writable',
        ),
        memoryEntries: memoryState(memoryPath).entries,
      };
    });
  },

  async jobWakeUnlimitedAndDeadline() {
    const prevWakes = process.env.CIRCLE_JOB_WAKES;
    const prevWait = process.env.CIRCLE_JOB_WAIT;
    const originalNow = Date.now;
    try {
      process.env.CIRCLE_JOB_WAKES = '1';
      const holds: jobWake.JobHold[] = [];
      let started = 0;
      const wake = new jobWake.JobWake(
        {
          hasNotice: () => true,
          occupied: () => false,
          closed: () => false,
          start: async () => {
            started++;
          },
          holding: (hold) => {
            holds.push(hold);
          },
        },
        { timed: false },
      );
      for (let i = 0; i < 25; i++) {
        wake.check();
        await Promise.resolve();
      }

      delete process.env.CIRCLE_JOB_WAIT;
      const runningJobs: AnyRecord[] = [];
      let pendingNotices = 25;
      let wakes = 0;
      let checks = 0;
      const left = await jobWake.answerJobsBeforeLeaving(
        {
          session: { id: 's1' },
          jobs: {
            list: () => runningJobs,
            stop: async () => {},
            hasNotices: () => pendingNotices > 0,
          },
        } as unknown as Parameters<typeof jobWake.answerJobsBeforeLeaving>[0],
        {
          delay: async () => {
            checks++;
            if (wakes === 25 && checks > 27) runningJobs.length = 0;
          },
          wake: async () => {
            wakes++;
            pendingNotices--;
            if (wakes === 25)
              runningJobs.push({
                id: 'wf1',
                status: 'running',
                startedBy: 'model',
                workflow: { run: 'r1', name: 'wf1' },
              });
          },
        },
      );

      process.env.CIRCLE_JOB_WAIT = '0.12';
      let slowWakes = 0;
      let deadlineChecks = 0;
      let slowNotices = 1;
      const slowJobs: AnyRecord[] = [];
      let now = 1_000_000;
      Date.now = () => now;
      await jobWake.answerJobsBeforeLeaving(
        {
          session: { id: 's2' },
          jobs: {
            list: () => slowJobs,
            stop: async () => {},
            hasNotices: () => slowNotices > 0,
          },
        } as unknown as Parameters<typeof jobWake.answerJobsBeforeLeaving>[0],
        {
          delay: async (ms) => {
            if (slowWakes === 1) {
              deadlineChecks++;
              now += ms;
            }
          },
          wake: async () => {
            slowWakes++;
            slowNotices = 0;
            now += 500;
            slowJobs.push({
              id: 'wf2',
              status: 'running',
              startedBy: 'model',
              workflow: { run: 'r2', name: 'wf2' },
            });
          },
        },
      );
      return {
        hasMostWakesExport: 'mostWakesInARow' in jobWake,
        hasUnreadNotices: 'unreadNotices' in HeadlessProgress.prototype,
        wakeStarted: started,
        holdCount: holds.length,
        leftReason: left ?? null,
        beforeLeavingWakes: wakes,
        waitedPastWake: checks >= 28,
        slowWakes,
        deadlineRecomputed: deadlineChecks >= 2,
      };
    } finally {
      Date.now = originalNow;
      if (prevWakes === undefined) delete process.env.CIRCLE_JOB_WAKES;
      else process.env.CIRCLE_JOB_WAKES = prevWakes;
      if (prevWait === undefined) delete process.env.CIRCLE_JOB_WAIT;
      else process.env.CIRCLE_JOB_WAIT = prevWait;
    }
  },

  goalPauseUserTold() {
    let savedGoal: SessionGoal | undefined;
    let stopCalls = 0;
    const host = {
      sessionId: 's1',
      store: {
        goal: () => savedGoal,
        setGoal: (_id: string, goal: SessionGoal | undefined) => {
          savedGoal = goal;
        },
      },
      model: () => 'test-model',
      context: () => [] as { id: string; role: 'user'; content: string }[],
      ask: async () => {
        throw new Error('unexpected ask');
      },
      writable: () => true,
      messageWaits: () => false,
      busy: () => true,
      jobs: () => ['j1 running'],
      jobNames: () => ['j1 running'],
      noticeWaits: () => false,
      run: async () => {},
      sendWaiting: () => undefined,
      stopTurn: () => {
        stopCalls++;
      },
      notice: () => {},
      redact: (text: string) => text,
    };
    const automation = new SessionAutomation(host);
    try {
      automation.set('finish refactor');
      automation.turnStarted({ personAt: 100 });
      const beforePause = automation.note();
      automation.pause('user');
      const afterPause = automation.note();
      return {
        beforePauseNote: beforePause ?? null,
        stopCalls,
        status: savedGoal?.status ?? null,
        mentionsUserPaused: Boolean(
          afterPause?.content.includes('the user paused it'),
        ),
      };
    } finally {
      automation.disarm();
    }
  },

  waitingLoopSurvivesInterrupt() {
    let savedGoal: SessionGoal | undefined;
    const host = {
      sessionId: 's1',
      store: {
        goal: () => savedGoal,
        setGoal: (_id: string, goal: SessionGoal | undefined) => {
          savedGoal = goal;
        },
      },
      model: () => 'test-model',
      context: () => [] as { id: string; role: 'user'; content: string }[],
      ask: async () => {
        throw new Error('unexpected ask');
      },
      writable: () => true,
      messageWaits: () => false,
      busy: () => true,
      jobs: () => ['j1 running'],
      jobNames: () => ['j1 running'],
      noticeWaits: () => false,
      run: async () => {},
      sendWaiting: () => undefined,
      stopTurn: () => {},
      notice: () => {},
      redact: (text: string) => text,
    };
    const automation = new SessionAutomation(host);
    try {
      automation.set('finish refactor');
      automation.loopCommand('10m check status');
      automation.pause('user');
      const interrupted = automation.interrupt('interrupt');
      const loopsAfterInterrupt = automation.view.loops.length;
      const resumed = new SessionAutomation(host);
      try {
        return {
          interrupted,
          loopsAfterInterrupt,
          loopsAfterResume: resumed.view.loops.length,
          goalStatusAfterResume: resumed.view.goal?.status ?? null,
        };
      } finally {
        resumed.disarm();
      }
    } finally {
      automation.disarm();
    }
  },

  async workflowPreviewSecretsAndWecom(_input, repo) {
    const redact = secretRedactor(() => ({
      LAB_ADMIN_PASSWORD: 'admin',
      API_KEY: 'tok-999',
    }));
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === '@wecom/aibot-node-sdk') {
          return {
            url: 'circle-stub:@wecom/aibot-node-sdk',
            shortCircuit: true,
          };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === 'circle-stub:@wecom/aibot-node-sdk') {
          return {
            format: 'module',
            source:
              'export function decryptFile() { throw new Error("unused"); }\nexport class WSClient {}\n',
            shortCircuit: true,
          };
        }
        return nextLoad(url, context);
      },
    });
    let sanitizedWecom = '';
    let sanitizedWecomLong = '';
    const longWecomTail = 'TAIL_' + 'x'.repeat(240) + '_END';
    let integrityNotice = '';
    let stoppedNotice = '';
    try {
      const wecom = await load(repo, 'apps/wecom/adapter.ts');
      sanitizedWecom = wecom.sanitizeLogError(
        new Error(
          'HTTP 401 Authorization: Bearer secret-bearer-999 secret=EXPLICIT_SECRET_XYZ',
        ),
        ['EXPLICIT_SECRET_XYZ'],
      );
      sanitizedWecomLong = wecom.sanitizeLogError(
        new Error(
          `upstream failed secret=EXPLICIT_SECRET_XYZ ${longWecomTail}`,
        ),
        ['EXPLICIT_SECRET_XYZ'],
      );
      integrityNotice = wecom.formatChannelNotice(
        'attachment_integrity_failed',
        '',
      );
      stoppedNotice = wecom.formatChannelNotice(
        'reply_stopped',
        'reply stopped at step "execute"',
      );
    } finally {
      hooks.deregister();
    }
    const { PullRequestReader } = await load(
      repo,
      'apps/desktop/src/workspace/pulls.ts',
    );
    const ghToken = 'ghp_123456789012345678901234567890123456';
    const sha = 'a'.repeat(40);
    const rawLog = `build\tstep\tAuthorization token ${ghToken}\n`;
    const reader = new PullRequestReader(repo, {
      gh: async (args: string[]) => {
        if (args[0] === 'run' && args[1] === 'view' && args[2] === '101') {
          return rawLog;
        }
        if (args[0] === 'run' && args[1] === 'view' && args[2] === '102') {
          throw new Error('run still in progress');
        }
        if (args[0] === 'repo' && args[1] === 'view') {
          return JSON.stringify({
            nameWithOwner: 'example/repo',
            url: 'https://github.com/example/repo',
          });
        }
        if (args[0] === 'api') {
          const path = args[3];
          if (path === 'repos/example/repo/actions/runs/102') {
            return JSON.stringify({
              id: 102,
              run_attempt: 1,
              head_sha: sha,
              status: 'in_progress',
              url: 'https://api.github.com/repos/example/repo/actions/runs/102',
              repository: { full_name: 'example/repo' },
            });
          }
          if (
            path ===
            'repos/example/repo/actions/runs/102/attempts/1/jobs?per_page=100&page=1'
          ) {
            return JSON.stringify({
              total_count: 1,
              jobs: [
                {
                  id: 501,
                  run_id: 102,
                  run_attempt: 1,
                  head_sha: sha,
                  run_url:
                    'https://api.github.com/repos/example/repo/actions/runs/102',
                  url: 'https://api.github.com/repos/example/repo/actions/jobs/501',
                  status: 'completed',
                  conclusion: 'failure',
                  name: 'build',
                },
              ],
            });
          }
          if (path === 'repos/example/repo/actions/jobs/501') {
            return JSON.stringify({
              id: 501,
              run_id: 102,
              run_attempt: 1,
              head_sha: sha,
              run_url:
                'https://api.github.com/repos/example/repo/actions/runs/102',
              url: 'https://api.github.com/repos/example/repo/actions/jobs/501',
              status: 'completed',
              conclusion: 'failure',
              name: 'build',
            });
          }
          if (path === 'repos/example/repo/actions/jobs/501/logs') {
            return rawLog;
          }
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
      },
    });
    const directLogs = await reader.failedLog(101);
    const fallbackLogs = await reader.failedLog(102);
    return {
      preview: workflowOutputPreview(
        'header\nstdin-secret-line\ndone',
        'cat <<EOF\nstdin-secret-line\nEOF',
      ),
      unsubstitutedWithEmpty: redact('device owner=admin key=tok-999', {}),
      unsubstitutedOmitted: redact('device owner=admin key=tok-999'),
      substituted: redact('login admin key=tok-999', {
        LAB_ADMIN_PASSWORD: 'admin',
      }),
      nextUnsubstituted: redact('case record mentions admin', {}),
      wecomKeepsBearer: sanitizedWecom.includes('Bearer secret-bearer-999'),
      wecomRedactsExplicit:
        !sanitizedWecom.includes('EXPLICIT_SECRET_XYZ') &&
        sanitizedWecom.includes('[REDACTED]'),
      wecomKeepsFullLongMessage:
        sanitizedWecomLong.length > 250 &&
        sanitizedWecomLong.includes(longWecomTail) &&
        !sanitizedWecomLong.includes('EXPLICIT_SECRET_XYZ') &&
        sanitizedWecomLong.includes('[REDACTED]'),
      wecomTermsClean:
        integrityNotice === '附件完整性验证失败，请重新上传后再试。' &&
        stoppedNotice.includes('停在步骤“') &&
        !integrityNotice.includes('「') &&
        !stoppedNotice.includes('「'),
      pullsDirectKeepsToken:
        directLogs.text.includes(ghToken) &&
        !directLogs.text.includes('[redacted]'),
      pullsFallbackKeepsToken:
        fallbackLogs.text.includes(ghToken) &&
        !fallbackLogs.text.includes('[redacted]'),
    };
  },

  async workflowMaxConcurrentEnv() {
    const prevEnv = process.env.CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS;
    delete process.env.CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS;
    try {
      return await withTempDir('circle-dec-8-home-', async (home) =>
        withTempDir('circle-dec-8-ws-', async (workspace) => {
          const settings = defaultSettings();
          settings.workflow_agents = 3;
          const runtime = new AgentRuntime({
            home,
            workspace,
            settings,
            model: new ScriptedModel([
              { message: { id: 'm1', role: 'assistant', content: 'ok' } },
            ]),
            headless: true,
            localContext: false,
            run: defaultRunOptions(),
          });
          try {
            const cmd = `node -e "console.log(process.env.CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS ?? 'MISSING')"`;
            const plain = await runtime.jobs.execute(
              cmd,
              { sessionId: runtime.session.id },
              new AbortController().signal,
              10,
            );
            const probe = async (
              workflowExecutionId: string,
              agentId?: string,
            ) =>
              (
                await runtime.jobs.execute(
                  cmd,
                  {
                    sessionId: runtime.session.id,
                    origin: {
                      executionSessionId: runtime.session.id,
                      identity: {
                        sessionId: runtime.session.id,
                        workflowExecutionId,
                        ...(agentId ? { agentId } : {}),
                      },
                    },
                  },
                  new AbortController().signal,
                  10,
                )
              ).output.trim();
            const scriptVal = await probe('w11111111');
            const agentVal = await probe('w11111111', 'agent-1');
            const parentEnvUnmutated =
              process.env.CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS === undefined;
            process.env.CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS = '9';
            const overrideVal = await probe('w22222222');
            return {
              plain: plain.output.trim(),
              scriptVal,
              agentVal,
              parentEnvUnmutated,
              overrideVal,
              helperEnv: workflowCommandEnv(3),
            };
          } finally {
            await runtime.close();
          }
        }),
      );
    } finally {
      if (prevEnv === undefined)
        delete process.env.CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS;
      else process.env.CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS = prevEnv;
    }
  },

  workflowExecuteWholeStdout() {
    return withTempDir('circle-dec-10-data-', async (data) =>
      withTempDir('circle-dec-10-ws-', async (workspace) =>
        withTempDir('circle-dec-10-wf-', async (folder) => {
          const sandbox = new Sandbox(workspace, data);
          const jobs = new JobRegistry(sandbox);
          try {
            let captured:
              | {
                  code: number | null;
                  output: string;
                  stderr: string;
                  timedOut?: boolean;
                }
              | undefined;
            const tools = buildTools(sandbox, {
              jobs,
              rawWorkflowCommand: (ctx) => ctx.callId === 'wf-call-1',
              onWorkflowCommandResult: (_sid, _cid, result) => {
                captured = result;
              },
            });
            const executeTool = tools.find((t) => t.name === 'execute');
            if (!executeTool) throw new Error('execute tool missing');
            const answer = await executeTool.run(
              {
                command: `node -e "process.stdout.write('A'.repeat(95000)); process.stderr.write('ERR-LINE-1\\n')"`,
                timeout: 15,
              },
              {
                sessionId: 's1',
                callId: 'wf-call-1',
                signal: new AbortController().signal,
              },
            );
            const prepared = prepareWorkflowScript(
              `export const meta = { name: 'full-out', description: 'check whole output and stderr' };\nreturn await execute('emit');`,
              'workflow.js',
            );
            const run = new WorkflowRun({
              id: 'w00000001',
              sessionId: 's1',
              prepared,
              folder,
              script: 'workflow.js',
              scriptFile: join(folder, 'script.js'),
              runner: async () => 'unused',
              commandRunner: async () => captured!,
            });
            const parsed = JSON.parse(
              await run.run(new AbortController().signal),
            ) as { code: number; output: string; stderr: string };
            return {
              capturedCode: captured?.code ?? null,
              capturedLength: captured?.output.length ?? -1,
              capturedAllA: captured?.output === 'A'.repeat(95_000),
              capturedStderr: captured?.stderr ?? null,
              answerTruncated: answer.includes('Output continues in'),
              scriptCode: parsed.code,
              scriptLength: parsed.output.length,
              scriptStderr: parsed.stderr,
              hasConcurrency: run.maxConcurrent > 0,
            };
          } finally {
            jobs.close();
          }
        }),
      ),
    );
  },

  remoteBotPendingApprovalRestart() {
    const runScenario = (decision: 'approve' | 'reject') =>
      withTempDir(`circle-dec-bot-10-${decision}-`, async (home) => {
        let release!: () => void;
        const asked = new Promise<void>((resolve) => {
          release = resolve;
        });
        let approvalResult: string | undefined;
        const bot1 = new RemoteBot(
          home,
          async (_h, _c, _m, _s, _t, _test, control) => {
            if (control)
              approvalResult = await control.requestApproval(
                'execute',
                'run destructive command',
                { command: 'echo hi' },
              );
            return 'done';
          },
        );
        let bot1Closed = false;
        try {
          bot1.configure(botConfig);
          const conv = bot1.run(
            'owner-a',
            { action: 'new', request: 'new-1' },
            botConfig,
            undefined,
            true,
          );
          bot1.run(
            'owner-a',
            {
              action: 'send',
              conversation: conv.conversation,
              request: 'req-1',
              text: 'go',
            },
            botConfig,
            undefined,
            true,
          );
          let sawApproval = false;
          for (let i = 0; i < 100; i++) {
            const h = bot1.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            if (h.pending_interaction?.kind === 'approval') {
              sawApproval = true;
              release();
              break;
            }
            await new Promise((r) => setTimeout(r, 10));
          }
          if (!sawApproval)
            throw new Error('pending approval was not persisted');
          await asked;
          const before = bot1.run(
            'owner-a',
            { action: 'history', conversation: conv.conversation, after: 0 },
            botConfig,
          );
          const approvalId = before.pending_interaction!.id;
          await bot1.close();
          bot1Closed = true;

          const seenCalls: Array<{ text: string; notes: string[] }> = [];
          const bot2 = new RemoteBot(
            home,
            async (_h, _c, messages, _s, _t, _test, control) => {
              const text = messages
                .map((m) => (typeof m.content === 'string' ? m.content : ''))
                .join('\n');
              seenCalls.push({ text, notes: control?.notes ?? [] });
              return `reply:${seenCalls.length}`;
            },
            {},
          );
          try {
            const after = bot2.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            const qs = bot2.run(
              'owner-a',
              { action: 'queue_status', conversation: conv.conversation },
              botConfig,
            );
            const followUpText =
              decision === 'approve' ? 'second' : 'after-reject';
            const queuedFollowUp = bot2.run(
              'owner-a',
              {
                action: 'send',
                conversation: conv.conversation,
                request: 'req-2',
                text: followUpText,
              },
              botConfig,
              undefined,
              true,
            );
            const ranWhileBlocked = seenCalls.length;
            const decided = bot2.run(
              'owner-a',
              {
                action: 'approve',
                conversation: conv.conversation,
                approval_id: approvalId,
                decision,
              },
              botConfig,
            );
            const replayed = bot2.run(
              'owner-a',
              {
                action: 'approve',
                conversation: conv.conversation,
                approval_id: approvalId,
                decision,
              },
              botConfig,
            );
            const expectedCalls = decision === 'approve' ? 2 : 1;
            for (let i = 0; i < 200; i++) {
              if (seenCalls.length >= expectedCalls) break;
              await new Promise((r) => setTimeout(r, 10));
            }
            const finalHistory = bot2.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            const rejectNotice = finalHistory.events.find(
              (ev) => ev.code === 'approval_rejected',
            );
            return {
              resolvedBeforeRestart: approvalResult ?? null,
              afterRestartPendingKind: after.pending_interaction?.kind ?? null,
              sameApprovalId: after.pending_interaction?.id === approvalId,
              afterRestartStatus:
                after.approvals.find((a) => a.id === approvalId)?.status ??
                null,
              queueStatus: 'status' in qs ? qs.status : null,
              followUpQueued: Boolean(queuedFollowUp.queued),
              ranWhileBlocked,
              decidedStatus: decided.status,
              replayedStatus: replayed.status,
              finalPending: finalHistory.pending_interaction,
              finalStatus:
                finalHistory.approvals.find((a) => a.id === approvalId)
                  ?.status ?? null,
              callCount: seenCalls.length,
              resumedHasNote:
                decision === 'approve'
                  ? seenCalls.some((c) =>
                      c.notes.some((note) =>
                        note.includes(
                          `Approval ${approvalId} for tool execute was decided (approved, decision=approve).`,
                        ),
                      ),
                    )
                  : !seenCalls.some((c) =>
                      c.notes.some((note) => note.includes(approvalId)),
                    ),
              followUpDrained: seenCalls.some((c) =>
                c.text.includes(followUpText),
              ),
              rejectNoticeMentionsRestart:
                decision === 'reject'
                  ? Boolean(
                      rejectNotice?.text.includes('closed after host restart'),
                    )
                  : false,
            };
          } finally {
            await bot2.close();
          }
        } finally {
          if (!bot1Closed) await bot1.close();
        }
      });
    const runNonBlockingStoppedR2 = () =>
      withTempDir('circle-dec-bot-10-nonblocking-', async (home) => {
        let approvalId = '';
        const bot1 = new RemoteBot(
          home,
          async (_h, _c, _m, _s, _t, _test, control) => {
            if (control) {
              void control.requestApproval(
                'execute',
                'background advisory check',
                { command: 'echo bg' },
                { blocking: false },
              );
            }
            return 'r1-done';
          },
        );
        let bot1Closed = false;
        try {
          bot1.configure(botConfig);
          const conv = bot1.run(
            'owner-a',
            { action: 'new', request: 'new-nb' },
            botConfig,
            undefined,
            true,
          );
          bot1.run(
            'owner-a',
            {
              action: 'send',
              conversation: conv.conversation,
              request: 'req-1',
              text: 'r1-go',
            },
            botConfig,
            undefined,
            true,
          );
          for (let i = 0; i < 100; i++) {
            const h = bot1.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            const pending = h.approvals.find((a) => a.status === 'pending');
            const r1Done = h.events.some(
              (ev) => ev.request === 'req-1' && ev.role === 'assistant',
            );
            if (pending && r1Done) {
              approvalId = pending.id;
              break;
            }
            await new Promise((r) => setTimeout(r, 10));
          }
          if (!approvalId)
            throw new Error('non-blocking pending approval was not persisted');
          const db = new DatabaseSync(join(home, 'chat.sqlite'), {
            readOnly: true,
          });
          let blockingInDb = -1;
          try {
            const row = db
              .prepare('SELECT blocking FROM approval WHERE id=?')
              .get(approvalId) as { blocking: number } | undefined;
            blockingInDb = row?.blocking ?? -1;
          } finally {
            db.close();
          }
          await bot1.close();
          bot1Closed = true;

          let r2Started!: () => void;
          const r2StartedPromise = new Promise<void>((resolve) => {
            r2Started = resolve;
          });
          const seenCalls: Array<{ text: string; notes: string[] }> = [];
          const bot2 = new RemoteBot(
            home,
            async (_h, _c, messages, signal, _t, _test, control) => {
              const text = messages
                .map((m) => (typeof m.content === 'string' ? m.content : ''))
                .join('\n');
              seenCalls.push({ text, notes: control?.notes ?? [] });
              if (text.includes('dec-stop-me')) {
                r2Started();
                await new Promise<void>((_, reject) => {
                  signal.addEventListener(
                    'abort',
                    () => reject(signal.reason ?? new Error('aborted')),
                    { once: true },
                  );
                });
              }
              return `reply:${seenCalls.length}`;
            },
            {},
          );
          try {
            bot2.configure(botConfig);
            bot2.run(
              'owner-a',
              {
                action: 'send',
                conversation: conv.conversation,
                request: 'req-2',
                text: 'dec-stop-me',
              },
              botConfig,
              undefined,
              true,
            );
            await r2StartedPromise;
            bot2.run(
              'owner-a',
              {
                action: 'stop',
                conversation: conv.conversation,
                request: 'req-2',
              },
              botConfig,
            );
            let r2StopNotice = false;
            for (let i = 0; i < 100; i++) {
              const h = bot2.run(
                'owner-a',
                {
                  action: 'history',
                  conversation: conv.conversation,
                  after: 0,
                },
                botConfig,
              );
              if (
                h.events.some(
                  (ev) => ev.request === 'req-2' && ev.code === 'reply_stopped',
                )
              ) {
                r2StopNotice = true;
                break;
              }
              await new Promise((r) => setTimeout(r, 10));
            }
            const callsBeforeApprove = seenCalls.length;
            const decided = bot2.run(
              'owner-a',
              {
                action: 'approve',
                conversation: conv.conversation,
                approval_id: approvalId,
                decision: 'approve',
              },
              botConfig,
            );
            await new Promise((r) => setTimeout(r, 50));
            const qs = bot2.run(
              'owner-a',
              { action: 'queue_status', conversation: conv.conversation },
              botConfig,
            );
            const finalHistory = bot2.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            return {
              blockingInDb,
              r2StopNotice,
              callsBeforeApprove,
              callsAfterApprove: seenCalls.length,
              queueStatusAfterApprove: 'status' in qs ? qs.status : null,
              finalApprovalStatus:
                finalHistory.approvals.find((a) => a.id === approvalId)
                  ?.status ?? decided.status,
            };
          } finally {
            await bot2.close();
          }
        } finally {
          if (!bot1Closed) await bot1.close();
        }
      });

    const runBlockingWithQueued = (decision: 'approve' | 'reject') =>
      withTempDir(`circle-dec-bot-10-queued-${decision}-`, async (home) => {
        let release!: () => void;
        const asked = new Promise<void>((resolve) => {
          release = resolve;
        });
        const bot1 = new RemoteBot(
          home,
          async (_h, _c, _m, _s, _t, _test, control) => {
            if (control) {
              control.reportStep('apply-change', ['prepare']);
              await control.requestApproval('execute', 'run blocking step', {
                command: 'echo block',
              });
            }
            return 'done';
          },
        );
        let bot1Closed = false;
        try {
          bot1.configure(botConfig);
          const conv = bot1.run(
            'owner-a',
            { action: 'new', request: 'new-q' },
            botConfig,
            undefined,
            true,
          );
          bot1.run(
            'owner-a',
            {
              action: 'send',
              conversation: conv.conversation,
              request: 'req-1',
              text: 'r1-blocking',
            },
            botConfig,
            undefined,
            true,
          );
          let approvalId = '';
          for (let i = 0; i < 100; i++) {
            const h = bot1.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            if (h.pending_interaction?.kind === 'approval') {
              approvalId = h.pending_interaction.id;
              break;
            }
            await new Promise((r) => setTimeout(r, 10));
          }
          if (!approvalId)
            throw new Error('blocking approval was not persisted');
          const queuedR2 = bot1.run(
            'owner-a',
            {
              action: 'send',
              conversation: conv.conversation,
              request: 'req-2',
              text: 'queued-before-restart',
            },
            botConfig,
            undefined,
            true,
          );
          release();
          await asked;
          await bot1.close();
          bot1Closed = true;

          const seenCalls: Array<{ text: string; notes: string[] }> = [];
          const bot2 = new RemoteBot(
            home,
            async (_h, _c, messages, _s, _t, _test, control) => {
              const text = messages
                .map((m) => (typeof m.content === 'string' ? m.content : ''))
                .join('\n');
              seenCalls.push({ text, notes: control?.notes ?? [] });
              return `reply:${seenCalls.length}`;
            },
            {},
          );
          try {
            const after = bot2.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            const r2PromotedQueuedNotice = after.events.some(
              (ev) =>
                ev.request === 'req-2' && ev.code === 'host_restarted_queued',
            );
            const decided = bot2.run(
              'owner-a',
              {
                action: 'approve',
                conversation: conv.conversation,
                approval_id: approvalId,
                decision,
              },
              botConfig,
            );
            const expectedRequest = decision === 'reject' ? 'req-2' : 'req-1';
            for (let i = 0; i < 200; i++) {
              const h = bot2.run(
                'owner-a',
                {
                  action: 'history',
                  conversation: conv.conversation,
                  after: 0,
                },
                botConfig,
              );
              if (
                h.events.some(
                  (ev) =>
                    ev.request === expectedRequest && ev.role === 'assistant',
                )
              )
                break;
              await new Promise((r) => setTimeout(r, 10));
            }
            const finalHistory = bot2.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            const firstNotes = seenCalls[0]?.notes ?? [];
            return {
              queuedBeforeRestart: Boolean(queuedR2.queued),
              sameApprovalId: after.pending_interaction?.id === approvalId,
              r2PromotedQueuedNotice,
              approvalStatus:
                finalHistory.approvals.find((a) => a.id === approvalId)
                  ?.status ?? decided.status,
              finalPending: finalHistory.pending_interaction,
              callCount: seenCalls.length,
              assistantRequests: finalHistory.events
                .filter((ev) => ev.role === 'assistant')
                .map((ev) => ev.request),
              firstCallHasR2Text: Boolean(
                seenCalls[0]?.text.includes('queued-before-restart'),
              ),
              resumedHasR1Progress:
                decision === 'approve'
                  ? firstNotes.some(
                      (note) =>
                        note.includes(
                          'Steps that had finished before: prepare.',
                        ) &&
                        note.includes(
                          'The step under way when it was cut off: apply-change;',
                        ),
                    )
                  : false,
              resumedHasApprovalNote:
                decision === 'approve'
                  ? firstNotes.some((note) =>
                      note.includes(
                        `Approval ${approvalId} for tool execute was decided (approved, decision=approve).`,
                      ),
                    )
                  : false,
            };
          } finally {
            await bot2.close();
          }
        } finally {
          if (!bot1Closed) await bot1.close();
        }
      });

    const runConcurrentBlockingRejectThenApprove = () =>
      withTempDir('circle-dec-bot-10-dual-reject-approve-', async (home) => {
        const bot1 = new RemoteBot(
          home,
          async (_h, _c, _m, _s, _t, _test, control) => {
            if (control) {
              control.reportStep('apply-change', ['prepare']);
              await Promise.all([
                control.requestApproval('execute', 'step one', {
                  command: 'echo one',
                }),
                control.requestApproval('execute', 'step two', {
                  command: 'echo two',
                }),
              ]);
            }
            return 'done';
          },
        );
        let bot1Closed = false;
        try {
          bot1.configure(botConfig);
          const conv = bot1.run(
            'owner-a',
            { action: 'new', request: 'new-dual' },
            botConfig,
            undefined,
            true,
          );
          bot1.run(
            'owner-a',
            {
              action: 'send',
              conversation: conv.conversation,
              request: 'req-1',
              text: 'r1-dual-blocking',
            },
            botConfig,
            undefined,
            true,
          );
          let approvalIds: string[] = [];
          for (let i = 0; i < 100; i++) {
            const h = bot1.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            const pending = h.approvals
              .filter((a) => a.status === 'pending')
              .map((a) => a.id);
            if (pending.length === 2) {
              approvalIds = pending;
              break;
            }
            await new Promise((r) => setTimeout(r, 10));
          }
          if (approvalIds.length !== 2)
            throw new Error('two blocking approvals were not persisted');
          const queuedR2 = bot1.run(
            'owner-a',
            {
              action: 'send',
              conversation: conv.conversation,
              request: 'req-2',
              text: 'queued-after-dual',
            },
            botConfig,
            undefined,
            true,
          );
          await bot1.close();
          bot1Closed = true;

          const seenCalls: Array<{ text: string; notes: string[] }> = [];
          const bot2 = new RemoteBot(
            home,
            async (_h, _c, messages, _s, _t, _test, control) => {
              const text = messages
                .map((m) => (typeof m.content === 'string' ? m.content : ''))
                .join('\n');
              seenCalls.push({ text, notes: control?.notes ?? [] });
              return `reply:${seenCalls.length}`;
            },
            {},
          );
          try {
            bot2.run(
              'owner-a',
              {
                action: 'approve',
                conversation: conv.conversation,
                approval_id: approvalIds[0]!,
                decision: 'reject',
              },
              botConfig,
            );
            bot2.run(
              'owner-a',
              {
                action: 'approve',
                conversation: conv.conversation,
                approval_id: approvalIds[1]!,
                decision: 'approve',
              },
              botConfig,
            );
            for (let i = 0; i < 200; i++) {
              const h = bot2.run(
                'owner-a',
                {
                  action: 'history',
                  conversation: conv.conversation,
                  after: 0,
                },
                botConfig,
              );
              if (h.events.some((ev) => ev.role === 'assistant')) break;
              await new Promise((r) => setTimeout(r, 10));
            }
            const finalHistory = bot2.run(
              'owner-a',
              { action: 'history', conversation: conv.conversation, after: 0 },
              botConfig,
            );
            const firstNotes = seenCalls[0]?.notes ?? [];
            return {
              queuedBeforeRestart: Boolean(queuedR2.queued),
              finalPending: finalHistory.pending_interaction,
              callCount: seenCalls.length,
              assistantRequests: finalHistory.events
                .filter((ev) => ev.role === 'assistant')
                .map((ev) => ev.request),
              resumedHasR1Progress: firstNotes.some(
                (note) =>
                  note.includes('Steps that had finished before: prepare.') ||
                  note.includes('apply-change'),
              ),
            };
          } finally {
            await bot2.close();
          }
        } finally {
          if (!bot1Closed) await bot1.close();
        }
      });

    return Promise.all([
      runScenario('approve'),
      runScenario('reject'),
      runNonBlockingStoppedR2(),
      runBlockingWithQueued('reject'),
      runBlockingWithQueued('approve'),
      runConcurrentBlockingRejectThenApprove(),
    ]).then(
      ([
        approved,
        rejected,
        nonBlockingDoesNotResumeStoppedR2,
        blockingWithQueuedRejectWakesR2,
        blockingWithQueuedApproveResumesR1WithProgress,
        concurrentBlockingRejectThenApproveDoesNotResurrectR1,
      ]) => ({
        approved,
        rejected,
        nonBlockingDoesNotResumeStoppedR2,
        blockingWithQueuedRejectWakesR2,
        blockingWithQueuedApproveResumesR1WithProgress,
        concurrentBlockingRejectThenApproveDoesNotResurrectR1,
      }),
    );
  },

  remoteBotCacheKey() {
    return withTempDir('circle-dec-bot-13-', async (home) => {
      const seenCacheKeys: Array<string | undefined> = [];
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const bot = new RemoteBot(
        home,
        async (_h, _c, _m, _s, _t, _test, _control, cacheKey) => {
          seenCacheKeys.push(cacheKey);
          finish();
          return 'ok';
        },
      );
      try {
        bot.configure(botConfig);
        const conv = bot.run(
          'owner-a',
          { action: 'new', request: 'new-key' },
          botConfig,
          undefined,
          true,
        );
        bot.run(
          'owner-a',
          {
            action: 'send',
            conversation: conv.conversation,
            request: 'req-key',
            text: 'hi',
          },
          botConfig,
          undefined,
          true,
        );
        await done;
        return {
          matchesConversationId:
            seenCacheKeys.length === 1 &&
            seenCacheKeys[0] === conv.conversation,
        };
      } finally {
        await bot.close();
      }
    });
  },

  pendingDeleteListAndUnsentImages() {
    return withTempDir('circle-dec-17-home-', async (home) =>
      withTempDir('circle-dec-17-ws-', async (workspace) => {
        const makeRuntime = () =>
          new AgentRuntime({
            home,
            workspace,
            settings: defaultSettings(),
            model: new ScriptedModel([]),
            headless: true,
            localContext: false,
            run: defaultRunOptions(),
          });
        const rt1 = makeRuntime();
        const project = rt1.sandbox.offloadRoot!;
        const offloadDir = join(project, 'large_tool_results');
        const pastedDir = join(project, 'pasted_images');
        mkdirSync(offloadDir, { recursive: true });
        mkdirSync(pastedDir, { recursive: true });
        const resultName = 'a'.repeat(24) + '.txt';
        const resultFile = join(offloadDir, resultName);
        writeFileSync(resultFile, 'big tool result');
        const unsentToDiscard = join(pastedDir, '0123456789abcdef.png');
        const unsentWithSession = join(pastedDir, 'fedcba9876543210.png');
        writeFileSync(unsentToDiscard, 'img1');
        writeFileSync(unsentWithSession, 'img2');
        rt1.store.append(rt1.session.id, [
          {
            id: 'm1',
            role: 'tool',
            tool_call_id: 'c1',
            name: 'execute',
            content: `it was kept in full in /large_tool_results/${resultName}`,
          },
        ]);
        rt1.trackUnsentImage(unsentToDiscard, rt1.session.id);
        rt1.trackUnsentImage(unsentWithSession, rt1.session.id);
        const discarded = rt1.discardUnsentImage(
          unsentToDiscard,
          rt1.session.id,
        );
        const discardedGone = !existsSync(unsentToDiscard);
        rt1.store.namedFiles = () => Promise.reject(new Error('sqlite busy'));
        await rt1.deleteSession();
        const pendingExists = existsSync(pendingDeletesPath(home));
        const kept = loadPendingDeletes(home);
        const keptDuringFailure =
          existsSync(resultFile) && existsSync(unsentWithSession);

        const rt2 = makeRuntime();
        let flushed: { finished: number; kept: number };
        let pendingAfterFlush: number;
        try {
          flushed = await rt2.flushPendingDeletes();
          pendingAfterFlush = loadPendingDeletes(home).length;
        } finally {
          await rt2.close();
        }

        // Permission errors (EACCES) must throw on read/save/remove without creating .corrupt-* or modifying the valid file.
        const ioHome = join(home, 'io-error-case');
        mkdirSync(ioHome, { recursive: true });
        const validPendingRaw = JSON.stringify([
          {
            id: 'keep-1',
            sessions: ['s0'],
            files: [],
            unsentImages: [],
            projects: workspace,
          },
        ]);
        const ioPath = pendingDeletesPath(ioHome);
        writeFileSync(ioPath, validPendingRaw, {
          encoding: 'utf8',
          mode: 0o600,
        });
        const errnoOf = (fn: () => unknown): string | null => {
          try {
            fn();
            return null;
          } catch (error) {
            return (error as NodeJS.ErrnoException)?.code ?? String(error);
          }
        };
        let ioReadErrno: string | null = null;
        let ioSaveErrno: string | null = null;
        let ioRemoveErrno: string | null = null;
        if (permissionsHold) {
          chmodSync(ioPath, 0o000);
          try {
            ioReadErrno = errnoOf(() => readPendingDeletes(ioHome));
            ioSaveErrno = errnoOf(() =>
              savePendingDelete(ioHome, {
                id: 'new-io',
                sessions: ['s2'],
                files: [],
                unsentImages: [],
                projects: workspace,
              }),
            );
            ioRemoveErrno = errnoOf(() =>
              removePendingDelete(ioHome, 'keep-1'),
            );
          } finally {
            chmodSync(ioPath, 0o600);
          }
        }
        const ioCorruptCount = readdirSync(ioHome).filter((n) =>
          n.startsWith('pending-deletes.corrupt-'),
        ).length;
        const ioOriginalIntact =
          readFileSync(ioPath, 'utf8') === validPendingRaw;

        // Corrupt pending-deletes.json must fail without clobbering, and savePendingDelete preserves raw bytes under lock.
        const corruptHome = join(home, 'corrupt-case');
        mkdirSync(corruptHome, { recursive: true });
        const rawCorrupt = '{corrupt-bytes';
        writeFileSync(pendingDeletesPath(corruptHome), rawCorrupt, 'utf8');
        const readCorrupt = readPendingDeletes(corruptHome);
        const throwsOf = async (fn: () => unknown) => {
          try {
            await fn();
            return false;
          } catch {
            return true;
          }
        };
        const loadThrows = await throwsOf(() =>
          loadPendingDeletes(corruptHome),
        );
        const removeThrows = await throwsOf(() =>
          removePendingDelete(corruptHome, 'x'),
        );
        const flushThrows = await throwsOf(() =>
          flushPendingDeletes(corruptHome, async () => new Set()),
        );
        const unchangedBeforeSave =
          readFileSync(pendingDeletesPath(corruptHome), 'utf8') === rawCorrupt;
        savePendingDelete(corruptHome, {
          id: 'new-1',
          sessions: ['s1'],
          files: [],
          unsentImages: [],
          projects: workspace,
        });
        const backupName = readdirSync(corruptHome).find((n) =>
          n.startsWith('pending-deletes.corrupt-'),
        );
        const corruptBackupExact = Boolean(
          backupName &&
          readFileSync(join(corruptHome, backupName), 'utf8') === rawCorrupt,
        );
        const savedAfterCorrupt = loadPendingDeletes(corruptHome).map(
          (e) => e.id,
        );

        // Real SessionApp pasted image lifecycle: esc esc -> ctrl+y -> submit -> overwrite -> deleteSession, zero .owners.json.
        const appHome = join(home, 'app-case');
        const appWs = join(workspace, 'app-ws');
        mkdirSync(appHome, { recursive: true });
        mkdirSync(appWs, { recursive: true });
        const app = new SessionApp(appWs, appHome, defaultSettings());
        const appModel = new ScriptedModel([
          { message: { id: 'm1', role: 'assistant', content: 'seen image' } },
        ]);
        const appRuntime = new AgentRuntime({
          home: appHome,
          workspace: appWs,
          settings: defaultSettings(),
          model: appModel,
          headless: true,
          localContext: false,
          run: defaultRunOptions(),
        });
        const appPastedDir = join(
          appRuntime.sandbox.offloadRoot!,
          'pasted_images',
        );
        mkdirSync(appPastedDir, { recursive: true });
        const png1 = join(appPastedDir, '1111111111111111.png');
        const png2 = join(appPastedDir, '2222222222222222.png');
        const png3 = join(appPastedDir, '3333333333333333.png');
        writeFileSync(png1, 'png1');
        writeFileSync(png2, 'png2');
        writeFileSync(png3, 'png3');
        const internals = app as unknown as {
          runtime: AgentRuntime | undefined;
          view: {
            runtime?: AgentRuntime;
            stashedImages?: Set<string>;
            unsentImages?: Set<string>;
            interactions: { close(): void };
            selection: { close(): void };
            flashTimer?: NodeJS.Timeout;
          };
          composer: {
            attach(path: string): void;
            modelText(text: string): string;
          };
          recordUnsentImage(view: unknown, path: string): void;
          handle(event: { type: 'key'; key: string; char: string }): void;
          deleteSession(id: string): Promise<boolean>;
          repaint: () => void;
          input: { close(): void };
          theme: { close(): void };
          selection: { close(): void };
          terminalStatus: { close(): void };
          views: Map<AgentRuntime, unknown>;
          sessions?: { close(): Promise<void> };
        };
        let resolveSend!: () => void;
        let sendSettled = false;
        const sendDone = new Promise<void>((resolve) => {
          resolveSend = resolve;
        });
        internals.repaint = () => {
          if (
            !sendSettled &&
            appModel.requests.length >= 1 &&
            !appRuntime.busy
          ) {
            sendSettled = true;
            resolveSend();
          }
        };
        internals.runtime = appRuntime;
        let appDeleted = false;
        let png1AfterEscEsc = false;
        let ownersAfterAttach = true;
        let restoredByCtrlY = false;
        let ctrlYModelTextHasPng1 = false;
        let ctrlYKeepsStashedForKillBuffer = false;
        let ctrlYKeepsPng1Unsent = false;
        let png1AfterCtrlC = false;
        let secondCtrlYModelTextHasPng1 = false;
        let modelReceivedPng1 = false;
        let png1KeptAfterSend = false;
        let viewUnsentEmptyAfterSend = false;
        let viewStashedEmptyAfterSend = false;
        let runtimeUnsentEmptyAfterSend = false;
        let png2AfterEscEsc = false;
        let png2AfterOverwrite = true;
        let stashedClearedAfterOverwrite = false;
        let png3AfterEscEsc = false;
        let png3AfterDelete = true;
        let ownersAfterDelete = true;
        try {
          internals.recordUnsentImage(internals.view, png1);
          internals.composer.attach(png1);
          ownersAfterAttach = existsSync(join(appPastedDir, '.owners.json'));
          internals.handle({ type: 'key', key: 'escape', char: '' });
          internals.handle({ type: 'key', key: 'escape', char: '' });
          png1AfterEscEsc = existsSync(png1);
          internals.handle({ type: 'key', key: 'ctrl+y', char: '' });
          restoredByCtrlY = app.state.draft.includes('[Image #');
          ctrlYModelTextHasPng1 = internals.composer
            .modelText(app.state.draft)
            .includes(png1);
          ctrlYKeepsStashedForKillBuffer = Boolean(
            internals.view.stashedImages?.has(png1),
          );
          ctrlYKeepsPng1Unsent = Boolean(
            internals.view.unsentImages?.has(png1),
          );

          // ctrl+c clears the draft while killedPastes still references png1; a second ctrl+y must not ENOENT.
          internals.handle({ type: 'key', key: 'ctrl+c', char: '' });
          png1AfterCtrlC = existsSync(png1);
          internals.handle({ type: 'key', key: 'ctrl+y', char: '' });
          secondCtrlYModelTextHasPng1 = internals.composer
            .modelText(app.state.draft)
            .includes(png1);

          internals.handle({ type: 'key', key: 'enter', char: '' });
          let sendTimer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              sendDone,
              new Promise<void>((resolve) => {
                sendTimer = setTimeout(resolve, 2000);
              }),
            ]);
          } finally {
            if (sendTimer) clearTimeout(sendTimer);
          }
          modelReceivedPng1 = JSON.stringify(
            appModel.requests[0]?.messages ?? [],
          ).includes(JSON.stringify(png1).slice(1, -1));
          png1KeptAfterSend = existsSync(png1);
          viewUnsentEmptyAfterSend =
            (internals.view.unsentImages?.size ?? 0) === 0;
          viewStashedEmptyAfterSend =
            internals.view.stashedImages === undefined;
          runtimeUnsentEmptyAfterSend =
            (
              appRuntime as unknown as {
                unsentImagesFor(ids: readonly string[]): string[];
              }
            ).unsentImagesFor([appRuntime.session.id]).length === 0;

          internals.recordUnsentImage(internals.view, png2);
          internals.composer.attach(png2);
          internals.handle({ type: 'key', key: 'escape', char: '' });
          internals.handle({ type: 'key', key: 'escape', char: '' });
          png2AfterEscEsc = existsSync(png2);
          for (const ch of 'hello') {
            internals.handle({ type: 'key', key: ch, char: ch });
          }
          internals.handle({ type: 'key', key: 'ctrl+w', char: '' });
          png2AfterOverwrite = existsSync(png2);
          stashedClearedAfterOverwrite =
            internals.view.stashedImages === undefined;

          internals.recordUnsentImage(internals.view, png3);
          internals.composer.attach(png3);
          internals.handle({ type: 'key', key: 'escape', char: '' });
          internals.handle({ type: 'key', key: 'escape', char: '' });
          png3AfterEscEsc = existsSync(png3);
          await internals.deleteSession(appRuntime.session.id);
          appDeleted = true;
          await internals.sessions?.close();
          png3AfterDelete = existsSync(png3);
          ownersAfterDelete = existsSync(join(appPastedDir, '.owners.json'));
        } finally {
          for (const view of internals.views.values()) {
            const v = view as {
              interactions?: { close(): void };
              selection?: { close(): void };
              flashTimer?: NodeJS.Timeout;
            };
            v.interactions?.close();
            v.selection?.close();
            if (v.flashTimer) clearTimeout(v.flashTimer);
          }
          internals.view.interactions.close();
          internals.view.selection.close();
          if (internals.view.flashTimer)
            clearTimeout(internals.view.flashTimer);
          internals.input.close();
          internals.theme.close();
          internals.selection.close();
          internals.terminalStatus.close();
          if (!appDeleted) await appRuntime.close();
        }

        const result = {
          discarded,
          discardedGone,
          pendingExists,
          pendingCount: kept.length,
          keptListsResult: Boolean(
            kept[0]?.files.includes(`/large_tool_results/${resultName}`),
          ),
          keptListsUnsent: Boolean(
            kept[0]?.unsentImages.includes(unsentWithSession),
          ),
          keptDuringFailure,
          flushed,
          pendingAfterFlush,
          resultGoneAfterFlush: !existsSync(resultFile),
          unsentGoneAfterFlush: !existsSync(unsentWithSession),
          ioReadErrno,
          ioSaveErrno,
          ioRemoveErrno,
          ioCorruptCount,
          ioOriginalIntact,
          corruptHasError: Boolean(readCorrupt.error),
          loadThrows,
          removeThrows,
          flushThrows,
          unchangedBeforeSave,
          corruptBackupExact,
          savedAfterCorrupt,
          ownersAfterAttach,
          png1AfterEscEsc,
          restoredByCtrlY,
          ctrlYModelTextHasPng1,
          ctrlYKeepsStashedForKillBuffer,
          ctrlYKeepsPng1Unsent,
          png1AfterCtrlC,
          secondCtrlYModelTextHasPng1,
          modelReceivedPng1,
          png1KeptAfterSend,
          viewUnsentEmptyAfterSend,
          viewStashedEmptyAfterSend,
          runtimeUnsentEmptyAfterSend,
          png2AfterEscEsc,
          png2AfterOverwrite,
          stashedClearedAfterOverwrite,
          png3AfterEscEsc,
          png3AfterDelete,
          ownersAfterDelete,
        };
        if (!permissionsHold) {
          if (
            !result.modelReceivedPng1 ||
            !result.corruptBackupExact ||
            !result.keptDuringFailure ||
            !result.resultGoneAfterFlush ||
            !result.unsentGoneAfterFlush ||
            result.ownersAfterAttach ||
            result.ownersAfterDelete ||
            !result.png1AfterEscEsc ||
            !result.png1KeptAfterSend ||
            result.png2AfterOverwrite ||
            result.png3AfterDelete
          )
            throw new Error(
              `non-permission pending-delete checks failed: ${JSON.stringify(result)}`,
            );
          return { skipped: 'permissions-do-not-hold' };
        }
        return result;
      }),
    );
  },

  endedRunsSevenDayRetention() {
    return withTempDir('circle-dec-19-', async (data) => {
      const deadPid = 999_999_999;
      const recentBegan = Date.now() - 2 * DAY;
      const oldBegan = Date.now() - 10 * DAY;
      const setAge = (filePath: string, ageMs: number) => {
        const when = new Date(Date.now() - ageMs);
        utimesSync(filePath, when, when);
      };
      const mkRun = (name: string, logAgeMs: number, withStderr = false) => {
        const out = join(data, OUTPUT_FOLDER, name);
        mkdirSync(out, { recursive: true });
        mkdirSync(join(data, SCRATCH_FOLDER, name), { recursive: true });
        mkdirSync(join(data, KEY_FOLDER, name), { recursive: true });
        writeFileSync(join(out, 'owners'), '1 s1\n');
        const log = join(out, 'run-1.log');
        writeFileSync(log, 'out');
        setAge(log, logAgeMs);
        if (withStderr) {
          const errLog = join(out, 'run-1.stderr.log');
          writeFileSync(errLog, 'err');
          setAge(errLog, logAgeMs);
        }
      };
      const twoDays = `${deadPid}-${recentBegan}-aa`;
      const beganOldEndedRecent = `${deadPid}-${oldBegan}-bb`;
      const expired = `${deadPid}-${oldBegan}-cc`;
      const stillOpen = `${deadPid}-${oldBegan}-dd`;
      mkRun(twoDays, 2 * DAY);
      mkRun(beganOldEndedRecent, 3 * DAY);
      mkRun(expired, 8 * DAY, true);
      mkRun(stillOpen, 8 * DAY);
      openRun(stillOpen, () => new Set(['run-1.log']));
      try {
        const found = endedRuns(data).sort();
        const expected = [
          join(data, KEY_FOLDER, expired),
          join(data, OUTPUT_FOLDER, expired),
          join(data, SCRATCH_FOLDER, expired),
        ].sort();
        await discardOutput(
          data,
          (_conv, ended) => ended < Date.now() - 7 * DAY,
        );
        return {
          endedMatchesExpiredOnly:
            JSON.stringify(found) === JSON.stringify(expected),
          expiredOutGone: !existsSync(join(data, OUTPUT_FOLDER, expired)),
          expiredScratchGone: !existsSync(join(data, SCRATCH_FOLDER, expired)),
          beganOldEndedRecentKept: existsSync(
            join(data, OUTPUT_FOLDER, beganOldEndedRecent),
          ),
          twoDaysKept: existsSync(join(data, OUTPUT_FOLDER, twoDays)),
          stillOpenKept: existsSync(join(data, OUTPUT_FOLDER, stillOpen)),
        };
      } finally {
        closeRun(stillOpen);
      }
    });
  },

  remoteBotGenericFiles() {
    return withTempDir('circle-dec-bot-34-', async (home) => {
      const bot = new RemoteBot(home, async () => 'ok', {});
      try {
        bot.configure(botConfig);
        const conv = bot.run(
          'owner-a',
          { action: 'new', request: 'new-34' },
          botConfig,
          undefined,
          true,
        );
        const attachText = Buffer.from('hello attachment');
        const sha = createHash('sha256').update(attachText).digest('hex');
        const fileDir = join(
          home,
          'files',
          createHash('sha256').update('owner-a').digest('hex'),
        );
        mkdirSync(fileDir, { recursive: true });
        writeFileSync(join(fileDir, sha), attachText);
        bot.run(
          'owner-a',
          {
            action: 'send',
            conversation: conv.conversation,
            request: 'req-34',
            text: 'attached report',
            files: [
              { name: 'report.txt', sha256: sha, size: attachText.length },
            ],
          },
          botConfig,
          undefined,
          true,
        );
        const listed = bot.run(
          'owner-a',
          { action: 'list_conversations', file: 'report.txt' },
          botConfig,
        );
        const db = new DatabaseSync(join(home, 'chat.sqlite'), {
          readOnly: true,
        });
        try {
          const cols = (
            db.prepare('PRAGMA table_info(conversation_meta)').all() as Array<{
              name: string;
            }>
          ).map((c) => c.name);
          return {
            count: listed.conversations.length,
            fileNames: listed.conversations[0]?.fileNames ?? null,
            hasMindmapNames: 'mindmapNames' in (listed.conversations[0] ?? {}),
            hasFilesColumn: cols.includes('files'),
            hasMindmapsColumn: cols.includes('mindmaps'),
          };
        } finally {
          db.close();
        }
      } finally {
        await bot.close();
      }
    });
  },

  remoteBotLegacyMindmapsMigration() {
    return withTempDir('circle-dec-bot-34-legacy-', async (home) => {
      const dbPath = join(home, 'chat.sqlite');
      const init = new DatabaseSync(dbPath);
      try {
        init.exec(`
          CREATE TABLE conversation(id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_at TEXT NOT NULL);
          CREATE TABLE conversation_meta(
            conversation TEXT PRIMARY KEY REFERENCES conversation(id),
            title TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            mindmaps TEXT NOT NULL DEFAULT '[]'
          );
          INSERT INTO conversation(id, owner, created_at) VALUES('legacy-conv', 'owner-a', '2026-12-01T00:00:00.000Z');
          INSERT INTO conversation_meta(conversation, title, created_at, updated_at, mindmaps)
            VALUES('legacy-conv', 'old thread', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '["legacy.km"]');
        `);
      } finally {
        init.close();
      }
      const bot = new RemoteBot(home, async () => 'ok', {});
      try {
        const listed = bot.run(
          'owner-a',
          { action: 'list_conversations', file: 'legacy' },
          botConfig,
        );
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const cols = (
            db.prepare('PRAGMA table_info(conversation_meta)').all() as Array<{
              name: string;
            }>
          ).map((c) => c.name);
          return {
            count: listed.conversations.length,
            fileNames: listed.conversations[0]?.fileNames ?? null,
            hasFilesColumn: cols.includes('files'),
            hasMindmapsColumn: cols.includes('mindmaps'),
          };
        } finally {
          db.close();
        }
      } finally {
        await bot.close();
      }
    });
  },

  async hubExtensionSignInWording() {
    const expected =
      'Sign in on that page with your Hub user name and password, or be signed in to the Hub console in that browser, then confirm.';
    return withHttpServer(
      (req, res) => {
        const host = req.headers.host ?? '127.0.0.1';
        if (req.url === '/.well-known/knowledge-sync') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              schema: 'knowledge-sync-discovery@1',
              mcp: { endpoint: `http://${host}/mcp` },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (url) => {
        let handler:
          | ((args: string, context: CommandContext) => Promise<void> | void)
          | undefined;
        const messages: string[] = [];
        const api = {
          registerCommand: (
            name: string,
            _description: string,
            fn: (args: string, context: CommandContext) => Promise<void> | void,
          ) => {
            if (name === 'hub') handler = fn;
          },
          mcpServerUrl: () => undefined,
          background: () => {},
          signal: new AbortController().signal,
          tlsFetch: fetch,
          clientVersion: '1.30.0',
          reportVersionRequirement: async () => {},
          saveMcpServer: async () => ({
            name: 'Hub',
            state: 'signing-in',
            signIn: `${url}/oauth/device`,
            code: 'ABCD-1234',
            tools: 0,
          }),
          changeMcpServers: async () => [],
        } as unknown as ExtensionAPI;
        registerHub(api);
        if (!handler) throw new Error('hub command was not registered');
        await handler(url, {
          showsSignIns: false,
          append: (text: string) => messages.push(text),
        } as unknown as CommandContext);
        const output = messages.join('\n');
        return {
          registered: true,
          hasSignInUrl: output.includes(`${url}/oauth/device`),
          hasDeviceCode: output.includes('ABCD-1234'),
          hasNewWording: output.includes(expected),
          hasInviteCode: /invite code/i.test(output),
        };
      },
    );
  },

  modelErrorFullAndUnknownGate() {
    const longDetail = 'endpoint detail ' + 'x'.repeat(320) + ' END_MARKER';
    const quotaMsg = `429 {"error":{"message":"${longDetail}","type":"insufficient_quota","code":"insufficient_quota"}}`;
    const full = friendlyModelError(quotaMsg, 429);
    const folded = modelErrorFolded(quotaMsg, 429) ?? '';
    const nonModel400 = friendlyModelError(
      '400 {"error":{"message":"Resource does not exist in workspace; invalid model parameter temperature","type":"invalid_request_error"}}',
      400,
    );
    const route404Message = 'The requested URL /v1/messages was not found';
    const route404 = friendlyModelError(
      `404 {"error":{"type":"not_found_error","message":"${route404Message}"}}`,
      404,
    );
    const plainEndpoint404 = friendlyModelError(
      'The model endpoint /v1/models was not found',
      404,
    );
    const weirdJson = '{"unexpected":"payload-' + 'y'.repeat(200) + '"}';
    const isNeutral404 = (raw: string) => {
      const out = friendlyModelError(raw, 404);
      return (
        !/Unknown model/.test(out) &&
        out.includes('HTTP 404') &&
        /\/login|\/models/.test(out)
      );
    };
    const extraFieldBody =
      '404 {"error":{"message":"nope","request_id":"req-xyz-99"}}';
    const multiline404 = '404 line1\n  line2\nline3';
    const multilineFull = friendlyModelError(multiline404, 404);
    const multilineFolded = modelErrorFolded(multiline404, 404) ?? '';
    return {
      fullKeepsLongDetail: full.includes(longDetail),
      foldedHasQuotaAndKey:
        /Quota or credit balance exhausted/.test(folded) &&
        folded.endsWith('ctrl+o') &&
        !folded.includes('END_MARKER'),
      nonModel400NotUnknown:
        !/Unknown model/.test(nonModel400) &&
        nonModel400.includes('invalid model parameter temperature'),
      route404NotUnknown:
        !/Unknown model/.test(route404) &&
        route404.includes(route404Message) &&
        route404.includes('HTTP 404'),
      plainEndpoint404NotUnknown:
        !/Unknown model/.test(plainEndpoint404) &&
        plainEndpoint404.includes('/v1/models'),
      plainUnchanged:
        friendlyModelError('The file does not exist') ===
        'The file does not exist',
      weirdJsonKept: friendlyModelError(weirdJson, 500).includes(
        'y'.repeat(200),
      ),
      freeText404CounterexamplesNeutral: [
        '404 Cannot POST /api/model/invoke',
        '404 page not found for upstream model-gateway',
        'Fine-tuning job for model gpt-4 not found',
        '404 {"error":{"message":"The model nope-1 does not exist","type":"invalid_request_error"}}',
      ].every(isNeutral404),
      paramModelUnknown: /^Unknown model/.test(
        friendlyModelError(
          '404 {"error":{"param":"model","message":"resource unavailable"}}',
          404,
        ),
      ),
      codeUnknown: /^Unknown model/.test(
        friendlyModelError(
          '400 {"error":{"message":"Missing model","code":"model_not_found"}}',
          400,
        ),
      ),
      pascalCodeUnknown: /^Unknown model/.test(
        friendlyModelError(
          '400 {"error":{"message":"bad","code":"ModelNotFound"}}',
          400,
        ),
      ),
      deploymentCodeUnknown: /^Unknown model/.test(
        friendlyModelError(
          '404 {"error":{"message":"missing","code":"DeploymentNotFound"}}',
          404,
        ),
      ),
      extraDeploymentCodeUnknown: /^Unknown model/.test(
        friendlyModelError('404 {"error":{"message":"missing"}}', 404, [
          'DeploymentNotFound',
        ]),
      ),
      extraCodeUnknown: /^Unknown model/.test(
        friendlyModelError('400 {"error":{"message":"nope"}}', 400, [
          'unknown_model',
        ]),
      ),
      extraFieldKept: friendlyModelError(extraFieldBody, 404).includes(
        '"request_id":"req-xyz-99"',
      ),
      multilinePreserved:
        multilineFull.includes(multiline404) &&
        !multilineFolded.includes('\n') &&
        multilineFolded.endsWith('ctrl+o'),
    };
  },

  terminalReasoningCommentsAndTitle() {
    setPalette(buildPalette(...DEFAULT_DARK));
    const parsed = reasoningSummary(
      '<!-- hidden comment -->\n\n**Scanning logs**\n\nFirst detail\n\n<!-- mid -->\n\n**Drafting fix**\n\nSecond detail',
    );
    const commentOnly = thinkingRows('<!-- only a comment -->\n   ', {
      done: true,
      seconds: 2.1,
      expanded: true,
      width: 80,
    });
    const liveJoined = detailRows(
      {
        id: 'sub-1',
        name: 'general-purpose',
        description: 'general-purpose: inspect',
        state: 'running',
        started: Date.now() - 1000,
        tokens: 10,
        messages: [],
        liveThinking: '<!-- secret-stream -->\n\n**Step one**\n\n**Step two**',
      },
      { width: 100, expanded: true, now: Date.now() },
    )
      .map((row) => stripAnsi(row))
      .join('\n');
    const liveCommentOnly = detailRows(
      {
        id: 'sub-2',
        name: 'general-purpose',
        description: 'general-purpose: wait',
        state: 'running',
        started: Date.now() - 1000,
        tokens: 0,
        messages: [],
        liveThinking: '<!-- empty stream -->',
      },
      { width: 100, expanded: true, now: Date.now() },
    ).map((row) => stripAnsi(row));
    const doneCommentOnly = detailRows(
      {
        id: 'sub-3',
        name: 'general-purpose',
        description: 'general-purpose: done',
        state: 'done',
        started: Date.now() - 2000,
        tokens: 5,
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            thinking: '<!-- hidden -->',
            content: 'finished',
          },
        ],
      },
      { width: 100, expanded: true, now: Date.now() },
    ).map((row) => stripAnsi(row));
    const makeState = (thinking?: string): ScreenState => ({
      welcome: [],
      notices: [],
      draft: '',
      draftCursor: 0,
      model: 'test-model',
      workspace: '/tmp/ws',
      version: '1.30.0',
      busy: false,
      waiting: false,
      planMode: false,
      autoMode: false,
      todos: [],
      showTools: true,
      streaming: '',
      thinking: '',
      messages: [
        { id: 'u1', role: 'user', content: 'hello' },
        {
          id: 'a1',
          role: 'assistant',
          content: 'world',
          ...(thinking !== undefined ? { thinking } : {}),
        },
      ],
      showThinking: true,
      thinkingExpanded: true,
      usage: emptyUsage(),
      flash: '',
      started: Date.now(),
      scroll: 0,
      hiddenTurns: 0,
    });
    const transcriptWithComment = transcriptRows(
      makeState('<!-- hidden -->'),
      80,
    ).map((row) => stripAnsi(row));
    const transcriptWithout = transcriptRows(makeState(undefined), 80).map(
      (row) => stripAnsi(row),
    );
    return {
      title: parsed.title,
      bodyStripped:
        !parsed.body.includes('<!--') &&
        parsed.body.includes('First detail') &&
        parsed.body.includes('Second detail'),
      commentOnlyRows: commentOnly.length,
      liveShowsNewestOnly:
        liveJoined.includes('Step two') &&
        !liveJoined.includes('<!--') &&
        !liveJoined.includes('secret-stream'),
      liveCommentOnlyHasHeader: liveCommentOnly.some((line) =>
        line.includes('∴ Thinking'),
      ),
      doneCommentOnlyHasThoughtOrZero: doneCommentOnly.some(
        (line) => line.includes('∴ Thought') || line.includes('0 chars'),
      ),
      transcriptMatchesWithoutThinking:
        JSON.stringify(transcriptWithComment) ===
        JSON.stringify(transcriptWithout),
    };
  },

  turnUsageRowCostModes() {
    setPalette(buildPalette(...DEFAULT_DARK));
    return {
      priced: stripAnsi(
        turnUsageRow({ seconds: 12, input: 1200, output: 340, cost: 0.0145 }),
      ),
      unknown: stripAnsi(
        turnUsageRow({ seconds: 12, input: 1200, output: 340, cost: null }),
      ),
      subscription: stripAnsi(
        turnUsageRow({ seconds: 12, input: 1200, output: 340 }),
      ),
    };
  },

  async foreignActivityProcessMatching() {
    const output = [
      '101 alice famx-cli /usr/bin/famx-cli --check',
      '102 bob compile-job node compile.js',
      '103 carol runner-agent /opt/runner/agent',
      '104 dave gateway-srv /opt/gateway/server',
    ].join('\n');
    const report = await foreignActivityScan({
      endpoint: '192.0.2.50:22',
      probes: ['ps -eo pid=,user=,comm=,args='],
      runReadOnly: async () => output,
    });
    const byPid = Object.fromEntries(
      report.activities.map((item) => [String(item.pid), item.kind]),
    );
    const gate = gateForeignActivity(report, { confirmed: false });
    return {
      kinds: byPid,
      reportHasHan: HAN.test(report.disclosure_zh),
      gateProceed: gate.proceed,
      gateHasHan: HAN.test(gate.disclosure_zh),
    };
  },

  async precheckAndForeignActivityVerbatim() {
    const rawLine = 'eth0    192.0.2.10    UP\nline2';
    const leftover = 'vlan10    desc  a   b';
    const residual = residualItemLine('dut-1', rawLine);
    const report = await runEnvPrecheck({
      bed_id: 'bed-verbatim',
      checklist: SAMPLE_CHECKLIST,
      readings: [
        {
          key: 'sample_device_view',
          device: 'dut-1',
          outcome: 'met',
          readings: [
            {
              console: 't2 (127.0.0.20:22)',
              line: 'show   ip  int',
              printed: ['eth0    192.0.2.10    UP'],
              printed_lines: 1,
              expect: 'eth0    192.0.2.10    UP',
              met: true,
              status: 'unconfirmed',
            },
          ],
        },
        {
          key: 'residual_config',
          device: 'dut-1',
          outcome: 'not_met',
          leftovers: [leftover],
          readings: [
            {
              console: 't2 (127.0.0.20:22)',
              line: 'show   run',
              printed: [leftover],
              printed_lines: 1,
              met: false,
              status: 'unconfirmed',
            },
          ],
        },
      ],
    });
    const deviceReading = report.readings?.find(
      (r) => r.key === 'sample_device_view',
    );
    const deviceFinding = report.findings.find(
      (f) => f.key === 'sample_device_view',
    )!;
    const residualFinding = report.findings.find(
      (f) => f.key === 'residual_config',
    )!;
    const scan = await foreignActivityScan({
      endpoint: '192.0.2.50:22',
      probes: ['ps -eo pid=,user=,comm=,args='],
      runReadOnly: async () => '201 alice svc /opt/svc --flag    a    b',
      observed: [
        {
          kind: 'process',
          summary: 'obs',
          detail: 'alpha    beta\ngamma',
        },
      ],
    });
    const psItem = scan.activities.find((a) => a.pid === 201)!;
    const obsItem = scan.activities.find((a) => a.summary === 'obs')!;
    return {
      residual,
      readingLine: deviceReading?.line ?? null,
      readingPrinted: deviceReading?.printed[0] ?? null,
      readingExpect: deviceReading?.expect ?? null,
      deviceEvidenceHasSpaces: deviceFinding.evidence.includes(
        'eth0    192.0.2.10    UP',
      ),
      residualEvidenceHasSpaces: residualFinding.evidence.includes(leftover),
      psDetail: psItem.detail,
      obsDetail: obsItem.detail,
      disclosureHasSpaces: scan.disclosure_zh.includes('--flag    a    b'),
      disclosureHasNewline: scan.disclosure_zh.includes('alpha    beta\ngamma'),
    };
  },

  async englishPrecheckAndHubErrors() {
    const report = await runEnvPrecheck({
      bed_id: 'bed-1',
      layer: 'pre_compile_19',
    });
    const formatted = formatEnvPrecheckReport(report);
    const parsed = parseReads([
      { item: 'bad_item', terminal_session: 't1', command: 'ls' },
    ]);
    let loginErrorIsTyped = false;
    let loginErrorHasHan = false;
    try {
      await loginToHub({
        addressOrEndpoint: 'http://127.0.0.1:7420/mcp',
        username: 'user1',
        password: 'pw',
        fetcher: async () =>
          new Response(JSON.stringify({ error: 'account_disabled' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          }),
      });
    } catch (err) {
      loginErrorIsTyped = err instanceof HubLoginError;
      loginErrorHasHan = HAN.test((err as Error).message);
    }
    return {
      formattedHasHan: HAN.test(formatted),
      formattedNamesOldTerms: /bed\/precheck|\bHub\b/i.test(formatted),
      findingsHaveHan: report.findings.some(
        (f) =>
          HAN.test(f.severity) ||
          HAN.test(f.name) ||
          HAN.test(f.evidence) ||
          HAN.test(f.next_action),
      ),
      leftCount: parsed.left.length,
      leftHasHan: HAN.test(parsed.left[0] ?? ''),
      loginErrorIsTyped,
      loginErrorHasHan,
    };
  },

  precheckToolsContractAndWorkspaceDiscovery() {
    const forbidden = [
      'famx-build-1',
      'pre_compile_19',
      'pre_dispatch_bed_6',
      'pre_dispatch_workbook_4',
      'excel_template',
      'excel_contract',
      'framework_mirror',
      'framework_projection',
      'workbook_case_preflight',
      'autoid',
    ];
    return withTempDir('circle-dec-precheck-ws-', async (home) =>
      withTempDir('circle-dec-precheck-proj-', async (workspace) => {
        const packDir = join(workspace, '.agents', 'skills', 'ws-pack');
        mkdirSync(packDir, { recursive: true });
        const wsChecklist: PrecheckChecklist = {
          version: 'ws-pack-v1',
          default_layer: 'ws_gate',
          layers: { ws_gate: ['ws_probe'] },
          items: {
            ws_probe: {
              key: 'ws_probe',
              name: 'Workspace pack probe',
              owner_component: 'knowledge_flow',
              read_scope: 'jump_host',
            },
          },
        };
        const checklistPath = join(packDir, 'precheck-checklist.json');
        writeFileSync(checklistPath, JSON.stringify(wsChecklist, null, 2));

        const { port } = makeFakeTerminal({});
        const tools = onboardingTools({
          home: () => home,
          workspace: () => workspace,
          secrets: () => ({}),
          profiles: () => [],
          terminal: port,
        });
        const hits: string[] = [];
        for (const tool of tools) {
          const serialized = JSON.stringify({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          });
          for (const word of forbidden) {
            if (serialized.includes(word)) hits.push(`${tool.name}:${word}`);
          }
          if (HAN.test(serialized)) hits.push(`${tool.name}:han`);
        }

        const loaded = loadPrecheckChecklist({ home, workspace });
        const envPrecheckTool = tools.find((t) => t.name === 'env_precheck');
        if (!envPrecheckTool) throw new Error('missing env_precheck tool');
        const rawResult = await envPrecheckTool.run(
          { bed_id: 'ws-bed' },
          {
            sessionId: 'conv-ws',
            signal: new AbortController().signal,
          },
        );
        const parsed = JSON.parse(rawResult) as {
          report: {
            checklist_version?: string;
            checklist_source?: string;
            layer?: string;
            findings?: Array<{ key: string }>;
          };
        };
        return {
          toolNames: tools.map((t) => t.name).sort(),
          hits,
          builtinKeys: Object.keys(BUILTIN_PRECHECK_ITEMS).sort(),
          loadedVersion: loaded.checklist?.version ?? null,
          loadedSourceIsWorkspace: loaded.source === checklistPath,
          toolVersion: parsed.report.checklist_version ?? null,
          toolSourceIsWorkspace:
            parsed.report.checklist_source === checklistPath,
          toolLayer: parsed.report.layer ?? null,
          toolHasWsProbe: Boolean(
            parsed.report.findings?.some((f) => f.key === 'ws_probe'),
          ),
        };
      }),
    );
  },

  precheckPackChecklistEndToEnd() {
    return withTempDir('circle-dec-pack-', async (home) => {
      const packDir = join(home, '.agents', 'skills', 'sample-pack');
      mkdirSync(packDir, { recursive: true });
      const checklistPath = join(packDir, 'precheck-checklist.json');
      writeFileSync(checklistPath, JSON.stringify(SAMPLE_CHECKLIST, null, 2));
      const loaded = loadPrecheckChecklist({ home });
      const allowed = readableItemsFromChecklist(loaded.checklist);
      const { port, sent } = makeFakeTerminal({
        t1: {
          host: '127.0.0.10:22',
          prompt: 'jh$ ',
          outputs: {
            'ls /opt/sample': ['runner.py'],
            'cat /opt/sample/status': ['healthy'],
          },
        },
        t2: {
          host: '127.0.0.20:22',
          prompt: 'dut# ',
          outputs: {
            'show interface brief': ['eth0 up'],
            'show running-config': [],
          },
        },
      });
      const hostkeys = makeTrustedKeys(home, ['127.0.0.10:22']);
      const result = await runOnboardingPrecheck(
        {
          home: () => home,
          secrets: () => ({}),
          profiles: () => SAMPLE_PROFILES,
          hostkeys: () => hostkeys,
          terminal: port,
        },
        {
          bed_id: 'bed-sample',
          reads: [
            {
              item: 'sample_mirror',
              terminal_session: 't1',
              command: 'ls /opt/sample',
              expect: 'runner.py',
            },
            {
              item: 'sample_status',
              terminal_session: 't1',
              command: 'cat /opt/sample/status',
              expect: 'healthy',
            },
            {
              item: 'sample_device_view',
              device: 'dut-1',
              terminal_session: 't2',
              command: 'show interface brief',
              expect: 'eth0 up',
            },
            {
              item: 'residual_config',
              device: 'dut-1',
              terminal_session: 't2',
              command: 'show running-config',
            },
          ],
        },
        { sessionId: 'conv-1', signal: new AbortController().signal },
      );
      const failedRun = await runEnvPrecheck({
        bed_id: 'bed-sample',
        checklist: SAMPLE_CHECKLIST,
        autoFixChecks: [
          {
            key: 'sample_mirror',
            check: async () => ({ ok: false, evidence: 'mirror missing' }),
          },
        ],
        readings: [
          {
            key: 'sample_status',
            outcome: 'met',
            readings: [
              {
                console: 't1 (127.0.0.10:22)',
                line: 'cat /opt/sample/status',
                printed: ['healthy'],
                printed_lines: 1,
                expect: 'healthy',
                met: true,
                status: 'unconfirmed',
              },
            ],
          },
        ],
      });
      const failedMirror = failedRun.findings.find(
        (f) => f.key === 'sample_mirror',
      )!;
      const throwsOn = (fn: () => void) => {
        try {
          fn();
          return '';
        } catch (err) {
          return (err as Error).message;
        }
      };
      const claimed = await runOnboardingPrecheck(
        {
          home: () => home,
          secrets: () => ({}),
          profiles: () => SAMPLE_PROFILES,
          hostkeys: () => hostkeys,
        },
        {
          bed_id: 'bed-claim',
          layer: 'sample_gate',
          auto_fix_checks: [
            { key: 'sample_mirror', ok: true, evidence: 'claimed ok' },
          ],
        },
      );
      const mirrorClaim = claimed.report.findings.find(
        (f) => f.key === 'sample_mirror',
      );
      return {
        loadError: loaded.error ?? null,
        allowedScopes: Object.fromEntries(allowed),
        version: result.report.checklist_version,
        sourceIsPack: result.report.checklist_source === checklistPath,
        layer: result.report.layer,
        ready: result.report.ready,
        sentCount: sent.length,
        mirrorAction: result.report.findings.find(
          (f) => f.key === 'sample_mirror',
        )?.auto_fix_action,
        forgedRejected: throwsOn(() =>
          assertAutoFixBindings(
            [{ ...failedMirror, auto_fix_action: 'wrong_action' }],
            SAMPLE_CHECKLIST,
          ),
        ).includes('ENV_PRECHECK_UNREGISTERED_AUTO_FIX'),
        unregisteredRejected: throwsOn(() =>
          assertAutoFixBindings([failedMirror]),
        ).includes('ENV_PRECHECK_UNREGISTERED_AUTO_FIX'),
        claimReady: claimed.report.ready,
        claimSeverity: mirrorClaim?.severity ?? null,
        claimUnknownFromError: mirrorClaim?.unknown_from_checker_error ?? false,
        claimKeepsEvidence: (mirrorClaim?.evidence ?? '').includes(
          'claimed ok',
        ),
      };
    });
  },

  precheckInvalidMissingAndLayer() {
    return withTempDir('circle-dec-invalid-', async (home) => {
      const hostkeys = makeTrustedKeys(home, ['127.0.0.10:22']);
      const missingPath = join(home, 'missing-checklist.json');
      const missing = await runOnboardingPrecheck(
        {
          home: () => home,
          secrets: () => ({}),
          profiles: () => SAMPLE_PROFILES,
          hostkeys: () => hostkeys,
        },
        { bed_id: 'bed-missing', checklist_path: missingPath },
      );
      const missingFinding = missing.report.findings.find(
        (f) => f.key === 'precheck_checklist',
      );

      const badPackDir = join(home, '.agents', 'skills', 'bad-pack');
      mkdirSync(badPackDir, { recursive: true });
      writeFileSync(
        join(badPackDir, 'precheck-checklist.json'),
        '{not valid json',
      );
      const badLoad = loadPrecheckChecklist({ home });
      const badParse = parsePrecheckChecklist({
        version: 'v1',
        layers: { a: ['undeclared_item'] },
        items: {},
      });
      const undeclared = await runOnboardingPrecheck(
        {
          home: () => home,
          secrets: () => ({}),
          profiles: () => SAMPLE_PROFILES,
          hostkeys: () => hostkeys,
        },
        {
          bed_id: 'bed-layer',
          checklist: SAMPLE_CHECKLIST,
          layer: 'nonexistent_layer',
        },
      );
      const layerFinding = undeclared.report.findings.find(
        (f) => f.key === 'precheck_layer',
      );
      return {
        missingReady: missing.report.ready,
        missingUnknownFromError:
          missingFinding?.unknown_from_checker_error ?? false,
        missingSeverity: missingFinding?.severity ?? null,
        missingNamesPath: (missingFinding?.evidence ?? '').includes(
          'missing-checklist.json',
        ),
        badLoadSaysParse: (badLoad.error ?? '').includes('Failed to parse'),
        undeclaredItemError: Boolean(badParse.error),
        layerReady: undeclared.report.ready,
        layerSeverity: layerFinding?.severity ?? null,
        layerUnknownFromError:
          layerFinding?.unknown_from_checker_error ?? false,
        layerSource: undeclared.report.checklist_source,
        layerNamesMissing: (layerFinding?.evidence ?? '').includes(
          'nonexistent_layer',
        ),
      };
    });
  },

  precheckGenericAndReadOnlyGuards() {
    return withTempDir('circle-dec-generic-', async (home) => {
      const emptyLoad = loadPrecheckChecklist({ home });
      const hostkeys = makeTrustedKeys(home, ['127.0.0.10:22']);
      const generic = await runOnboardingPrecheck(
        {
          home: () => home,
          secrets: () => ({}),
          profiles: () => SAMPLE_PROFILES,
          hostkeys: () => hostkeys,
        },
        {
          bed_id: 'bed-generic',
          reads: [
            {
              item: 'custom_undeclared',
              terminal_session: 't1',
              command: 'ls /tmp',
            },
          ],
        },
      );
      const { port, sent } = makeFakeTerminal({
        t1: { host: '127.0.0.10:22', prompt: 'jh$ ', outputs: {} },
        t2: { host: '127.0.0.20:22', prompt: 'dut# ', outputs: {} },
      });
      const allowed = readableItemsFromChecklist(SAMPLE_CHECKLIST);
      const parsed = parseReads(
        [
          {
            item: 'sample_mirror',
            terminal_session: 't1',
            command: 'rm -rf /',
          },
          {
            item: 'residual_config',
            device: 'dut-1',
            terminal_session: 't2',
            command: 'reboot',
          },
        ],
        allowed,
      );
      const taken = await takeReadings(parsed.requests, {
        terminal: port,
        conversation: 'conv-guard',
        signal: new AbortController().signal,
        jumpHost: '127.0.0.10:22',
        profiles: SAMPLE_PROFILES,
        secrets: {},
        allowedItems: allowed,
      });
      return {
        emptyLoadKeys: Object.keys(emptyLoad),
        version: generic.report.checklist_version,
        layer: generic.report.layer,
        ready: generic.report.ready,
        findingKeys: generic.report.findings.map((f) => f.key),
        leftOutNotReadable: (generic.reads_left_out?.[0] ?? '').includes(
          'not readable',
        ),
        shellGuards: {
          rmBlocked: !classifyShellLine('rm -rf /tmp/x').ok,
          lsAllowed: classifyShellLine('ls /opt').ok,
        },
        deviceGuards: {
          configBlocked: !classifyDeviceLine('configure terminal').ok,
          pipeHeadBlocked: !classifyDeviceLine('show running-config | head').ok,
          showAllowed: classifyDeviceLine('show running-config').ok,
        },
        sentCount: sent.length,
        toldOutcomes: taken.told.map((t) => ({
          typed: t.typed,
          outcome: t.outcome,
        })),
      };
    });
  },

  precheckContractV2() {
    return withTempDir('circle-dec-v2-', async (home) => {
      const hubFindingKeys = new Set([
        'key',
        'name',
        'owner_component',
        'device',
        'severity',
        'remediation_kind',
        'auto_fix_action',
        'unknown_from_checker_error',
        'evidence',
        'next_action',
      ]);
      const validSeverities = new Set([
        'ok',
        'note',
        'warning',
        'problem',
        'not_read',
      ]);
      const checkShape = (findings: ReadonlyArray<Record<string, unknown>>) => {
        const badKeys: string[] = [];
        const badSeverities: string[] = [];
        for (const f of findings) {
          for (const k of Object.keys(f)) {
            if (!hubFindingKeys.has(k)) badKeys.push(`${String(f.key)}.${k}`);
          }
          if (!validSeverities.has(String(f.severity))) {
            badSeverities.push(`${String(f.key)}:${String(f.severity)}`);
          }
        }
        return { badKeys, badSeverities };
      };
      const v2Checklist: PrecheckChecklist = {
        schema: 'env-precheck-contract@2',
        version: 'v2-pack',
        default_layer: 'pre_run',
        layers: {
          pre_run: [
            'sample_mirror',
            'serial_reset_channel',
            'web_terminal_env',
            'residual_config',
          ],
        },
        items: {
          sample_mirror: {
            key: 'sample_mirror',
            name: 'Sample mirror check',
            owner_component: 'automation_platform',
            read_scope: 'jump_host',
            remediation_kind: 'auto_fix',
            auto_fix: {
              action_id: 'resync_sample_mirror',
              target: 'sample-pack',
              summary: 'Resync sample mirror directory',
            },
          },
          serial_reset_channel: {
            key: 'serial_reset_channel',
            name: 'Serial reset channel',
            owner_component: 'automation_platform',
            remediation_kind: 'notify_only',
          },
          web_terminal_env: {
            key: 'web_terminal_env',
            name: 'Web terminal',
            owner_component: 'not_applicable',
            remediation_kind: 'notify_only',
          },
        },
      };
      const hostkeys = makeTrustedKeys(home, ['127.0.0.10:22']);
      const explicitPreRun = await runEnvPrecheck({
        bed_id: 'bed-pre-run',
        layer: 'pre_run',
      });
      const legacyLayer = await runEnvPrecheck({
        bed_id: 'bed-legacy-layer',
        layer: 'pre_compile_19',
      });
      const unconfirmed = await runEnvPrecheck({
        bed_id: 'bed-unconfirmed',
        checklist: v2Checklist,
        devices: SAMPLE_PROFILES.slice(1).map((p) => ({
          name: p.name,
          managementIp: p.host,
        })),
        autoFixChecks: [
          {
            key: 'sample_mirror',
            check: async () => ({ ok: false, evidence: 'mirror stale' }),
          },
        ],
        checkResultChannel: async () => ({
          exportPathReachable: false,
          statusQueryReachable: false,
        }),
        checkResiduals: async () => [
          { device: 'dut-1', foreignItems: ['vlan 99'] },
        ],
        residualUserConfirmed: false,
      });
      const confirmed = await runEnvPrecheck({
        bed_id: 'bed-confirmed',
        checklist: v2Checklist,
        serialResetConfigured: false,
        checkResiduals: async () => [
          { device: 'dut-1', foreignItems: ['vlan 99'] },
        ],
        residualUserConfirmed: true,
      });
      const errored = await runEnvPrecheck({
        bed_id: 'bed-errored',
        checklist: v2Checklist,
        autoFixChecks: [
          {
            key: 'sample_mirror',
            check: async () => {
              throw new Error('boom');
            },
          },
        ],
        checkResiduals: async () => {
          throw new Error('boom');
        },
      });
      const serialClaim = await runOnboardingPrecheck(
        {
          home: () => home,
          secrets: () => ({}),
          profiles: () => SAMPLE_PROFILES,
          hostkeys: () => hostkeys,
        },
        { bed_id: 'bed-serial-claim', serial_reset_configured: true },
      );
      const formatted = formatEnvPrecheckReport(unconfirmed);
      const allFindings = [
        ...explicitPreRun.findings,
        ...legacyLayer.findings,
        ...unconfirmed.findings,
        ...confirmed.findings,
        ...errored.findings,
        ...serialClaim.report.findings,
      ] as unknown as Array<Record<string, unknown>>;
      const shape = checkShape(allFindings);
      const findSev = (
        report: { findings: Array<{ key: string; severity: string }> },
        key: string,
      ) => report.findings.find((f) => f.key === key)?.severity ?? null;
      const findErr = (
        report: {
          findings: Array<{
            key: string;
            unknown_from_checker_error?: boolean;
          }>;
        },
        key: string,
      ) =>
        report.findings.find((f) => f.key === key)
          ?.unknown_from_checker_error ?? false;
      return {
        schema: unconfirmed.schema,
        explicitPreRunLayer: explicitPreRun.layer,
        explicitPreRunHasLayerError: explicitPreRun.findings.some(
          (f) => f.key === 'precheck_layer',
        ),
        legacyLayerRejected: findSev(legacyLayer, 'precheck_layer'),
        legacyLayerUnknownFlag: findErr(legacyLayer, 'precheck_layer'),
        badKeys: shape.badKeys,
        badSeverities: shape.badSeverities,
        jumphostMissing: findSev(unconfirmed, 'jumphost'),
        mirrorFailed: findSev(unconfirmed, 'sample_mirror'),
        resultChannelFailed: findSev(unconfirmed, 'result_channel'),
        residualUnconfirmed: findSev(unconfirmed, 'residual_config'),
        residualConfirmed: findSev(confirmed, 'residual_config'),
        webTerminal: findSev(unconfirmed, 'web_terminal_env'),
        serialOmitted: findSev(unconfirmed, 'serial_reset_channel'),
        serialOmittedErr: findErr(unconfirmed, 'serial_reset_channel'),
        serialFalse: findSev(confirmed, 'serial_reset_channel'),
        serialClaimed: findSev(serialClaim.report, 'serial_reset_channel'),
        serialClaimedErr: findErr(serialClaim.report, 'serial_reset_channel'),
        autoFixErr: findSev(errored, 'sample_mirror'),
        autoFixErrFlag: findErr(errored, 'sample_mirror'),
        residualErr: findSev(errored, 'residual_config'),
        residualErrFlag: findErr(errored, 'residual_config'),
        formattedUsesNotRead: formatted.includes('[not_read]'),
        formattedHasOldLabels: /\[(unknown|info|critical)\]/.test(formatted),
        rejectsV1Schema: Boolean(
          parsePrecheckChecklist({
            schema: 'env-precheck-contract@1',
            version: 'v1',
            layers: { pre_run: [] },
            items: {},
          }).error,
        ),
        rejectsTitleZh: Boolean(
          parsePrecheckChecklist({
            version: 'v1',
            layers: { pre_run: ['x'] },
            items: { x: { key: 'x', title_zh: '旧标题' } },
          }).error,
        ),
        rejectsTitle: Boolean(
          parsePrecheckChecklist({
            version: 'v1',
            layers: { pre_run: ['x'] },
            items: { x: { key: 'x', title: 'Old title' } },
          }).error,
        ),
        rejectsBothNameAndTitleZh: Boolean(
          parsePrecheckChecklist({
            version: 'v1',
            layers: { pre_run: ['x'] },
            items: { x: { key: 'x', name: 'Item', title_zh: '旧标题' } },
          }).error,
        ),
        rejectsSummaryZh: Boolean(
          parsePrecheckChecklist({
            version: 'v1',
            layers: { pre_run: ['x'] },
            items: {
              x: {
                key: 'x',
                name: 'Item',
                auto_fix: {
                  action_id: 'a',
                  target: 't',
                  summary_zh: 'old',
                },
              },
            },
          }).error,
        ),
        acceptsV2Checklist: Boolean(
          parsePrecheckChecklist(v2Checklist).checklist,
        ),
      };
    });
  },

  precheckPerCaseSkipsItemId() {
    return withTempDir('circle-dec-skips-', async (home) => {
      const legacyKey = 'auto' + 'id';
      const result = await runOnboardingPrecheck(
        {
          home: () => home,
          secrets: () => ({}),
          profiles: () => SAMPLE_PROFILES,
          hostkeys: () => makeTrustedKeys(home, ['127.0.0.10:22']),
        },
        {
          bed_id: 'bed-skips',
          per_case_skips: [
            {
              item_id: 'case-101',
              reason: 'config_already_present',
              detail: 'already set',
            },
            {
              [legacyKey]: 'legacy-999',
              reason: 'no_verify_command',
              detail: 'ignored legacy field',
            },
          ],
        },
      );
      return result.report.per_case_skips;
    });
  },

  desktopDeliveryRawCiLogs(_input, repo) {
    return withTempDir('circle-dec-w5-delivery-', async (root) => {
      const runtimeExit = await load(repo, 'apps/desktop/src/runtime-exit.ts');
      const { DeliveryService } = await load(
        repo,
        'apps/desktop/src/workspace/delivery.ts',
      );
      const sampleToken = 'ghp_' + 'a'.repeat(24);
      const bearerLine = 'Authorization: Bearer example-token-value-12345';
      const logFile = join(root, 'ci.log');
      writeFileSync(
        logFile,
        `build\tstep\t${sampleToken}\nbuild\tstep\t${bearerLine}\n`,
        'utf8',
      );
      const fakeGh = join(root, 'fake-gh.sh');
      let delivery;
      if (process.platform === 'win32') {
        const script = join(root, 'fake-gh.mjs');
        writeFileSync(
          script,
          `import { readFileSync } from 'node:fs';\nconst a = process.argv.slice(2);\nif (a[0] === 'run' && a[1] === 'view' && a[3] === '--log-failed') { process.stdout.write(readFileSync(${JSON.stringify(logFile)}, 'utf8')); process.exit(0); }\nprocess.exit(1);\n`,
          'utf8',
        );
        delivery = new DeliveryService(root, process.execPath);
        delivery.gh = async (args: string[]) =>
          (
            await execFileAsync(process.execPath, [script, ...args], {
              encoding: 'utf8',
            })
          ).stdout;
      } else {
        writeFileSync(
          fakeGh,
          `#!/bin/sh\nif [ "$1" = "run" ] && [ "$2" = "view" ] && [ "$4" = "--log-failed" ]; then\n  cat ${JSON.stringify(logFile)}\n  exit 0\nfi\nexit 1\n`,
          'utf8',
        );
        chmodSync(fakeGh, 0o755);
        delivery = new DeliveryService(root, fakeGh);
      }
      try {
        const result = (await delivery.call('logs', { runId: 42 })) as {
          text: string;
          truncated: boolean;
        };
        return {
          hasRedactExport: 'redactRuntimeOutput' in runtimeExit,
          truncated: result.truncated,
          keepsToken: result.text.includes(sampleToken),
          keepsBearer: result.text.includes(bearerLine),
          hasRedactedMarker: result.text.includes('[redacted]'),
        };
      } finally {
        delivery.dispose();
      }
    });
  },

  desktopArchiveKeepsConsoleRecords(_input, repo) {
    return withFixture(repo, {}, async (f) => {
      const { CONSOLE_RECORDS_FOLDER } = await load(
        repo,
        'src/terminal/console_records.ts',
      );
      const deleted: string[] = [];
      const options = f.controller.options as {
        beforeDelete?: (sessionId: string) => Promise<void>;
      };
      const original = options.beforeDelete;
      options.beforeDelete = async (sessionId: string) => {
        deleted.push(sessionId);
        await original?.(sessionId);
      };
      const child = await f.startChild(await f.enqueueChild());
      const consoleDir = join(f.home, CONSOLE_RECORDS_FOLDER);
      mkdirSync(consoleDir, { recursive: true });
      const recordPath = join(consoleDir, `${child.runtimeSessionId}.json`);
      writeFileSync(recordPath, JSON.stringify({ person: true }), 'utf8');

      const archived = await f.call('archive-session', {
        id: f.parentId,
        archived: true,
        confirmed: true,
      });
      await f.call('archive-session', { id: f.parentId, archived: false });
      const snapshot = (
        await f.controller.dispatch({
          id: randomUUID(),
          name: 'state',
          payload: {},
        })
      ).data as { workspaces: { id: string; path: string }[] };
      const target = snapshot.workspaces.find((w) => w.path === f.workspace)!;
      const archivedWs = await f.call('archive-workspace', {
        workspaceId: target.id,
        confirmed: true,
      });
      const removedWs = await f.call('remove-workspace', {
        workspaceId: target.id,
        confirmed: true,
      });
      return {
        archivedOk: archived.ok,
        archivedWsOk: archivedWs.ok,
        removedWsOk: removedWs.ok,
        beforeDeleteCalls: deleted.length,
        consoleRecordKept: existsSync(recordPath),
      };
    });
  },

  desktopManagedTerminalSingleCopy(_input, repo) {
    return withTempDir('circle-dec-w5-term-', async (root) => {
      const { TerminalManager } = await load(
        repo,
        'apps/desktop/src/workspace/terminal.ts',
      );
      const workspace = join(root, 'ws');
      const logRoot = join(root, 'logs');
      mkdirSync(workspace, { recursive: true });
      const runLog = join(root, 'run-1.log');
      const marker = 'SINGLE_COPY_TERMINAL_19';
      const manager = new TerminalManager(
        { workspaceRoot: workspace, logRoot },
        () => {},
      );
      try {
        const handle = await manager.createManagedCommand({
          owner: 'sess-1',
          sessionId: 'sess-1',
          executionId: 'exec-1',
          toolCallId: 'call-1',
          completion: {
            kind: 'pty-group',
            descendantCoverage: { state: 'unknown', observedAt: Date.now() },
          },
          launch:
            process.platform === 'win32'
              ? {
                  file: process.execPath,
                  args: [
                    '-e',
                    `console.log(${JSON.stringify(marker + '_A')}); console.log(${JSON.stringify(marker + '_B')});`,
                  ],
                }
              : {
                  file: '/bin/sh',
                  args: ['-c', `printf '${marker}_A\\n${marker}_B\\n'`],
                },
          cwd: workspace,
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
          outputPath: runLog,
          signal: new AbortController().signal,
          stop: async () => {},
        });
        const exit = await handle.exited;
        await handle.flushed;
        await manager.dispose();

        const fullOutput = readFileSync(runLog, 'utf8');
        const rawEvents = readFileSync(
          join(logRoot, handle.snapshot.id, 'events.jsonl'),
          'utf8',
        );
        const dataEvents = rawEvents
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as AnyRecord)
          .filter((event) => event.kind === 'data');
        const locationsOnly =
          dataEvents.length > 0 &&
          dataEvents.every((event) => {
            const loc = event.outputLocation as {
              path: string;
              offset: number;
              length: number;
            };
            return (
              !('data' in event) &&
              loc.path === runLog &&
              Number.isSafeInteger(loc.offset) &&
              loc.offset >= 0 &&
              Number.isSafeInteger(loc.length) &&
              loc.length >= 0
            );
          });

        const reopened = new TerminalManager(
          { workspaceRoot: workspace, logRoot },
          () => {},
        );
        let replayedText = '';
        try {
          const replayed = (await reopened.replay(
            'sess-1',
            handle.snapshot.id,
            0,
            50,
          )) as { events: { kind: string; data?: string }[] };
          replayedText = replayed.events
            .filter((event) => event.kind === 'data')
            .map((event) => event.data ?? '')
            .join('');
        } finally {
          await reopened.dispose();
        }
        rmSync(runLog);
        const reopenedMissing = new TerminalManager(
          { workspaceRoot: workspace, logRoot },
          () => {},
        );
        try {
          const afterDelete = (await reopenedMissing.replay(
            'sess-1',
            handle.snapshot.id,
            0,
            50,
          )) as { events: { kind: string; data?: string }[] };
          const missingData = afterDelete.events.filter(
            (event) => event.kind === 'data',
          );
          return {
            exitCode: exit.exitCode,
            runLogComplete:
              fullOutput.includes(`${marker}_A`) &&
              fullOutput.includes(`${marker}_B`),
            eventsHideMarker: !rawEvents.includes(marker),
            locationsOnly,
            replayedComplete:
              replayedText.includes(`${marker}_A`) &&
              replayedText.includes(`${marker}_B`),
            afterDeleteAllUndefined:
              missingData.length > 0 &&
              missingData.every((event) => event.data === undefined),
          };
        } finally {
          await reopenedMissing.dispose();
        }
      } finally {
        await manager.dispose();
      }
    });
  },

  desktopBangShellSingleCopy(_input, repo) {
    return withFixture(repo, { native: false }, async (f) => {
      const marker = 'SINGLE_COPY_BANG_19';
      const ran = await f.call('shell', {
        command:
          process.platform === 'win32'
            ? `echo ${marker}`
            : `printf '${marker}\\n'`,
      });
      await f.controller.close();
      const ledgerDir = join(f.data, 'workspace-operations');
      const key = readFileSync(join(ledgerDir, 'result.key'));
      const resultsDir = join(ledgerDir, 'results');
      const db = new DatabaseSync(join(ledgerDir, 'operations.sqlite'));
      try {
        const rows = db
          .prepare(
            "SELECT result, artifact_hash FROM operations WHERE service='shell' AND method='run'",
          )
          .all() as { result: string | null; artifact_hash: string | null }[];
        const sealed = rows[0]!.artifact_hash
          ? readFileSync(
              join(resultsDir, `${rows[0]!.artifact_hash}.sealed`),
              'utf8',
            )
          : rows[0]!.result!;
        const stored = unsealLedgerValue(sealed, key) as AnyRecord;
        const virtualPath = String(stored.outputPath ?? '');
        const findMatching = (dir: string): string[] => {
          const found: string[] = [];
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) found.push(...findMatching(full));
            else if (full.replaceAll('\\', '/').endsWith(virtualPath))
              found.push(full);
          }
          return found;
        };
        const matches = findMatching(f.home);
        const resultsHoldMarker =
          existsSync(resultsDir) &&
          readdirSync(resultsDir).some((name) =>
            readFileSync(join(resultsDir, name), 'utf8').includes(marker),
          );
        return {
          ranOk: ran.ok,
          rowCount: rows.length,
          exitCode: stored.exit_code,
          hasOutputField: 'output' in stored,
          matchesRunLogPattern: /^\/background_jobs\/[^/]+\/run-\d+\.log$/.test(
            virtualPath,
          ),
          singleCopyCount: matches.length,
          singleCopyHasMarker:
            matches.length === 1 &&
            readFileSync(matches[0]!, 'utf8').includes(marker),
          resultsHoldMarker,
        };
      } finally {
        db.close();
      }
    });
  },

  desktopExternalFileGrantsRefusals(_input, repo) {
    return withTempDir(
      'circle-dec-w5-grants-',
      async (root) => {
        const { ExternalFileGrants } = await load(
          repo,
          'apps/desktop/src/workspace/external-file-grants.ts',
        );
        const kubeDir = join(root, '.kube');
        const sshDir = join(root, '.ssh');
        mkdirSync(kubeDir, { recursive: true });
        mkdirSync(sshDir, { recursive: true });
        const closedPaths = [
          join(root, 'auth.json'),
          join(root, '.credentials.json'),
          join(root, 'server.key'),
          join(root, 'UPPER.KEY'),
          join(root, '.npmrc'),
          join(root, '.pypirc'),
          join(kubeDir, 'config'),
        ];
        for (const path of closedPaths)
          writeFileSync(path, 'content\n', 'utf8');
        writeFileSync(join(sshDir, 'config'), 'Host example\n', 'utf8');
        const linkType = process.platform === 'win32' ? 'junction' : 'dir';
        const safeLinkKube = join(root, 'safe-link-kube');
        const safeLinkSsh = join(root, 'safe-link-ssh');
        symlinkSync(kubeDir, safeLinkKube, linkType);
        symlinkSync(sshDir, safeLinkSsh, linkType);
        const notesPath = join(root, 'notes.txt');
        writeFileSync(notesPath, 'hello\n', 'utf8');
        const grants = new ExternalFileGrants();
        try {
          const allRefused = closedPaths.every((path) => {
            try {
              grants.ungranted(path);
              return false;
            } catch (err) {
              return /credential or key files cannot be read without a grant/.test(
                (err as Error).message,
              );
            }
          });
          const refusesWith = (path: string, pattern: RegExp) => {
            try {
              grants.ungranted(path);
              return false;
            } catch (err) {
              return pattern.test((err as Error).message);
            }
          };
          const symlinkKubeRefused = refusesWith(
            join(safeLinkKube, 'config'),
            /credential or key files cannot be read without a grant/,
          );
          const symlinkSshRefused = refusesWith(
            join(safeLinkSsh, 'config'),
            /credential or private application files cannot be granted/,
          );
          const docs = grants.ungranted(notesPath);
          try {
            const notesContent = (await docs.read('notes.txt')).content;
            const rejects = async (file: string) => {
              try {
                await docs.read(file);
                return false;
              } catch {
                return true;
              }
            };
            const siblingAuthRefused = await rejects('auth.json');
            const siblingKeyRefused = await rejects('server.key');
            const minted = await grants.mint(
              'sess-explicit',
              closedPaths[0]!,
              'read',
            );
            return {
              allRefused,
              symlinkKubeRefused,
              symlinkSshRefused,
              notesContent,
              siblingAuthRefused,
              siblingKeyRefused,
              explicitGrantPathMatches: minted.path === closedPaths[0],
            };
          } finally {
            docs.close();
          }
        } finally {
          grants.close();
        }
      },
      { real: true },
    );
  },

  async workbenchEscWaitingGoal(_input, repo) {
    const { goalGoesOn, stopsTurn } = await load(
      repo,
      'apps/workbench/src/model/stop-key.ts',
    );
    const activeGoal = {
      id: 'g1',
      title: 'finish check',
      status: 'active' as const,
      objective: 'finish check',
      ms: 1000,
      waits: { jobs: ['j1 npm test'] },
    };
    const waiting = { state: 'idle' as const, goal: activeGoal };
    const paused = {
      state: 'idle' as const,
      goal: { ...activeGoal, status: 'paused' as const },
    };
    const bare = { defaultPrevented: false, isComposing: false, keyCode: 27 };
    return {
      waitingGoesOn: goalGoesOn(waiting),
      bareStops: stopsTurn(bare, waiting),
      preventedBlocked: !stopsTurn(
        { ...bare, defaultPrevented: true },
        waiting,
      ),
      composingBlocked: !stopsTurn({ ...bare, isComposing: true }, waiting),
      ime229Blocked: !stopsTurn({ ...bare, keyCode: 229 }, waiting),
      pausedGoesOn: goalGoesOn(paused),
      pausedStops: stopsTurn(bare, paused),
    };
  },

  async workbenchLoopWords(_input, repo) {
    const { setLanguage } = await load(
      repo,
      'apps/workbench/src/i18n/index.ts',
    );
    const { loopWords } = await load(repo, 'apps/workbench/src/model/goal.ts');
    const now = Date.UTC(2026, 11, 31, 10, 0, 0);
    const one = [{ id: 'l1', prompt: 'check', next: now + 300_000 }];
    const two = [...one, { id: 'l2', prompt: 'watch', next: now + 600_000 }];
    const due = [{ id: 'l3', prompt: 'now', next: now - 1000 }];
    try {
      setLanguage('en');
      const en = {
        oneMatches: /^loop active · next \d{2}:\d{2}$/.test(
          loopWords(one, now),
        ),
        twoMatches: /^2 loops active · next \d{2}:\d{2}$/.test(
          loopWords(two, now),
        ),
        due: loopWords(due, now),
      };
      setLanguage('zh-CN');
      const zh = {
        oneMatches: /^循环执行中 · 下次 \d{2}:\d{2}$/.test(loopWords(one, now)),
        twoMatches: /^2 个循环执行中 · 下次 \d{2}:\d{2}$/.test(
          loopWords(two, now),
        ),
        due: loopWords(due, now),
      };
      return { en, zh };
    } finally {
      setLanguage('en');
    }
  },

  async workbenchTerminalAccessibilityStorage(_input, repo) {
    const g = globalThis as AnyRecord;
    const savedWindow = g.window;
    const savedStorage = g.localStorage;
    const storageMap = new Map<string, string>();
    const listeners = new Map<string, Set<(event: AnyRecord) => void>>();
    const fakeWindow = {
      addEventListener(type: string, fn: (event: AnyRecord) => void) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type: string, fn: (event: AnyRecord) => void) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(event: AnyRecord) {
        for (const fn of [...(listeners.get(String(event.type)) ?? [])])
          fn(event);
        return true;
      },
    };
    const fakeStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    };
    g.window = fakeWindow;
    g.localStorage = fakeStorage;
    const reactUrl = pathToFileURL(
      join(repo, 'apps/workbench/node_modules/react/index.js'),
    ).href;
    const react = (await import(reactUrl)) as AnyRecord;
    const internals =
      react.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE as {
        H: unknown;
      };
    const savedDispatcher = internals.H;
    try {
      const mod = (await import(
        `${pathToFileURL(join(repo, 'apps/workbench/src/terminal-accessibility.ts')).href}?t=${Date.now()}`
      )) as AnyMod;
      let captured:
        | {
            subscribe: (listener: () => void) => () => void;
            getSnapshot: () => boolean;
            getServerSnapshot?: () => boolean;
          }
        | undefined;
      internals.H = {
        useSyncExternalStore(
          subscribe: (listener: () => void) => () => void,
          getSnapshot: () => boolean,
          getServerSnapshot?: () => boolean,
        ) {
          captured = { subscribe, getSnapshot, getServerSnapshot };
          return getSnapshot();
        },
      };
      const initial = mod.useTerminalScreenReader() as boolean;
      if (!captured)
        throw new Error('useTerminalScreenReader did not bind store');
      let fires = 0;
      const unsubscribe = captured.subscribe(() => {
        fires++;
      });
      const storageListenersWhileSubscribed =
        listeners.get('storage')?.size ?? 0;
      mod.setTerminalAccessibility('never');
      const storedAfterNever = storageMap.get('circle-terminal-accessibility');
      const afterNever = captured.getSnapshot();
      const firesAfterNever = fires;

      fakeWindow.dispatchEvent({
        type: 'storage',
        key: 'unrelated-key',
        newValue: 'always',
      });
      const firesAfterUnrelated = fires;
      const afterUnrelated = captured.getSnapshot();

      fakeWindow.dispatchEvent({
        type: 'storage',
        key: 'circle-terminal-accessibility',
        newValue: 'always',
      });
      const firesAfterStorageAlways = fires;
      const afterStorageAlways = captured.getSnapshot();

      fakeWindow.dispatchEvent({
        type: 'storage',
        key: 'circle-terminal-accessibility',
        newValue: 'never',
      });
      const firesAfterStorageNever = fires;
      const afterStorageNever = captured.getSnapshot();

      unsubscribe();
      const storageListenersAfterUnsubscribe =
        listeners.get('storage')?.size ?? 0;
      fakeWindow.dispatchEvent({
        type: 'storage',
        key: 'circle-terminal-accessibility',
        newValue: 'always',
      });
      return {
        initial,
        serverSnapshot: captured.getServerSnapshot?.() ?? null,
        storageListenersWhileSubscribed,
        storedAfterNever,
        afterNever,
        firesAfterNever,
        firesAfterUnrelated,
        afterUnrelated,
        firesAfterStorageAlways,
        afterStorageAlways,
        firesAfterStorageNever,
        afterStorageNever,
        storageListenersAfterUnsubscribe,
        firesAfterUnsubscribe: fires,
      };
    } finally {
      internals.H = savedDispatcher;
      if (savedWindow === undefined) delete g.window;
      else g.window = savedWindow;
      if (savedStorage === undefined) delete g.localStorage;
      else g.localStorage = savedStorage;
    }
  },

  async workbenchPricedPerCallAndOverviewCost(_input, repo) {
    const { contextUsage } = await load(
      repo,
      'apps/workbench/src/model/context-usage.ts',
    );
    return {
      chatgpt: pricedPerCall('chatgpt'),
      opencode: pricedPerCall('opencode'),
      openai: pricedPerCall('openai'),
      absentCost: contextUsage({ meters: undefined }).cost,
      emptyCost: contextUsage({
        meters: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cost: '',
          contextInput: 100,
          contextWindow: 1000,
        },
      }).cost,
      pricedCost: contextUsage({
        meters: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cost: '$0.04',
          contextInput: 100,
          contextWindow: 1000,
        },
      }).cost,
    };
  },

  async workbenchSessionOrderAt(_input, repo) {
    const { sessionOrderAt } = await load(
      repo,
      'apps/workbench/src/model/session-management.ts',
    );
    const makeSession = (id: string, userAt: string, replyAt: string) => ({
      id,
      updatedAt: replyAt,
      messages: [
        { id: `${id}-u`, role: 'user', at: userAt, text: 'hi', parentId: null },
        {
          id: `${id}-a`,
          role: 'assistant',
          at: replyAt,
          text: 'hello',
          parentId: `${id}-u`,
        },
      ],
    });
    const sessions = [
      makeSession('a', '2026-12-31T01:00:00Z', '2026-12-31T05:00:00Z'),
      makeSession('b', '2026-12-31T03:00:00Z', '2026-12-31T03:01:00Z'),
    ];
    const ordered = sessions
      .sort(
        (a, b) =>
          sessionOrderAt(b) - sessionOrderAt(a) || a.id.localeCompare(b.id),
      )
      .map((s) => s.id);
    return {
      ordered,
    };
  },

  async workbenchRemoteBot403HubMessage(_input, repo) {
    const { setLanguage, t } = await load(
      repo,
      'apps/workbench/src/i18n/index.ts',
    );
    const { ZH_CN } = await load(
      repo,
      'apps/workbench/src/i18n/zh-CN/index.ts',
    );
    const { classifyRemoteBotFailure, translateBotTransferError } = await load(
      repo,
      'apps/workbench/src/model/remote-bot.ts',
    );
    const hubText = 'bot scope is disabled by policy on this Hub';
    const err = Object.assign(new Error(hubText), {
      status: 403,
      code: 'BOT_CLIENT_FORBIDDEN',
      detail: hubText,
    });
    const badText =
      /Allow this client to use my bot|允许这个客户端使用我的机器人/;
    const danglingOr = /^(?:Or\s|也可以)/;
    try {
      const results: boolean[] = [];
      let noDanglingAction = true;
      for (const lang of ['en', 'zh-CN'] as const) {
        setLanguage(lang);
        for (const hasAuthorizationHeader of [false, true]) {
          const failure = classifyRemoteBotFailure(err, {
            hasAuthorizationHeader,
          }) as {
            kind: string;
            detail: string;
            title: string;
            cause: string;
            action: string;
          };
          if (danglingOr.test(failure.action.trim())) noDanglingAction = false;
          results.push(
            failure.kind === 'oauth-forbidden' &&
              failure.detail === hubText &&
              !badText.test(
                `${failure.title}\n${failure.cause}\n${failure.action}`,
              ),
          );
        }
        results.push(
          translateBotTransferError(err, 'fallback') === hubText &&
            !badText.test(t('oauth client token rejected')),
        );
      }
      return {
        allClean: results.every(Boolean),
        noDanglingAction,
        zhDropsOldKeys:
          ZH_CN[
            'Check “Allow this client to use my bot” on the Hub confirmation page.'
          ] === undefined &&
          ZH_CN[
            'Sign in again, and check “Allow this client to use my bot” on the Hub confirmation page.'
          ] === undefined,
      };
    } finally {
      setLanguage('en');
    }
  },

  async workbenchI18nParity(_input, repo) {
    const { ZH_CN } = await load(
      repo,
      'apps/workbench/src/i18n/zh-CN/index.ts',
    );
    const { knowledge } = await load(
      repo,
      'apps/workbench/src/i18n/zh-CN/knowledge.ts',
    );
    const { agentTools } = await load(
      repo,
      'apps/workbench/src/i18n/zh-CN/agent-tools.ts',
    );
    const teamHits = [
      ...Object.entries(knowledge as Record<string, string>)
        .filter(([, v]) => v.includes('团队'))
        .map(([k]) => `knowledge:${k}`),
      ...Object.entries(agentTools as Record<string, string>)
        .filter(([, v]) => v.includes('团队'))
        .map(([k]) => `agent-tools:${k}`),
    ];
    const root = join(repo, 'apps/workbench/src');
    const sources = (folder: string): string[] =>
      readdirSync(folder).flatMap((name) => {
        const path = join(folder, name);
        if (statSync(path).isDirectory())
          return name === 'i18n' ? [] : sources(path);
        return /\.(ts|tsx)$/.test(name) ? [path] : [];
      });
    const literal = String.raw`'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"`;
    const T_CALL = new RegExp(String.raw`\bt\(\s*(?:${literal})`, 'g');
    const TN_CALL = new RegExp(
      String.raw`\btn\(\s*[^,]+,\s*(?:${literal})\s*,\s*(?:${literal})`,
      'g',
    );
    const unescape = (value: string) => value.replace(/\\(.)/g, '$1');
    const missing = new Set<string>();
    for (const file of sources(root)) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(T_CALL)) {
        const key = unescape(match[1] ?? match[2] ?? '');
        if (!Object.hasOwn(ZH_CN, key)) missing.add(key);
      }
      for (const match of text.matchAll(TN_CALL))
        for (const key of [match[1] ?? match[2], match[3] ?? match[4]])
          if (!Object.hasOwn(ZH_CN, unescape(key ?? '')))
            missing.add(unescape(key ?? ''));
    }
    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    const badPlaceholders: string[] = [];
    const emptyTranslations: string[] = [];
    for (const [english, chinese] of Object.entries(
      ZH_CN as Record<string, string>,
    )) {
      if (!chinese.trim()) emptyTranslations.push(english);
      if (
        JSON.stringify(placeholders(chinese)) !==
        JSON.stringify(placeholders(english))
      )
        badPlaceholders.push(english);
    }
    return {
      missing: [...missing].sort(),
      emptyTranslations,
      badPlaceholders,
      teamHits,
    };
  },

  async browserAndTerminalUncapped(_args, repo) {
    const { validateBrowserRequest } = await load(
      repo,
      'src/browser/protocol.ts',
    );
    const { uploadFiles } = await load(repo, 'src/browser/files.ts');
    const { parseScript, ScriptValues } = await load(
      repo,
      'src/browser/script.ts',
    );
    const { browserTools } = await load(repo, 'src/browser/tools.ts');
    const { validateTerminalRequest } = await load(
      repo,
      'src/terminal/protocol.ts',
    );
    const { OutputRecord, TerminalSessions } = await load(
      repo,
      'src/terminal/sessions.ts',
    );
    const { parseProfile } = await load(repo, 'src/terminal/profiles.ts');

    const safeTry = (fn: () => unknown): boolean => {
      try {
        fn();
        return true;
      } catch {
        return false;
      }
    };

    const browserRequestAccepted = safeTry(() =>
      validateBrowserRequest({
        id: 'b'.repeat(120),
        sessionId: 's'.repeat(120),
        action: 'type',
        args: { text: 'x'.repeat(210_000) },
      }),
    );

    const scriptWait3600Accepted = safeTry(() =>
      parseScript(
        JSON.stringify({
          circle: 'browser-script/1',
          steps: [{ wait: 3600 }],
        }),
      ),
    );
    const scriptTimeoutOver600Accepted = safeTry(() =>
      parseScript(
        JSON.stringify({
          circle: 'browser-script/1',
          steps: [{ expect: 'ready', timeout: 3_000_000 }],
        }),
      ),
    );
    const longVar = 'A'.repeat(70);
    const missingVars = new ScriptValues({}, new Set(), {}, {}).missing(
      `%${longVar}%`,
    );
    const scriptLongVarDetected =
      missingVars.length === 1 && missingVars[0] === longVar;

    const dir = mkdtempSync(join(tmpdir(), 'circle-uncapped-bt-'));
    const transports: Array<{ close(): void }> = [];
    let record: { dispose(): void } | undefined;
    try {
      const sparsePath = join(dir, 'large.bin');
      writeFileSync(sparsePath, '');
      const targetSize = 51 * 1024 * 1024;
      truncateSync(sparsePath, targetSize);
      let uploadOver50MbAccepted = false;
      let uploadSize = -1;
      try {
        const uploaded = uploadFiles([sparsePath]);
        uploadOver50MbAccepted = uploaded.length === 1;
        uploadSize = uploaded[0]?.size ?? -1;
      } catch {
        uploadOver50MbAccepted = false;
      }

      const replayPath = join(dir, 'replay.json');
      writeFileSync(
        replayPath,
        JSON.stringify({
          circle: 'browser-script/1',
          steps: [{ expect: 'ready', note: 'n'.repeat(1_100_000) }],
        }),
      );
      const tools = browserTools({
        request: async () => ({ text: 'ok' }),
      });
      const replayTool = tools.find(
        (tool: AnyRecord) => tool.name === 'browser_replay',
      );
      const replayOver1MbReadable = safeTry(() =>
        replayTool.approvalFacts({ path: replayPath }, 's1'),
      );

      const terminalRequestAccepted = safeTry(() =>
        validateTerminalRequest({
          id: 't'.repeat(120),
          sessionId: 's'.repeat(120),
          action: 'send',
          args: { text: 'y'.repeat(210_000) },
        }),
      );

      const fakeConnector = async () => {
        const transport = {
          onData: () => {},
          onEnd: () => {},
          write: () => {},
          resize: () => {},
          close: () => {},
        };
        transports.push(transport);
        return { transport };
      };
      const sessions = new TerminalSessions({
        connectors: { ssh: fakeConnector, telnet: fakeConnector },
        profiles: () => [],
        secret: () => '',
        keyFile: (path: string) => path,
        onChange: () => {},
      });
      const signal = new AbortController().signal;
      for (let i = 1; i <= 8; i++) {
        try {
          await sessions.request(
            'conv-1',
            'connect',
            { transport: 'telnet', host: `192.0.2.${i}`, port: 23 },
            signal,
          );
        } catch {
          break;
        }
      }
      const terminalDefaultSessionCount = sessions.views('conv-1').length;

      const outRec = new OutputRecord(80, 24, () => {});
      record = outRec;
      outRec.write(
        Buffer.from(
          Array.from({ length: 1500 }, (_, i) => `line ${i + 1}\r\n`).join(''),
        ),
      );
      await outRec.settled();
      const outputRecordOverflowed = outRec.overflowed;
      const outputRecordLineCount = outRec.lines().length;

      const profileLongName = parseProfile({
        name: 'p'.repeat(120),
        transport: 'ssh',
        host: '192.0.2.10',
        cols: 80,
        rows: 24,
      });
      const profileLongFields = parseProfile({
        name: 'short-name',
        transport: 'ssh',
        host: '192.0.2.10',
        user: 'u'.repeat(140),
        cols: 500,
        rows: 24,
      });

      return {
        browserRequestAccepted,
        uploadOver50MbAccepted,
        uploadSize,
        scriptWait3600Accepted,
        scriptTimeoutOver600Accepted,
        scriptLongVarDetected,
        replayOver1MbReadable,
        terminalRequestAccepted,
        terminalDefaultSessionCount,
        outputRecordOverflowed,
        outputRecordLineCount,
        profileNameLength: profileLongName?.name?.length ?? -1,
        profileUserLength: profileLongFields?.user?.length ?? -1,
        profileCols: profileLongFields?.cols ?? -1,
      };
    } finally {
      record?.dispose();
      for (const t of transports) t.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },

  async coreAndAppsUncapped(_args, repo) {
    const { saveSecret, loadSecrets } = await load(repo, 'src/secrets.ts');
    const { loadSettingsFromDict } = await load(repo, 'src/settings.ts');
    const { addMemory } = await load(repo, 'src/memory_write.ts');
    const { InputOutbox } = await load(repo, 'src/input_outbox.ts');
    const { parseStrictJson } = await load(
      repo,
      'src/knowledge/strict-json.ts',
    );
    const { formatJcs } = await load(repo, 'src/knowledge/canonical.ts');
    const { inspectPrivateInput } = await load(repo, 'apps/wecom/protocol.ts');

    const dir = mkdtempSync(join(tmpdir(), 'circle-uncapped-core-'));
    const db = new DatabaseSync(':memory:');
    try {
      let secretLength = -1;
      try {
        saveSecret(dir, 'LONG_SECRET', 'S'.repeat(5000));
        secretLength = loadSecrets(dir).LONG_SECRET?.length ?? -1;
      } catch {
        secretLength = -1;
      }

      const settings = loadSettingsFromDict({
        workflow_agents: 512,
        variables: { LONG_VAR: 'v'.repeat(3000) },
      });

      const memoryRes = addMemory(
        { scope: 'project', path: join(dir, 'MEMORY.md') },
        'm'.repeat(285),
        '2026-12-31',
      );

      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)');
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run('s1');
      const outbox = new InputOutbox(db, (_id: string, fn: () => unknown) =>
        fn(),
      );
      let outboxQueuedCount = 0;
      for (let i = 1; i <= 12; i++) {
        try {
          outbox.enqueue('s1', 'e1', 'followUp', {
            text: `item-${i}`,
            display: `item-${i}`,
          });
          outboxQueuedCount++;
        } catch {
          break;
        }
      }

      let strictJsonDepth1200Accepted = false;
      try {
        parseStrictJson('['.repeat(1200) + '1' + ']'.repeat(1200));
        strictJsonDepth1200Accepted = true;
      } catch {
        strictJsonDepth1200Accepted = false;
      }

      let nested: unknown = 1;
      for (let i = 0; i < 80; i++) nested = [nested];
      let jcsDepth80Accepted = false;
      try {
        formatJcs(nested);
        jcsDepth80Accepted = true;
      } catch {
        jcsDepth80Accepted = false;
      }

      const wecomRes = inspectPrivateInput(
        {
          body: {
            chattype: 'single',
            aibotid: 'bot-1',
            msgid: 'msg-1',
            from: { userid: 'user-1' },
            msgtype: 'mixed',
            mixed: {
              msg_item: [
                { msgtype: 'text', text: { content: 't'.repeat(20000) } },
                ...Array.from({ length: 10 }, (_, i) => ({
                  msgtype: 'file',
                  file: {
                    url: `https://example.invalid/file-${i}.bin`,
                    filename: `file-${i}.bin`,
                    aeskey: 'k',
                  },
                })),
              ],
            },
          },
        },
        'bot-1',
      );

      return {
        secretLength,
        workflowAgents: settings.workflow_agents ?? -1,
        variableLength: settings.variables?.LONG_VAR?.length ?? -1,
        memoryOk: memoryRes.ok,
        memoryLineLength: memoryRes.entry?.text?.length ?? -1,
        outboxQueuedCount,
        strictJsonDepth1200Accepted,
        jcsDepth80Accepted,
        wecomAccepted: wecomRes.ok,
        wecomTextLength: wecomRes.ok ? wecomRes.value.text.length : -1,
        wecomMediaCount: wecomRes.ok ? wecomRes.value.media.length : -1,
      };
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },

  async reviewBlockersClosed(_args, repo) {
    const { approvalPreview } = await load(repo, 'src/tui/approval_preview.ts');
    const secretsMod = await load(repo, 'src/secrets.ts');
    const { TerminalPanelHost } = await load(
      repo,
      'apps/desktop/src/terminal.ts',
    );
    const { resolveToolReply } = await load(repo, 'src/hub_tool_reply.ts');
    const { remoteBotRequest } = await load(repo, 'src/remote_bot_client.ts');
    const consoleMod = await load(repo, 'src/terminal/console_records.ts');
    const { readTaskLimits } = await load(
      repo,
      'apps/desktop/src/workspace/task-service.ts',
    );
    const { WorkspaceStreamStore } = await load(
      repo,
      'apps/workbench/src/model/workspace-stream-store.ts',
    );
    const { validateKnowledgeRequest } = await load(
      repo,
      'src/knowledge/desktop-contract.ts',
    );
    const { KnowledgeService } = await load(repo, 'src/knowledge/service.ts');
    const { knowledgeTools } = await load(repo, 'src/knowledge/tools.ts');
    const { safeAttachmentName } = await load(repo, 'apps/wecom/protocol.ts');

    const dir = mkdtempSync(join(tmpdir(), 'circle-review-blockers-'));
    let host: ({ close: () => void } & AnyRecord) | undefined;
    try {
      // 1. Large-file approval diff (25,000-line 3-line edit + 25,000-line full replacement).
      const oldLines = Array.from({ length: 25_000 }, (_, i) => `line ${i}`);
      const oldText = `${oldLines.join('\n')}\n`;
      const largeFile = join(dir, 'large.txt');
      writeFileSync(largeFile, oldText);
      let editThrew: string | null = null;
      let editSummary: string | null = null;
      try {
        const rows = approvalPreview(
          'edit_file',
          {
            file_path: largeFile,
            old_string: 'line 12500\nline 12501\nline 12502',
            new_string: 'next 12500\nnext 12501\nnext 12502',
          },
          (p: string) => p,
        );
        editSummary = rows[0]?.text ?? null;
      } catch (error) {
        editThrew = error instanceof Error ? error.name : String(error);
      }
      const newText = `${Array.from({ length: 25_000 }, (_, i) => `repl ${i}`).join('\n')}\n`;
      let replaceThrew: string | null = null;
      let replaceSummary: string | null = null;
      let maxDiffTableCells = 0;
      const OrigUint32Array = globalThis.Uint32Array;
      const TrackedUint32Array = new Proxy(OrigUint32Array, {
        construct(target, args, newTarget) {
          if (typeof args[0] === 'number' && args[0] > maxDiffTableCells) {
            maxDiffTableCells = args[0];
          }
          return Reflect.construct(target, args, newTarget);
        },
      });
      globalThis.Uint32Array = TrackedUint32Array;
      try {
        const rows = approvalPreview(
          'write_file',
          { file_path: largeFile, content: newText },
          (p: string) => p,
        );
        replaceSummary = rows[0]?.text ?? null;
      } catch (error) {
        replaceThrew = error instanceof Error ? error.name : String(error);
      } finally {
        globalThis.Uint32Array = OrigUint32Array;
      }
      const diffTableBounded = maxDiffTableCells <= 1_000_000;

      // 2. Long secret lookahead in secretRedactor/shownPart and TerminalPanelHost.maxSecretLength.
      const stripRowsMod = await load(repo, 'src/tui/strip_rows.ts');
      const longSecret = 'S'.repeat(10_000);
      const redact = secretsMod.secretRedactor(() => ({
        LONG_SECRET: longSecret,
      }));
      const redactorLookahead =
        typeof secretsMod.secretLookahead === 'function'
          ? (secretsMod.secretLookahead(redact) ?? null)
          : null;
      const shownFn =
        typeof secretsMod.withSecretLookahead === 'function' &&
        typeof secretsMod.secretLookahead === 'function'
          ? secretsMod.withSecretLookahead(
              (text: string) => redact(text, { LONG_SECRET: longSecret }),
              () => secretsMod.secretLookahead(redact),
            )
          : (text: string) => redact(text, { LONG_SECRET: longSecret });
      const shownSlice = secretsMod.shownPart(longSecret, 0, 100, shownFn);
      const shownPartHasPrefix = shownSlice.includes(longSecret.slice(0, 20));

      const hostHome = join(dir, 'term-home');
      mkdirSync(hostHome, { recursive: true });
      secretsMod.saveSecret(hostHome, 'NON_LOGIN_LONG', 'X'.repeat(2500));
      const createdHost = new TerminalPanelHost(
        () => {},
        hostHome,
        join(hostHome, 'terminal-host-keys.json'),
        (name: string) => secretsMod.loadSecrets(hostHome)[name] ?? '',
        () => undefined,
      ) as { close: () => void } & AnyRecord;
      host = createdHost;
      const hostMaxBeforeDelete =
        typeof createdHost.maxSecretLength === 'function'
          ? createdHost.maxSecretLength()
          : null;
      secretsMod.removeSecret(hostHome, 'NON_LOGIN_LONG');
      const hostMaxAfterDelete =
        typeof createdHost.maxSecretLength === 'function'
          ? createdHost.maxSecretLength()
          : null;
      const tabSecret = `a${'\t'.repeat(100)}z`;
      secretsMod.saveSecret(hostHome, 'TAB_SECRET', tabSecret);
      const hostTabMax =
        typeof createdHost.maxSecretLength === 'function'
          ? createdHost.maxSecretLength()
          : 0;
      const hostTabSecretExpanded = hostTabMax > tabSecret.length;
      secretsMod.removeSecret(hostHome, 'TAB_SECRET');

      // Unregistered redactor closure in jobActivity must read full file instead of leaking across ROW_BYTES + 4096.
      const stripJobFile = join(dir, 'strip-secret.log');
      const stripSecret = 'Z'.repeat(8_000);
      writeFileSync(stripJobFile, `${'p'.repeat(4_000)}\n${stripSecret}\n`);
      const stripShown = stripRowsMod.jobActivity(
        {
          id: 'j1',
          sessionId: 's1',
          kind: 'command',
          title: 'cmd',
          detail: '',
          status: 'done',
          started: 0,
          outputPath: stripJobFile,
        },
        (text: string) => text.replaceAll(stripSecret, '%STRIP_SECRET%'),
      );
      const stripUnregisteredLeaksSecret = stripShown.includes('ZZZZZZZZZZ');

      // 1-line vs huge-file diff must hit the n===1 base case with zero Uint32Array allocation.
      const oneLineFile = join(dir, 'one-line.txt');
      writeFileSync(oneLineFile, 'only-line\n');
      let oneLineDiffTableCells = 0;
      globalThis.Uint32Array = new Proxy(OrigUint32Array, {
        construct(target, args, newTarget) {
          const len = typeof args[0] === 'number' ? args[0] : 0;
          if (len > oneLineDiffTableCells) oneLineDiffTableCells = len;
          return Reflect.construct(target, args, newTarget);
        },
      });
      try {
        approvalPreview(
          'write_file',
          {
            file_path: oneLineFile,
            content:
              Array.from({ length: 5000 }, (_, i) => `new-${i}`).join('\n') +
              '\n',
          },
          (p: string) => p,
        );
      } finally {
        globalThis.Uint32Array = OrigUint32Array;
      }

      // 3. Pending operation with poll_after_ms: 0 must sleep DEFAULT_OPERATION_POLL_MS (250).
      const waitCalls: number[] = [];
      const pollResult = await resolveToolReply(
        {
          content: [],
          structuredContent: {
            state: 'pending',
            trace_id: 'tr-1',
            operation: {
              operation_id: 'op-1',
              phase: 'running',
              poll_after_ms: 0,
            },
          },
        },
        {
          signal: new AbortController().signal,
          maxPolls: 2,
          wait: async (ms: number) => {
            waitCalls.push(ms);
          },
          readOperation: async () => ({
            content: [],
            structuredContent: {
              state: 'complete',
              trace_id: 'tr-1',
              value: { call_result: 'ok' },
            },
          }),
        },
      );

      // 4. Remote bot list starting at cursor 'c1' must stop when nextCursor repeats 'c1'.
      let listedHttpCalls = 0;
      const listedResult = await remoteBotRequest(
        {
          server: 'http://127.0.0.1:9',
          binding: 'b1',
          home: undefined,
          assertActive: () => {},
          token: async () => 'tok',
        },
        { action: 'list', binding: 'b1', cursor: 'c1' },
        async () => {
          listedHttpCalls++;
          return new Response(
            JSON.stringify({
              conversations: [{ id: 'conv-1' }],
              nextCursor: listedHttpCalls >= 3 ? undefined : 'c1',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      );
      const listedConversationIds = Array.isArray(listedResult.conversations)
        ? listedResult.conversations.map((item: AnyRecord) => String(item.id))
        : [];

      // 5. ConsoleRecords.read() and nextConsoleCount() reject unsafe integers with RangeError.
      const recordsDir = join(dir, 'consoles');
      mkdirSync(recordsDir, { recursive: true });
      const records = new consoleMod.ConsoleRecords(recordsDir);
      writeFileSync(
        records.file('conv-1'),
        JSON.stringify({
          count: 1,
          open: [
            {
              id: 't9007199254740993',
              name: 'dut',
              transport: 'telnet',
              target: '192.0.2.1:23',
              connectedAt: 1,
            },
          ],
          ended: [],
        }),
      );
      let consoleReadThrewRangeError = false;
      try {
        records.read('conv-1');
      } catch (error) {
        consoleReadThrewRangeError = error instanceof RangeError;
      }
      let nextCountThrewRangeError = false;
      if (typeof consoleMod.nextConsoleCount === 'function') {
        try {
          consoleMod.nextConsoleCount(Number.MAX_SAFE_INTEGER);
        } catch (error) {
          nextCountThrewRangeError = error instanceof RangeError;
        }
      }

      // 6. Task limits, workspace stream store defaults & retired epochs, knowledge request & search schema.
      const limitsFile = join(dir, 'task-limits.json');
      writeFileSync(
        limitsFile,
        JSON.stringify({ agents: 64, builds: 40, browsers: 50, ui: 1 }),
      );
      let taskLimits: AnyRecord | null = null;
      try {
        taskLimits = readTaskLimits(limitsFile) as AnyRecord;
      } catch {
        taskLimits = null;
      }

      const store = new WorkspaceStreamStore();
      const baseEvent = {
        workspaceId: 'w1',
        sessionId: 's1',
        service: 'events' as const,
        resourceId: 'r1',
        at: '2026-12-31T00:00:00.000Z',
        data: {},
      };
      let seq = 0;
      for (let i = 0; i < 200; i++) {
        seq++;
        store.apply({
          ...baseEvent,
          seq,
          epoch: 'e1',
          cursor: { seq, offset: seq * 10 },
        });
      }
      const streamKey = WorkspaceStreamStore.resourceKey(baseEvent);
      const streamRetainedEvents = store.snapshot(streamKey).length;
      for (let i = 2; i <= 73; i++) {
        seq++;
        store.apply({
          ...baseEvent,
          seq,
          epoch: `e${i}`,
          cursor: { seq, offset: seq * 10 },
        });
      }
      seq++;
      const streamOldEpochResult = store.apply({
        ...baseEvent,
        seq,
        epoch: 'e1',
        cursor: { seq, offset: seq * 10 },
      });

      let knowledgeQueryAccepted = false;
      try {
        validateKnowledgeRequest({ op: 'list', query: 'q'.repeat(500) });
        knowledgeQueryAccepted = true;
      } catch {
        knowledgeQueryAccepted = false;
      }
      const knowledgeHome = join(dir, 'knowledge-home');
      mkdirSync(knowledgeHome, { recursive: true });
      const searchTool = knowledgeTools(
        new KnowledgeService(knowledgeHome),
      ).find((tool: AnyRecord) => tool.name === 'knowledge_search');
      const limitSchema =
        (
          searchTool?.parameters as
            { properties?: { limit?: AnyRecord } } | undefined
        )?.properties?.limit ?? {};
      const searchLimitHasMaximum = Object.hasOwn(limitSchema, 'maximum');

      // 7. safeAttachmentName respects POSIX UTF-8 255-byte limit (or NTFS 255 UTF-16 code units on Windows) while preserving extension.
      const attachmentName = safeAttachmentName(`${'汉'.repeat(255)}.pdf`);
      const attachmentUtf8BytesOk =
        process.platform === 'win32'
          ? attachmentName.length <= 255
          : Buffer.byteLength(attachmentName, 'utf8') <= 255;
      const attachmentEndsWithPdf = attachmentName.endsWith('.pdf');

      return {
        editThrew,
        editSummary,
        replaceThrew,
        replaceSummary,
        diffTableBounded,
        redactorLookahead,
        shownPartHasPrefix,
        hostMaxBeforeDelete,
        hostMaxAfterDelete,
        hostTabSecretExpanded,
        stripUnregisteredLeaksSecret,
        oneLineDiffTableCells,
        pollWaitCount: waitCalls.length,
        pollWaitMs: waitCalls[0] ?? null,
        pollResolvedKind: pollResult.kind,
        listedHttpCalls,
        listedConversationIds,
        consoleReadThrewRangeError,
        nextCountThrewRangeError,
        taskLimits,
        streamRetainedEvents,
        streamOldEpochResult,
        knowledgeQueryAccepted,
        searchLimitHasMaximum,
        attachmentUtf8BytesOk,
        attachmentEndsWithPdf,
      };
    } finally {
      host?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  async knowledgeSyncFollowsServerLimits(_input: AnyRecord, repo: string) {
    const root = mkdtempSync(join(tmpdir(), 'circle-row-sync-limits-'));
    const server = new FakeSyncServer(join(root, 'peer'));
    const smallPageServer = new FakeSyncServer(join(root, 'peer-small-page'));
    let clientA: KnowledgeSync | undefined;
    let clientB: KnowledgeSync | undefined;
    let smallPageClient: KnowledgeSync | undefined;
    let storeA: KnowledgeStore | undefined;
    let storeB: KnowledgeStore | undefined;
    let smallMergeStore: KnowledgeStore | undefined;
    try {
      server.limits = {
        object_bytes: 402_653_166,
        batch_bytes: 402_653_166,
        batch_objects: 64,
        page_items: 500,
        session_seconds: 86400,
      };
      await server.listen();

      const homeA = join(root, 'client-a');
      const homeB = join(root, 'client-b');
      const signal = new AbortController().signal;
      const serviceA = new KnowledgeService(homeA);
      const largeRaw = Buffer.alloc(10_000_000, 0x61);
      const smallBytesObjects: AnyRecord[] = Array.from(
        { length: 70 },
        (_, index) => ({
          schema: 'personal-sync-object@1',
          kind: 'bytes',
          body: {
            bytes_base64: Buffer.from(`small-item-${index}`).toString('base64'),
          },
        }),
      );
      const largeBytesObject: AnyRecord = {
        schema: 'personal-sync-object@1',
        kind: 'bytes',
        body: { bytes_base64: largeRaw.toString('base64') },
      };
      const largeObjId = computeObjectDigest(largeBytesObject);
      const seedStoreA = new KnowledgeStore(homeA);
      seedStoreA.put(largeBytesObject as never);
      const seedSnap = seedStoreA.put({
        schema: 'personal-sync-object@1',
        kind: 'snapshot',
        body: { parents: [], pages: [] },
      });
      void serviceA;
      void signal;
      seedStoreA.commit(seedSnap, seedStoreA.head, true);
      seedStoreA.close();

      // Multi-batch upload & download (>64 wire bytes objects under Hub f3cbbdc3 batch_objects: 64, page_items: 500).
      const protocolMod = await load(repo, 'src/knowledge/protocol.ts');
      const canonicalMod = await load(repo, 'src/knowledge/canonical.ts');
      const mergeMod = await load(repo, 'src/knowledge/merge.ts');
      const syncMod = await load(repo, 'src/knowledge/sync.ts');

      const multiUploadBatchSizes: number[] = [];
      const multiDownloadBatchSizes: number[] = [];
      const multiObjects = [largeBytesObject, ...smallBytesObjects].map(
        (obj) => {
          const raw = canonicalMod.encodeSyncObject(obj, {
            wire: true,
          }) as Buffer;
          const id = createHash('sha256').update(raw).digest('hex');
          return { id, raw, kind: 'bytes' as const };
        },
      );
      // 70 small objects + 1 large (>12 MiB base64) = 71 wire bytes objects across >= 2 batches of <= 64.
      const multiStore = new Map(multiObjects.map((o) => [o.id, o]));
      const multiEpoch = randomUUID();
      const multiStateVersion = 'f'.repeat(64);
      const multiSessionId = randomUUID();
      const multiSnapshotObj: AnyRecord = {
        schema: 'personal-sync-object@1',
        kind: 'snapshot',
        body: { parents: [], pages: [] },
      };
      const multiSnapshotRaw = canonicalMod.encodeSyncObject(multiSnapshotObj, {
        wire: true,
      }) as Buffer;
      const multiSnapshotId = createHash('sha256')
        .update(multiSnapshotRaw)
        .digest('hex');
      const page1Descriptors = multiObjects.slice(0, 40).map((o) => ({
        id: o.id,
        kind: o.kind,
        bytes: o.raw.length,
      }));
      const page2Descriptors = multiObjects.slice(40).map((o) => ({
        id: o.id,
        kind: o.kind,
        bytes: o.raw.length,
      }));
      const multiState = {
        epoch: multiEpoch,
        mode: 'hub',
        status: 'idle',
        state_version: multiStateVersion,
        snapshot: multiSnapshotId,
        last_synced_at: null,
        used_bytes: 0,
        capacity_bytes: 1_000_000_000,
        limits: server.limits,
      };
      const downloadedIds = new Set<string>();
      await withHttpServer(
        (req, res, body) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const path = url.pathname;
          const json = (payload: unknown) => {
            res.writeHead(200, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
            });
            res.end(JSON.stringify(payload));
          };
          if (path === '/api/sync/v1/state') json(multiState);
          else if (path === '/api/sync/v1/clients')
            json({ client_id: randomUUID(), name: 'Circle' });
          else if (path === '/api/sync/v1/sessions')
            json({
              session_id: multiSessionId,
              expires_at: new Date(Date.now() + 86_400_000).toISOString(),
              state: multiState,
              inventory_cursor: '0',
            });
          else if (
            path === `/api/sync/v1/sessions/${multiSessionId}/inventory`
          ) {
            const cursor = url.searchParams.get('cursor') ?? '0';
            if (cursor === '0')
              json({
                snapshot: multiSnapshotId,
                objects: page1Descriptors,
                next: '40',
              });
            else
              json({
                snapshot: multiSnapshotId,
                objects: [
                  ...page2Descriptors,
                  {
                    id: multiSnapshotId,
                    kind: 'snapshot',
                    bytes: multiSnapshotRaw.length,
                  },
                ],
                next: null,
              });
          } else if (
            path === `/api/sync/v1/sessions/${multiSessionId}/download`
          ) {
            const reqObjects = (body?.objects ?? []) as string[];
            multiDownloadBatchSizes.push(reqObjects.length);
            for (const id of reqObjects) downloadedIds.add(id);
            json({
              objects: reqObjects.map((id) => {
                const raw =
                  id === multiSnapshotId
                    ? multiSnapshotRaw
                    : multiStore.get(id)!.raw;
                return { id, bytes_base64: raw.toString('base64') };
              }),
              missing: [],
            });
          } else if (
            path === `/api/sync/v1/sessions/${multiSessionId}/missing`
          ) {
            json({ objects: [], missing: [] });
          } else if (
            path === `/api/sync/v1/sessions/${multiSessionId}/commit`
          ) {
            const nextState = { ...multiState };
            const receipt = {
              operation_id: body.operation_id,
              epoch: multiEpoch,
              request: operationDigest('commit', multiSessionId, body),
              previous_state: multiStateVersion,
              state_version: multiStateVersion,
              counts: { accepted: 0, existing: 0, downloaded: 0, bytes: 0 },
              at: new Date(server.now).toISOString(),
            };
            json({
              state: nextState,
              receipt,
              projections: [],
              verification: [],
              conflicts: [],
              next: null,
            });
          } else json({});
        },
        async (url) => {
          clientB = new KnowledgeSync(
            homeB,
            new SyncHttp(url, async () => 'synthetic-token'),
            { binding: 'acct-sync-limits', now: () => server.now },
          );
          await clientB.runOnce(true);
        },
      );

      // Multi-batch upload of 71 pack_manifest objects (> 64) under batch_objects: 64 via FakeSyncServer.
      const homeUpload = join(root, 'client-upload');
      const uploadService = new KnowledgeService(homeUpload);
      const hexA = '1'.repeat(64);
      const hexB = '2'.repeat(64);
      const uploadPackObjs: AnyRecord[] = Array.from(
        { length: 70 },
        (_, index) => ({
          schema: 'personal-sync-object@1',
          kind: 'pack_manifest',
          body: {
            item_id: randomUUID(),
            parents: [],
            manifest: {
              schema: 'pack@1',
              id: `pack-${index}`,
              version: '1.0.0',
              kind: 'skill',
              title: `Pack ${index}`,
              description: `Multi-batch pack ${index}`,
              files: [
                { path: 'SKILL.md', sha256: hexA, size: 1 },
                { path: 'skill.json', sha256: hexB, size: 1 },
              ],
            },
          },
        }),
      );
      uploadService.withStore((store) =>
        uploadService
          .prepare({ expected_head: store.head, objects: uploadPackObjs })
          .commit(signal),
      );
      clientA = new KnowledgeSync(
        homeUpload,
        new SyncHttp(server.origin, async () => server.token),
        { binding: 'acct-sync-limits', now: () => server.now },
      );
      await clientA.runOnce(true);
      const uploadCalls = server.calls.filter((c) => c.route === 'upload');
      for (const call of uploadCalls)
        multiUploadBatchSizes.push((call.body?.objects?.length ?? 0) as number);
      const uploadIds = new Set(
        uploadCalls.flatMap((c) =>
          ((c.body?.objects ?? []) as Array<{ id: string }>).map((o) => o.id),
        ),
      );
      const expectedPackIds = uploadPackObjs.map((obj) =>
        computeObjectDigest(obj),
      );
      const allPacksUploaded = expectedPackIds.every((id) => uploadIds.has(id));
      const maxUploadBatchSize = Math.max(0, ...multiUploadBatchSizes);
      const maxDownloadBatchSize = Math.max(0, ...multiDownloadBatchSizes);

      storeA = new KnowledgeStore(homeA);
      storeB = new KnowledgeStore(homeB);
      const largeRawA = storeA.readBytes(largeObjId);
      const largeRawB = storeB.readBytes(largeObjId);
      const largeMatches =
        largeRawA.equals(largeRawB) && largeRawB.length > 9.5 * 1024 * 1024;
      const allBytesMatch = multiObjects.every((o) =>
        storeB!.readBytes(o.id).equals(o.raw),
      );
      storeA.close();
      storeA = undefined;
      storeB.close();
      storeB = undefined;

      // Multi-page inventory (>500 descriptors) at Hub f3cbbdc3 page_items: 500, batch_objects: 64.
      let wideInventoryTotalDownloaded = 0;
      let wideDownloadBatchMax = 0;
      {
        const wideEpoch = randomUUID();
        const wideSnapshot = 'e'.repeat(64);
        const wideStateVersion = 'f'.repeat(64);
        const wideSessionId = randomUUID();
        const wideState = {
          epoch: wideEpoch,
          mode: 'hub',
          status: 'idle',
          state_version: wideStateVersion,
          snapshot: wideSnapshot,
          last_synced_at: null,
          used_bytes: 0,
          capacity_bytes: 1_000_000_000,
          limits: {
            object_bytes: 402_653_166,
            batch_bytes: 402_653_166,
            batch_objects: 64,
            page_items: 500,
            session_seconds: 86400,
          },
        };
        const wideObjs = Array.from({ length: 520 }, (_, i) => {
          const obj = {
            schema: 'personal-sync-object@1',
            kind: 'bytes',
            body: { bytes_base64: Buffer.from(`wide-${i}`).toString('base64') },
          };
          const raw = canonicalMod.encodeSyncObject(obj, {
            wire: true,
          }) as Buffer;
          const id = createHash('sha256').update(raw).digest('hex');
          return { id, kind: 'bytes' as const, bytes: raw.length, raw };
        });
        const wideMap = new Map(wideObjs.map((o) => [o.id, o]));
        const seenDownloaded = new Set<string>();
        await withHttpServer(
          (req, res, body) => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const path = url.pathname;
            const json = (payload: unknown) => {
              res.writeHead(200, {
                'content-type': 'application/json',
                'cache-control': 'no-store',
              });
              res.end(JSON.stringify(payload));
            };
            if (path === '/api/sync/v1/state') json(wideState);
            else if (path === '/api/sync/v1/clients')
              json({ client_id: randomUUID(), name: 'Circle' });
            else if (path === '/api/sync/v1/sessions')
              json({
                session_id: wideSessionId,
                expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                state: wideState,
                inventory_cursor: '0',
              });
            else if (
              path === `/api/sync/v1/sessions/${wideSessionId}/inventory`
            ) {
              const cursor = url.searchParams.get('cursor') ?? '0';
              if (cursor === '0')
                json({
                  snapshot: wideSnapshot,
                  objects: wideObjs
                    .slice(0, 500)
                    .map(({ id, kind, bytes }) => ({ id, kind, bytes })),
                  next: '500',
                });
              else
                json({
                  snapshot: wideSnapshot,
                  objects: wideObjs
                    .slice(500)
                    .map(({ id, kind, bytes }) => ({ id, kind, bytes })),
                  next: null,
                });
            } else if (
              path === `/api/sync/v1/sessions/${wideSessionId}/download`
            ) {
              const reqObjects = (body?.objects ?? []) as string[];
              wideDownloadBatchMax = Math.max(
                wideDownloadBatchMax,
                reqObjects.length,
              );
              for (const id of reqObjects) seenDownloaded.add(id);
              json({
                objects: reqObjects.map((id) => ({
                  id,
                  bytes_base64: wideMap.get(id)!.raw.toString('base64'),
                })),
                missing: [],
              });
            } else json({});
          },
          async (url) => {
            const wideSync = new KnowledgeSync(
              join(root, 'client-wide'),
              new SyncHttp(url, async () => 'synthetic-token'),
              { binding: 'acct-wide-page' },
            );
            try {
              await wideSync.runOnce(true).catch(() => {});
            } finally {
              await wideSync.close();
            }
          },
        );
        wideInventoryTotalDownloaded = seenDownloaded.size;
      }

      // Boundary checks via loopback HTTP server (no 500 MB allocation).
      const runBoundaryCase = async (
        limits: {
          object_bytes: number;
          batch_bytes: number;
          batch_objects: number;
          page_items: number;
          session_seconds: number;
        },
        descriptorBytes: number,
        binding: string,
        homeName: string,
      ) => {
        const epoch = randomUUID();
        const snapshot = 'b'.repeat(64);
        const stateVersion = 'c'.repeat(64);
        const sessionId = randomUUID();
        const statePayload = {
          epoch,
          mode: 'hub',
          status: 'idle',
          state_version: stateVersion,
          snapshot,
          last_synced_at: null,
          used_bytes: 0,
          capacity_bytes: 1_000_000_000,
          limits,
        };
        const routesSeen: string[] = [];
        let error: unknown;
        await withHttpServer(
          (req, res) => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const path = url.pathname;
            routesSeen.push(path);
            const json = (payload: unknown) => {
              res.writeHead(200, {
                'content-type': 'application/json',
                'cache-control': 'no-store',
              });
              res.end(JSON.stringify(payload));
            };
            if (path === '/api/sync/v1/state') json(statePayload);
            else if (path === '/api/sync/v1/clients')
              json({ client_id: randomUUID(), name: 'Circle' });
            else if (path === '/api/sync/v1/sessions')
              json({
                session_id: sessionId,
                expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                state: statePayload,
                inventory_cursor: '0',
              });
            else if (path === `/api/sync/v1/sessions/${sessionId}/inventory`)
              json({
                snapshot,
                objects: [
                  {
                    id: 'a'.repeat(64),
                    kind: 'bytes',
                    bytes: descriptorBytes,
                  },
                ],
                next: null,
              });
            else json({});
          },
          async (url) => {
            const sync = new KnowledgeSync(
              join(root, homeName),
              new SyncHttp(url, async () => 'synthetic-token'),
              { binding },
            );
            try {
              await sync.runOnce(true);
            } catch (err) {
              error = err;
            } finally {
              await sync.close();
            }
          },
        );
        return {
          isRangeError: error instanceof RangeError,
          message: error instanceof Error ? error.message : String(error),
          reachedSession: routesSeen.includes('/api/sync/v1/sessions'),
        };
      };

      const v8Case = await runBoundaryCase(
        {
          object_bytes: 600_000_000,
          batch_bytes: 600_000_000,
          batch_objects: 64,
          page_items: 500,
          session_seconds: 86400,
        },
        500_000_000,
        'acct-v8-boundary',
        'client-v8',
      );
      const hubCase = await runBoundaryCase(
        {
          object_bytes: 1000,
          batch_bytes: 1000,
          batch_objects: 64,
          page_items: 500,
          session_seconds: 86400,
        },
        2000,
        'acct-hub-boundary',
        'client-hub',
      );

      // Blocker 1: UTF-16 char limit vs UTF-8 byte limit, truthful messages, and Buffer boundary helper.
      const v8MaxChars = protocolMod.V8_MAX_STRING_LENGTH as number;
      const v8MaxUtf8Matches = protocolMod.V8_MAX_UTF8_BYTES === v8MaxChars * 3;
      const unusedJsonObjectBytesRemoved = !(
        'V8_MAX_JSON_OBJECT_BYTES' in protocolMod
      );
      const bufferBoundaryRecognized =
        typeof protocolMod.isNodeBufferBoundaryError === 'function' &&
        protocolMod.isNodeBufferBoundaryError(
          Object.assign(new RangeError('Array buffer allocation failed'), {
            code: 'ERR_BUFFER_TOO_LARGE',
          }),
        ) === true;
      const utf8BoundaryMsg = String(
        protocolMod.v8BoundaryError('sync object UTF-8', 600_000_000, 'utf8')
          .message,
      );
      const utf8BoundaryMessageTruthful =
        !utf8BoundaryMsg.includes('raw base64 bytes') &&
        utf8BoundaryMsg.includes('UTF-16') &&
        utf8BoundaryMsg.includes('UTF-8');

      // Proxy Uint8Array byteLength without allocating >500 MB buffers.
      const fakeOverUtf16 = new Uint8Array(0);
      Object.defineProperty(fakeOverUtf16, 'byteLength', {
        value: v8MaxChars + 1,
      });
      let passesUtf8PrecheckOverMaxStringLength = false;
      try {
        canonicalMod.decodeSyncObject(fakeOverUtf16, 'a'.repeat(64));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        passesUtf8PrecheckOverMaxStringLength = !(
          err instanceof RangeError && msg.includes('V8 string limit')
        );
      }

      const fakeOverUtf8 = new Uint8Array(0);
      Object.defineProperty(fakeOverUtf8, 'byteLength', {
        value: v8MaxChars * 3 + 1,
      });
      let utf8OverflowMentionsUtf8NotBase64 = false;
      try {
        canonicalMod.decodeSyncObject(fakeOverUtf8, 'a'.repeat(64));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        utf8OverflowMentionsUtf8NotBase64 =
          err instanceof RangeError &&
          msg.includes('UTF-16') &&
          msg.includes('UTF-8') &&
          !msg.includes('raw base64 bytes');
      }

      // Unmodified Hub f3cbbdc3 wire contract checks (no relaxSyncLimits shim).
      const nowIso = '2026-12-31T00:00:00Z';
      const ref16Digits = `src:${hexA}/markdown@1234567890123456/l/1`;
      const makeResult = (count: number) => ({
        state: {
          epoch: randomUUID(),
          mode: 'hub',
          status: 'idle',
          state_version: hexA,
          snapshot: hexB,
          last_synced_at: null,
          used_bytes: 0,
          capacity_bytes: 1_000_000_000,
          limits: {
            object_bytes: 402_653_166,
            batch_bytes: 402_653_166,
            batch_objects: 64,
            page_items: 500,
            session_seconds: 86400,
          },
        },
        receipt: {
          operation_id: 'op-wide',
          epoch: randomUUID(),
          request: hexA,
          previous_state: null,
          state_version: hexA,
          counts: { accepted: 0, existing: 0, downloaded: 0, bytes: 0 },
          at: nowIso,
        },
        projections: Array.from({ length: count }, (_, i) => ({
          kind: 'pack_manifest',
          item_id: randomUUID(),
          object: hexA,
          ...(i === 0 ? { reference: ref16Digits } : {}),
        })),
        verification: Array.from({ length: count }, () => ({
          object: hexA,
          status: 'verified',
          rule_version: '1.0.0',
          parser_lock: null,
          positions: [{ ground: 120, code: 'OK' }],
          codes: [],
          checked_at: nowIso,
        })),
        conflicts: Array.from({ length: count }, () => ({
          item_id: randomUUID(),
          heads: [hexA, hexB],
        })),
        next: null,
      });
      let resultAt500With16DigitParserAccepted = false;
      try {
        protocolMod.validateAnswer('personal-sync-result@1', makeResult(500));
        resultAt500With16DigitParserAccepted = true;
      } catch {
        resultAt500With16DigitParserAccepted = false;
      }
      let resultOver500Rejected = false;
      try {
        protocolMod.validateAnswer('personal-sync-result@1', makeResult(501));
      } catch {
        resultOver500Rejected = true;
      }

      let bytesOver1MiBAccepted = false;
      try {
        const rawBytes = Buffer.alloc(1_258_292, 0x61); // ~1.2 MiB (> 1 MiB chunkBytes)
        const encoded = canonicalMod.encodeSyncObject(
          {
            schema: 'personal-sync-object@1',
            kind: 'bytes',
            body: { bytes_base64: rawBytes.toString('base64') },
          },
          { wire: true },
        ) as Buffer;
        const id = createHash('sha256').update(encoded).digest('hex');
        const decoded = canonicalMod.decodeSyncObject(encoded, id, {
          wire: true,
        });
        bytesOver1MiBAccepted =
          decoded.kind === 'bytes' &&
          protocolMod.decodeBase64(decoded.body.bytes_base64).length ===
            rawBytes.length;
      } catch {
        bytesOver1MiBAccepted = false;
      }

      let packEmbedWithoutVersionAccepted = false;
      const samplePackManifest = {
        schema: 'personal-sync-object@1',
        kind: 'pack_manifest',
        body: {
          item_id: randomUUID(),
          parents: [],
          manifest: {
            schema: 'pack@1',
            id: 'sample-pack',
            version: '1.0.0',
            kind: 'skill',
            title: 'Sample Pack',
            description: 'Synthetic pack manifest',
            embeds: [{ pack: 'sample-skill', module: 'core' }],
            files: [
              { path: 'SKILL.md', sha256: hexA, size: 1 },
              { path: 'skill.json', sha256: hexB, size: 1 },
            ],
          },
        },
      };
      try {
        canonicalMod.encodeSyncObject(samplePackManifest, { wire: true });
        packEmbedWithoutVersionAccepted = true;
      } catch {
        packEmbedWithoutVersionAccepted = false;
      }

      const longMemoryObj = {
        schema: 'personal-sync-object@1',
        kind: 'memory_revision',
        body: {
          item_id: randomUUID(),
          parents: [],
          directory_id: randomUUID(),
          title: 't'.repeat(305),
          markdown: 'long title',
          state: 'enabled',
        },
      };
      let longTitleOver300AcceptedLocally = false;
      let memoryRejectedOnWire = false;
      try {
        canonicalMod.encodeSyncObject(longMemoryObj);
        longTitleOver300AcceptedLocally = true;
      } catch {
        longTitleOver300AcceptedLocally = false;
      }
      try {
        canonicalMod.encodeSyncObject(longMemoryObj, { wire: true });
      } catch {
        memoryRejectedOnWire = true;
      }

      let entryParser16DigitsAcceptedLocally = false;
      try {
        canonicalMod.encodeSyncObject({
          schema: 'personal-sync-object@1',
          kind: 'entry_revision',
          body: {
            item_id: randomUUID(),
            parents: [],
            directory_id: randomUUID(),
            content: {
              kind: 'definition',
              statement: '16-digit parser ref',
              data: {},
              applicability: null,
            },
            grounds: [{ reference: ref16Digits, quotation: hexB }],
          },
        });
        entryParser16DigitsAcceptedLocally = true;
      } catch {
        entryParser16DigitsAcceptedLocally = false;
      }

      let clientNameOver100Accepted = false;
      try {
        protocolMod.validateSync('personal-sync-client@1', {
          client_id: randomUUID(),
          name: 'c'.repeat(120),
        });
        clientNameOver100Accepted = true;
      } catch {
        clientNameOver100Accepted = false;
      }

      // Blocker 3: missing request batch cap for V8 string limit + page_items: 2 in projectSnapshot/mergeSnapshots.
      const cappedMissing =
        typeof syncMod.missingBatchSize === 'function'
          ? (syncMod.missingBatchSize(20_000_000) as number)
          : 20_000_000;
      const missingBatchCapped =
        cappedMissing > 0 &&
        cappedMissing <= Math.floor((v8MaxChars - 256) / 67);

      smallPageServer.limits = {
        object_bytes: 8_388_608,
        batch_bytes: 8_388_608,
        batch_objects: 64,
        page_items: 2,
        session_seconds: 86400,
      };
      await smallPageServer.listen();
      const homeSmallPage = join(root, 'client-small-page');
      const smallService = new KnowledgeService(homeSmallPage);
      const smallRootId = randomUUID();
      const smallObjects: AnyRecord[] = [
        {
          schema: 'personal-sync-object@1',
          kind: 'directory_revision',
          body: {
            item_id: smallRootId,
            parents: [],
            parent_directory: null,
            name: '',
          },
        },
        ...Array.from({ length: 4 }, (_, index) => ({
          schema: 'personal-sync-object@1',
          kind: 'pack_manifest',
          body: {
            item_id: randomUUID(),
            parents: [],
            manifest: {
              schema: 'pack@1',
              id: `paged-pack-${index}`,
              version: '1.0.0',
              kind: 'skill',
              title: `Paged Pack ${index}`,
              description: `Included in filtered sync ${index}`,
              files: [
                { path: 'SKILL.md', sha256: hexA, size: 1 },
                { path: 'skill.json', sha256: hexB, size: 1 },
              ],
            },
          },
        })),
        {
          schema: 'personal-sync-object@1',
          kind: 'memory_revision',
          body: {
            item_id: randomUUID(),
            parents: [],
            directory_id: smallRootId,
            title: 'excluded-memory',
            markdown: 'Excluded from filtered sync',
            state: 'enabled',
          },
        },
      ];
      smallService.withStore((store) =>
        smallService
          .prepare({ expected_head: store.head, objects: smallObjects })
          .commit(signal),
      );
      const smallBaseDiscovery = fallbackDiscovery(
        smallPageServer.origin,
        true,
      );
      smallPageClient = new KnowledgeSync(
        homeSmallPage,
        new SyncHttp(
          smallPageServer.origin,
          async () => smallPageServer.token,
          fetch,
          async () => ({
            ...smallBaseDiscovery,
            objectKinds: ['pack_manifest'],
          }),
        ),
        { binding: 'acct-small-page', now: () => smallPageServer.now },
      );
      await smallPageClient.runOnce(true);
      const smallCommit = smallPageServer.calls.find(
        (c) => c.route === 'commit',
      );
      const committedSnapId = smallCommit?.body?.snapshot as string | undefined;
      const committedSnap = committedSnapId
        ? smallPageServer.store.read(committedSnapId)
        : undefined;
      const committedPageSizes =
        committedSnap?.kind === 'snapshot'
          ? committedSnap.body.pages.map((pageId) => {
              const page = smallPageServer.store.read(pageId);
              return page.kind === 'inventory_page'
                ? page.body.items.length
                : -1;
            })
          : [];
      const smallPageProjectedLe2 =
        committedPageSizes.length === 2 &&
        committedPageSizes.every((n) => n >= 1 && n <= 2) &&
        committedPageSizes.reduce((a, b) => a + b, 0) === 4;

      // Unfiltered mergeSnapshots must also re-paginate a 6-item local snapshot down to pageItems = 2.
      smallMergeStore = new KnowledgeStore(homeSmallPage);
      const mergedSnapId = mergeMod.mergeSnapshots(
        smallMergeStore,
        smallMergeStore.head,
        null,
        null,
        2,
      ) as string;
      const mergedSnap = smallMergeStore.read(mergedSnapId);
      const mergedPageSizes =
        mergedSnap.kind === 'snapshot'
          ? mergedSnap.body.pages.map((pageId) => {
              const page = smallMergeStore!.read(pageId);
              return page.kind === 'inventory_page'
                ? page.body.items.length
                : -1;
            })
          : [];
      const smallPageMergedLe2 =
        mergedPageSizes.length === 3 &&
        mergedPageSizes.every((n) => n >= 1 && n <= 2) &&
        mergedPageSizes.reduce((a, b) => a + b, 0) === 6;
      smallMergeStore.close();
      smallMergeStore = undefined;

      return {
        clientACondition: clientA.status.condition,
        clientBCondition: clientB!.status.condition,
        uploadBatchesGe2: multiUploadBatchSizes.length >= 2,
        uploadBatchMaxLe64: maxUploadBatchSize > 0 && maxUploadBatchSize <= 64,
        allPacksUploaded,
        downloadBatchesGe2: multiDownloadBatchSizes.length >= 2,
        downloadBatchMaxLe64:
          maxDownloadBatchSize > 0 && maxDownloadBatchSize <= 64,
        downloadedObjectCount: multiObjects.length,
        largeMatches,
        allBytesMatch,
        wideInventoryTotalDownloaded,
        wideDownloadBatchMaxLe64:
          wideDownloadBatchMax > 0 && wideDownloadBatchMax <= 64,
        v8ReachedSession: v8Case.reachedSession,
        v8IsRangeError: v8Case.isRangeError,
        v8MentionsV8: v8Case.message.includes('V8'),
        v8MentionsMaxChars: v8Case.message.includes('536870888'),
        v8MentionsMaxBytes: v8Case.message.includes('402653166'),
        v8MentionsActual: v8Case.message.includes('500000000'),
        hubIsRangeError: hubCase.isRangeError,
        hubMentionsObjectBytes: hubCase.message.includes('object_bytes'),
        hubMentionsLimit: hubCase.message.includes('1000'),
        hubMentionsActual: hubCase.message.includes('2000'),
        v8MaxUtf8Matches,
        unusedJsonObjectBytesRemoved,
        bufferBoundaryRecognized,
        utf8BoundaryMessageTruthful,
        passesUtf8PrecheckOverMaxStringLength,
        utf8OverflowMentionsUtf8NotBase64,
        resultAt500With16DigitParserAccepted,
        resultOver500Rejected,
        bytesOver1MiBAccepted,
        packEmbedWithoutVersionAccepted,
        longTitleOver300AcceptedLocally,
        memoryRejectedOnWire,
        entryParser16DigitsAcceptedLocally,
        clientNameOver100Accepted,
        missingBatchCapped,
        smallPageProjectedLe2,
        smallPageMergedLe2,
      };
    } finally {
      storeA?.close();
      storeB?.close();
      smallMergeStore?.close();
      await clientA?.close();
      await clientB?.close();
      await smallPageClient?.close();
      await server.close();
      await smallPageServer.close();
      rmSync(root, { recursive: true, force: true });
    }
  },

  async syncFallbackAndOmittedKinds() {
    const root = realpathSync.native(
      mkdtempSync(join(tmpdir(), 'circle-dec-sync-fb-')),
    );
    const signal = new AbortController().signal;
    const hexA = 'a'.repeat(64);
    const hexB = 'b'.repeat(64);
    const runCase = async (mode: 'fallback' | 'omitted') => {
      const server = new FakeSyncServer(join(root, `${mode}-server`));
      await server.listen();
      const home = join(root, mode);
      mkdirSync(home, { recursive: true });
      let client: KnowledgeSync | undefined;
      let store: KnowledgeStore | undefined;
      try {
        const service = new KnowledgeService(home);
        const dirId = randomUUID();
        const memId = randomUUID();
        const packId = randomUUID();
        service.withStore((s) =>
          service
            .prepare({
              expected_head: s.head,
              objects: [
                {
                  schema: 'personal-sync-object@1',
                  kind: 'directory_revision',
                  body: {
                    item_id: dirId,
                    parents: [],
                    parent_directory: null,
                    name: '',
                  },
                },
                {
                  schema: 'personal-sync-object@1',
                  kind: 'memory_revision',
                  body: {
                    item_id: memId,
                    parents: [],
                    directory_id: dirId,
                    title: 'local-note',
                    markdown: 'KEEP_LOCAL_NOTE',
                    state: 'enabled',
                  },
                },
                {
                  schema: 'personal-sync-object@1',
                  kind: 'pack_manifest',
                  body: {
                    item_id: packId,
                    parents: [],
                    manifest: {
                      schema: 'pack@1',
                      id: `pack-${mode}`,
                      version: '1.0.0',
                      kind: 'skill',
                      title: 'Synced Pack',
                      description: 'Pack synced without object_kinds',
                      files: [
                        { path: 'SKILL.md', sha256: hexA, size: 1 },
                        { path: 'skill.json', sha256: hexB, size: 1 },
                      ],
                    },
                  },
                },
              ],
            })
            .commit(signal),
        );
        const discovery =
          mode === 'fallback'
            ? fallbackDiscovery(server.origin, true)
            : parseDiscovery(
                {
                  schema: 'knowledge-sync-discovery@1',
                  issuer: server.origin,
                  sync: {
                    versions: [
                      {
                        version: 'v1',
                        base_url: `${server.origin}/api/sync/v1`,
                        capabilities: [],
                      },
                    ],
                  },
                  authorization: {
                    resource: `${server.origin}/mcp`,
                    resource_metadata: `${server.origin}/.well-known/oauth-protected-resource`,
                    bearer_methods_supported: ['header'],
                  },
                  local_tools: {
                    base_url: `${server.origin}/local-tools`,
                  },
                },
                server.origin,
                true,
              );
        client = new KnowledgeSync(
          home,
          new SyncHttp(
            server.origin,
            async () => server.token,
            fetch,
            async () => discovery,
          ),
          { binding: `acct-${mode}`, now: () => server.now },
        );
        await client.runOnce(true);
        const status = client.status;
        const commit = server.calls.find((c) => c.route === 'commit');
        const snapId = commit?.body?.snapshot as string | undefined;
        const remoteKinds = snapId
          ? [
              ...new Set(
                server.store.graph(snapId).items.map((item) => item.kind),
              ),
            ].sort()
          : [];
        store = new KnowledgeStore(home);
        const localItems = store.head ? store.graph(store.head).items : [];
        const localKinds = [
          ...new Set(localItems.map((item) => item.kind)),
        ].sort();
        const memItem = localItems.find(
          (item) => item.kind === 'memory_revision' && item.item_id === memId,
        );
        const localMemoryPreserved =
          memItem !== undefined &&
          memItem.heads.some((h) => {
            const obj = store!.read(h);
            return (
              obj.kind === 'memory_revision' &&
              obj.body.markdown === 'KEEP_LOCAL_NOTE'
            );
          });
        return {
          condition: status.condition,
          syncedKinds: [...syncedItemKinds(discovery)],
          remoteKinds,
          localKinds,
          localMemoryPreserved,
        };
      } finally {
        store?.close();
        await client?.close();
        await server.close();
      }
    };
    const connHome = join(root, 'conn');
    mkdirSync(connHome, { recursive: true });
    const mcp = new McpManager(connHome, 500);
    try {
      const fallback = await runCase('fallback');
      const omittedObjectKinds = await runCase('omitted');
      // Local inventory_page > 500 items must validate via local-objects.ts (not wire maxItems: 500).
      const items = Array.from({ length: 501 }, (_, i) => ({
        kind: 'pack_manifest',
        item_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        heads: [hexA],
      }));
      let localInventoryOver500Accepted = false;
      try {
        validateLocalSyncObject({
          schema: 'personal-sync-object@1',
          kind: 'inventory_page',
          body: { items },
        });
        localInventoryOver500Accepted = true;
      } catch {
        localInventoryOver500Accepted = false;
      }
      const conn = new KnowledgeConnection(
        connHome,
        () => defaultSettings(),
        () => ({}),
        mcp,
      );
      const origin = 'https://example.invalid';
      (conn as unknown as { http: SyncHttp }).http = new SyncHttp(
        origin,
        async () => 'tok',
        fetch,
        async () => fallbackDiscovery(origin, false),
      );
      await conn.discovery(signal);
      const connectionFallbackEmitsSyncedKinds = conn.status().syncedKinds;
      return {
        fallback,
        omittedObjectKinds,
        localInventoryOver500Accepted,
        connectionFallbackEmitsSyncedKinds,
      };
    } finally {
      await mcp.close();
      rmSync(root, { recursive: true, force: true });
    }
  },

  async jobOriginSecretRedaction(_input, repo) {
    const { RuntimeController } = await load(
      repo,
      'apps/desktop/src/runtime-controller.ts',
    );
    const tokenSecret = 'synthetic-hub-token-rcb';
    const otherSecret = 'synthetic-other-secret-rcb';
    return withTempDir('circle-dec-job-secret-', async (root) => {
      const home = join(root, 'home');
      const workspace = join(root, 'workspace');
      const data = join(root, 'data');
      const skillsRoot = join(root, 'skills');
      const packDir = join(skillsRoot, 'demo');
      mkdirSync(home, { recursive: true });
      mkdirSync(workspace, { recursive: true });
      mkdirSync(data, { recursive: true });
      mkdirSync(join(packDir, 'tools'), { recursive: true });
      saveSecret(home, 'HUB_TOKEN', tokenSecret);
      saveSecret(home, 'OTHER_SECRET', otherSecret);
      const printScript = join(workspace, 'print-secrets.cjs');
      writeFileSync(
        printScript,
        `console.log(${JSON.stringify(`HUB=${tokenSecret} OTHER=${otherSecret}`)});\n`,
        'utf8',
      );
      const cmd =
        process.platform === 'win32'
          ? `"${process.execPath}" "${printScript}"`
          : `'${process.execPath.replaceAll("'", "'\\''")}' '${printScript.replaceAll("'", "'\\''")}'`;
      const controller = new RuntimeController({
        home,
        userHome: home,
        workspace,
        dataFolder: data,
        model: new ScriptedModel(),
        emit: () => {},
      });
      try {
        const sessionId = controller.snapshot().activeSessionId;
        const runtime = (
          controller as unknown as {
            runtimes: Map<string, AgentRuntime>;
          }
        ).runtimes.get(sessionId)!;
        const withSecret = await runtime.jobs.startShell(cmd, {
          sessionId,
          origin: {
            executionSessionId: sessionId,
            secretNames: ['HUB_TOKEN'],
          },
        });
        const withoutSecret = await runtime.jobs.startShell(cmd, {
          sessionId,
          origin: { executionSessionId: sessionId },
        });
        const skillScript = `console.log('checked:' + process.argv.slice(2).join(' ') + ' other=' + ${JSON.stringify(otherSecret)});\n`;
        writeFileSync(join(packDir, 'tools', 'echo.mjs'), skillScript, 'utf8');
        writeFileSync(
          join(packDir, 'pack.json'),
          JSON.stringify({
            schema: 'pack@1',
            id: 'demo',
            version: '1.0.0',
            files: [
              {
                path: 'tools/echo.mjs',
                sha256: createHash('sha256').update(skillScript).digest('hex'),
                size: Buffer.byteLength(skillScript),
              },
            ],
          }),
          'utf8',
        );
        const tools = buildTools(new Sandbox(workspace, data), {
          jobs: runtime.jobs,
          localSkills: {
            root: skillsRoot,
            home,
            settings: () => defaultSettings(),
            secrets: () => runtime.runSecrets(),
            variables: () => runtime.runVariables(),
            nodeExecutable: process.execPath,
          },
        });
        const skillRun = tools.find((tool) => tool.name === 'skill_run')!;
        await skillRun.run(
          {
            pack: 'demo',
            script: 'tools/echo.mjs',
            args: ['--tok', tokenSecret],
            background: true,
          },
          {
            sessionId,
            callId: 'skill-rcb',
            signal: new AbortController().signal,
            secretNames: ['HUB_TOKEN'],
            rawArgs: {
              pack: 'demo',
              script: 'tools/echo.mjs',
              args: ['--tok', '%HUB_TOKEN%'],
              background: true,
            },
          },
        );
        const skillJob = runtime.jobs
          .list(sessionId)
          .find((job) => job.origin?.toolCallId === 'skill-rcb')!;
        await Promise.all(
          [withSecret.id, withoutSecret.id, skillJob.id].map((id) =>
            runtime.jobs.wait([id], 10, new AbortController().signal),
          ),
        );
        const snapshotJobs = controller.snapshot().jobs as Array<{
          id: string;
          output?: string;
        }>;
        const jobOut = (id: string) =>
          snapshotJobs.find((j) => j.id === `${sessionId}:${id}`)?.output ?? '';
        const notices = [
          ...runtime.jobs.takeNotices(sessionId),
          ...runtime.store
            .messages(sessionId)
            .filter((m) => m.internal === 'job_notice'),
        ];
        const noticeById = (id: string) =>
          notices
            .flatMap((m) =>
              m.content
                .replace(/^<system-reminder[^>]*>\n/, '')
                .replace(
                  /\n\nThis is a background-job notice\.\n<\/system-reminder>$/,
                  '',
                )
                .split('\n\n'),
            )
            .find((part) => part.startsWith(`${id} `)) ?? '';
        const withOut = jobOut(withSecret.id);
        const withoutOut = jobOut(withoutSecret.id);
        const skillOut = jobOut(skillJob.id);
        const withNotice = noticeById(withSecret.id);
        const withoutNotice = noticeById(withoutSecret.id);
        const skillNotice = noticeById(skillJob.id);
        return {
          withSecretOutput: withOut.trim(),
          withoutSecretOutput: withoutOut.trim(),
          withSecretNoticeMasked:
            withNotice.includes('HUB=%HUB_TOKEN%') &&
            withNotice.includes(`OTHER=${otherSecret}`) &&
            !withNotice.includes(tokenSecret),
          withoutSecretNoticeRaw:
            withoutNotice.includes(`HUB=${tokenSecret}`) &&
            withoutNotice.includes(`OTHER=${otherSecret}`),
          skillOriginSecretNames: skillJob.origin?.secretNames ?? null,
          skillDisplayKeepsPlaceholder: Boolean(
            skillJob.command?.includes('%HUB_TOKEN%') &&
            !skillJob.command?.includes(tokenSecret),
          ),
          skillOutputMasked:
            skillOut.includes('checked:--tok %HUB_TOKEN%') &&
            !skillOut.includes(tokenSecret) &&
            skillOut.includes(`other=${otherSecret}`),
          skillNoticeMasked:
            skillNotice.includes('checked:--tok %HUB_TOKEN%') &&
            !skillNotice.includes(tokenSecret) &&
            skillNotice.includes(`other=${otherSecret}`),
        };
      } finally {
        await controller.close();
      }
    });
  },
  async harnessSecretsUsedOriginRedaction(_input, repo) {
    const { RuntimeController } = await load(
      repo,
      'apps/desktop/src/runtime-controller.ts',
    );
    const tokenSecret = 'synthetic-hub-val';
    const otherSecret = 'synthetic-other-val';
    return withTempDir('circle-dec-harness-secret-', async (root) => {
      const home = join(root, 'home');
      const workspace = join(root, 'workspace');
      const data = join(root, 'data');
      const skillsRoot = join(home, '.agents', 'skills');
      const packDir = join(skillsRoot, 'demo');
      mkdirSync(home, { recursive: true });
      mkdirSync(workspace, { recursive: true });
      mkdirSync(data, { recursive: true });
      mkdirSync(join(packDir, 'tools'), { recursive: true });
      saveSecret(home, 'HUB_TOKEN', tokenSecret);
      saveSecret(home, 'OTHER_SECRET', otherSecret);
      const skillScript = [
        'const chunks = [];',
        'for await (const chunk of process.stdin) chunks.push(chunk);',
        `console.log('checked:' + Buffer.concat(chunks).toString('utf8').trim() + ' other=' + ${JSON.stringify(otherSecret)});`,
        '',
      ].join('\n');
      writeFileSync(join(packDir, 'tools', 'echo.mjs'), skillScript, 'utf8');
      writeFileSync(
        join(packDir, 'pack.json'),
        JSON.stringify({
          schema: 'pack@1',
          id: 'demo',
          version: '1.0.0',
          files: [
            {
              path: 'tools/echo.mjs',
              sha256: createHash('sha256').update(skillScript).digest('hex'),
              size: Buffer.byteLength(skillScript),
            },
          ],
        }),
        'utf8',
      );
      const model = new ScriptedModel([
        {
          message: {
            id: 'm1',
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call-skill-bg',
                name: 'skill_run',
                args: {
                  pack: 'demo',
                  script: 'tools/echo.mjs',
                  stdin: '%HUB_TOKEN%\n',
                  background: true,
                },
              },
            ],
          },
        },
        {
          message: {
            id: 'm2',
            role: 'assistant',
            content: 'done',
          },
        },
      ]);
      const controller = new RuntimeController({
        home,
        userHome: home,
        workspace,
        dataFolder: data,
        model,
        emit: () => {},
      });
      try {
        const sessionId = controller.snapshot().activeSessionId;
        const runtime = (
          controller as unknown as {
            runtimes: Map<string, AgentRuntime>;
          }
        ).runtimes.get(sessionId)!;
        runtime.setMode('auto');
        await runtime.harness.run('run skill script');
        const skillJob = runtime.jobs
          .list(sessionId)
          .find((job) => job.origin?.toolCallId === 'call-skill-bg');
        if (!skillJob) throw new Error('background skill_run job not started');
        await runtime.jobs.wait(
          [skillJob.id],
          10,
          new AbortController().signal,
        );
        const snapshotJobs = controller.snapshot().jobs as Array<{
          id: string;
          output?: string;
        }>;
        const jobOut =
          snapshotJobs.find((j) => j.id === `${sessionId}:${skillJob.id}`)
            ?.output ?? '';
        const notices = [
          ...runtime.jobs.takeNotices(sessionId),
          ...runtime.store
            .messages(sessionId)
            .filter((m) => m.internal === 'job_notice'),
        ];
        const noticeText = notices.map((m) => m.content).join('\n');
        return {
          originSecretNames: skillJob.origin?.secretNames ?? null,
          outputMasked:
            jobOut.includes('checked:%HUB_TOKEN%') &&
            !jobOut.includes(tokenSecret) &&
            jobOut.includes(`other=${otherSecret}`),
          noticeMasked:
            noticeText.includes('checked:%HUB_TOKEN%') &&
            !noticeText.includes(tokenSecret) &&
            noticeText.includes(`other=${otherSecret}`),
        };
      } finally {
        await controller.close();
      }
    });
  },
};

export async function run(
  input: unknown,
  row: Row & { repo: string },
): Promise<unknown> {
  const args = Array.isArray(input)
    ? (input[0] as AnyRecord)
    : (input as AnyRecord);
  const name = String(args?.case ?? '');
  const handler = handlers[name];
  if (!handler) throw new Error(`unknown decisions case: ${name}`);
  return handler(args, row.repo);
}
