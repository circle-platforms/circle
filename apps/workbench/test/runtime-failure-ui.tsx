import { createRoot } from 'react-dom/client';
import { CircleWorkbench } from '../src/workbench';
import { PreviewRuntime } from '../src/model/state';
import { circlePlugins } from '../src/plugins/builtins';
import { setLanguage } from '../src/i18n';
import type { Message } from '../src/model/types';
const query = new URLSearchParams(location.search);
setLanguage(query.get('language') === 'zh-CN' ? 'zh-CN' : 'en');
const runtime = new PreviewRuntime();
const error =
  '✖ 404 status code (no body)\n' + 'original error line\n'.repeat(600);
/** What a turn can stop for, as the desktop runtime hands it to the window. */
const failures = {
  refused: { text: error },
  limit: {
    text: "✖ Usage limit reached · your ChatGPT plan, or Circle's limit within it · Manage usage: https://chatgpt.com/settings/usage",
    failureCause: 'rate_limit',
    resumable: true,
  },
  quota: {
    text: '✖ 429 {"error":{"code":"insufficient_quota","message":"You exceeded your current quota, see https://example.com/billing."}}',
    failureCause: 'quota',
    resumable: true,
  },
  auth: { text: '✖ 401 invalid api key', failureCause: 'auth' },
  network: {
    text: '✖ connection failure on 127.0.0.1:9999: fetch failed; ECONNREFUSED',
    failureCause: 'network',
    resumable: true,
  },
} as const;
/**
 * One conversation that failed for `name`. `stopped` is what the runtime says of it: that it stopped there, or `false`
 * once something was said or a turn ran.
 */
function show(name: keyof typeof failures, stopped = true) {
  const id = `failure-${name}`;
  runtime.change((state) => {
    const failure: {
      text: string;
      failureCause?: Message['failureCause'];
      resumable?: boolean;
    } = failures[name];
    const session = state.sessions[0]!;
    state.activeSessionId = session.id;
    session.messages = [
      {
        id: 'failure-input',
        role: 'user',
        parentId: null,
        text: 'attempt configured connection',
        at: '2026-10-16T00:00:00Z',
      },
      {
        id,
        parentId: 'failure-input',
        role: 'notice',
        text: failure.text,
        ...(failure.failureCause ? { failureCause: failure.failureCause } : {}),
        at: '2026-10-16T00:00:01Z',
      },
    ];
    session.stopped =
      stopped && failure.failureCause
        ? { failure: id, resumable: !!failure.resumable }
        : undefined;
    session.leafId = 'failure-input';
    session.branchIds = session.messages.map((message) => message.id);
    session.hiddenIds = [];
    session.draft = 'preserve draft and never automatically resend';
    session.state = 'idle';
    state.interactions = [];
    state.requests = [];
  });
}
runtime.change((state) => {
  state.settings.theme = query.get('theme') === 'dark' ? 'dark' : 'light';
});
show('refused');
/** The next requests wait for the function this gives, as behind a command the runtime holds. */
function hold() {
  const request = runtime.request;
  let settle!: (refusal?: string) => void;
  const held = new Promise<void>((resolve, reject) => {
    settle = (refusal) => (refusal ? reject(new Error(refusal)) : resolve());
  });
  runtime.request = ((...asked: Parameters<typeof request>) => {
    request(...asked);
    return held;
  }) as unknown as typeof request;
  Object.assign(window, {
    releaseRequests: (refusal?: string) => {
      runtime.request = request;
      settle(refusal);
    },
  });
}
const opened: string[] = [];
// Stands for the native window's handler, which hands an allowed address to the system's browser
document.addEventListener('click', (event) => {
  const link = (event.target as Element).closest?.('a[target="_blank"]');
  if (!link) return;
  event.preventDefault();
  opened.push((link as HTMLAnchorElement).href);
});
const copied: string[] = [];
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: {
    writeText: async (text: string) => {
      copied.push(text);
    },
  },
});
Object.assign(window, {
  failureFixture: { runtime, error, failures, show, hold, copied, opened },
});
createRoot(document.getElementById('root')!).render(
  <CircleWorkbench runtime={runtime} plugins={circlePlugins} />,
);
