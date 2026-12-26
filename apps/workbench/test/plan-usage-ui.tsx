import { createRoot } from 'react-dom/client';
import type { PlanUsageView } from '../../../src/plan_usage';
import { CircleWorkbench } from '../src/workbench';
import { LiveRuntime } from '../src/model/live';
import { circlePlugins } from '../src/plugins/builtins';
import { createFixtures } from '../src/preview/fixtures';
import { setLanguage } from '../src/i18n';
import type { DesktopBridge } from '../../desktop/src/contracts';
import type {
  RuntimeCommand,
  RuntimeReply,
  RuntimeUpdate,
} from '../../desktop/src/runtime-protocol';

// The whole window on an OpenCode connection, behind a runtime that answers as the desktop's
// does: the plan's usage, the models of a key and what is refused. Nothing is asked elsewhere.
const query = new URLSearchParams(location.search);
setLanguage(query.get('language') === 'zh-CN' ? 'zh-CN' : 'en');
const root = 'https://opencode.ai/inference/go';
const snapshot = createFixtures();
snapshot.settings.theme = query.get('theme') === 'dark' ? 'dark' : 'light';
snapshot.runtime = { connected: true, configured: true, hasKey: true };
snapshot.interactions = [];
snapshot.requests = [];
for (const session of snapshot.sessions) session.state = 'idle';
const model = (id: string, name: string, note?: string) => ({
  id,
  name,
  ...(note ? { note } : {}),
  ...(note?.startsWith('trains') ? { training: true } : {}),
  provider: 'opencode',
  contextWindow: 1_000_000,
  inputPrice: null,
  outputPrice: null,
  vision: false,
});
const models = [
  model('glm-5.4', 'GLM-5.4'),
  model('minimax-m4', 'MiniMax M4', 'beta'),
  model('kimi-k3.2-flash', 'Kimi K3.2 Flash'),
  model(
    'beam-contributor',
    'Beam Contributor',
    'trains on what it is sent · not in every region',
  ),
];
if (query.get('long'))
  models.push(
    model(
      'a-very-long-vendor-name/deep-thinking-coder-ultra-long-context-preview-2026-12-26-fast',
      'Deep Thinking Coder Preview',
      'not in every region · beta',
    ),
  );
const session = snapshot.sessions[0]!;
/** The saved connection: OpenCode's plan, a typed endpoint, or none. */
function connect(kind: 'plan' | 'endpoint') {
  Object.assign(snapshot.settings, {
    endpoint: kind === 'plan' ? root : 'https://api.example.com/v1',
    protocol: kind === 'plan' ? 'opencode' : 'openai',
    provider: kind === 'plan' ? 'opencode-go' : undefined,
  });
  snapshot.models = kind === 'plan' ? models : [];
  snapshot.modelsListed = kind === 'plan';
  session.model = kind === 'plan' ? 'glm-5.4' : 'sample-code-model';
}
connect(query.get('connection') === 'endpoint' ? 'endpoint' : 'plan');

let update: RuntimeUpdate = { seq: 0, connected: true, snapshot };
let listener: ((value: RuntimeUpdate) => void) | undefined;
const publish = (change: (next: typeof snapshot) => void) => {
  const next = structuredClone(update.snapshot);
  change(next);
  update = { seq: update.seq + 1, connected: true, snapshot: next };
  listener?.(structuredClone(update));
};
/** What the runtime answers next when it is asked for the plan's usage. */
let usage: PlanUsageView = { state: 'none' };
let refusal: string | undefined;
let kept: string | undefined;
const commands: RuntimeCommand[] = [];
const answer = async (command: RuntimeCommand): Promise<unknown> => {
  switch (command.name) {
    case 'plan-usage':
      if (usage.state === 'read' && !usage.problem)
        usage = { ...usage, readAt: new Date().toISOString() };
      publish((next) => {
        next.planUsage = usage;
      });
      return usage;
    case 'probe-connection':
      if (refusal) throw Error(refusal);
      return {
        status: 'discovered',
        protocol: 'opencode',
        models: models.map(({ id }) => id),
        named: Object.fromEntries(
          models.map(({ id, name, note = '' }) => [id, { name, note }]),
        ),
        baseUrl: root,
        inferred: false,
        summary: '',
        detail: '',
        ...(command.payload.provider === 'custom'
          ? { provider: 'opencode-go' }
          : {}),
        ...(kept ? { kept } : {}),
      };
    case 'set-model':
      publish((next) => {
        next.sessions[0]!.model = String(command.payload.modelId);
      });
      return {};
    case 'save-settings':
      publish((next) => {
        Object.assign(next.settings, command.payload.settings);
      });
      return {};
    case 'configure':
      if (!models.some(({ id }) => id === command.payload.model))
        throw Error(
          `${command.payload.model} is not in OpenCode Go's model list · /models lists what it offers`,
        );
      return {};
    case 'workspace-service':
      return command.payload.service === 'events'
        ? { events: [], cursor: { offset: 0, seq: 0 }, hasMore: false }
        : undefined;
    default:
      return {};
  }
};
const noop = async () => {};
const opened: string[] = [];
const host = new Proxy(
  {
    runtimeCommand: async (command: RuntimeCommand): Promise<RuntimeReply> => {
      commands.push(command);
      try {
        return { id: command.id, ok: true, data: await answer(command) };
      } catch (error) {
        return { id: command.id, ok: false, error: (error as Error).message };
      }
    },
    runtimeState: async () => structuredClone(update),
    onRuntime: (callback: (value: RuntimeUpdate) => void) => {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
    popouts: async () => [],
  },
  {
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : key.toString().startsWith('on')
          ? () => () => {}
          : noop,
  },
) as unknown as DesktopBridge;
window.circleDesktop = host;
// Stands for the native window's handler, which hands an allowed address to the system's browser
document.addEventListener('click', (event) => {
  const link = (event.target as Element).closest?.('a[target="_blank"]');
  if (!link) return;
  event.preventDefault();
  opened.push((link as HTMLAnchorElement).href);
});
const runtime = new LiveRuntime(host, update);
Object.assign(window, {
  planFixture: {
    opened,
    commands: (name: string) =>
      commands.filter((command) => command.name === name),
    /** The usage from now on; shown at once, as a snapshot carries it. */
    usage: (view: PlanUsageView) => {
      usage = view;
      publish((next) => {
        next.planUsage = view;
      });
    },
    /** The usage the runtime answers from now on; what is shown stays. */
    answer: (view: PlanUsageView) => {
      usage = view;
    },
    /** The usage the runtime answers from now on, and nothing is known until it is asked. */
    ask: (view: PlanUsageView) => {
      usage = view;
      publish((next) => {
        next.planUsage = undefined;
      });
    },
    refuse: (sentence?: string) => {
      refusal = sentence;
    },
    /** The list from now on is the one from before, with this sentence of the core. */
    keep: (sentence?: string) => {
      kept = sentence;
    },
    /** The conversations with a turn under way from now on, by their place. */
    busy: (places: number[]) =>
      publish((next) => {
        for (const [place, one] of next.sessions.entries())
          one.state = places.includes(place) ? 'waiting' : 'idle';
      }),
    model: () => update.snapshot.sessions[0]!.model,
  },
});
location.hash = `/session/${session.id}`;
createRoot(document.getElementById('root')!).render(
  <CircleWorkbench runtime={runtime} plugins={circlePlugins} />,
);
