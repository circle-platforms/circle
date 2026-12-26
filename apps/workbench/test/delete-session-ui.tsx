import { createRoot } from 'react-dom/client';
import { CircleWorkbench } from '../src/workbench';
import { LiveRuntime } from '../src/model/live';
import { circlePlugins } from '../src/plugins/builtins';
import { createFixtures } from '../src/preview/fixtures';
import { setLanguage } from '../src/i18n';
import type { DesktopBridge } from '../../desktop/src/contracts';
import type {
  RuntimeCommand,
  RuntimeUpdate,
} from '../../desktop/src/runtime-protocol';

const query = new URLSearchParams(location.search);
setLanguage(query.get('language') === 'zh-CN' ? 'zh-CN' : 'en');
const snapshot = createFixtures();
snapshot.runtime = { connected: true, configured: true };
snapshot.interactions = [];
snapshot.requests = [];
const [active, withTasks, plain] = snapshot.sessions;
active!.title = 'still at work';
withTasks!.title = 'has used tasks';
withTasks!.usedTasks = true;
plain!.title = 'without tasks';
plain!.workspaceId = active!.workspaceId;
let update: RuntimeUpdate = { seq: 0, connected: true, snapshot };
let listener: ((value: RuntimeUpdate) => void) | undefined;
/** The runtime publishes. */
function publish() {
  update = {
    seq: update.seq + 1,
    connected: true,
    snapshot: structuredClone(snapshot),
  };
  listener?.(update);
}
const deletions: { id: string; reply: (error?: string) => void }[] = [];
const host = {
  runtimeState: async () => structuredClone(update),
  onRuntime: (callback: (value: RuntimeUpdate) => void) => {
    listener = callback;
    return () => {
      listener = undefined;
    };
  },
  onTerminalEvent: () => () => {},
  onBrowserEvent: () => () => {},
  onAction: () => () => {},
  setTheme: async () => {},
  browserState: async () => ({ sessionId: 'none' }),
  runtimeCommand: async ({ id, name, payload }: RuntimeCommand) =>
    name === 'delete-session'
      ? await new Promise((resolve) =>
          deletions.push({
            id: String(payload.id),
            reply: (error) =>
              resolve(error ? { id, ok: false, error } : { id, ok: true }),
          }),
        )
      : { id, ok: true },
} as unknown as DesktopBridge;
window.circleDesktop = host;
const session = (id: string) =>
  snapshot.sessions.find((session) => session.id === id)!;
Object.assign(window, {
  deletionFixture: {
    deletions: () => deletions.map(({ id }) => id),
    /** The deletion of a conversation has begun. */
    begun: (id: string) => {
      Object.assign(session(id), {
        lifecycle: 'deleting',
        deletionFailed: undefined,
      });
      publish();
    },
    gone: (id: string) => {
      snapshot.sessions = snapshot.sessions.filter((row) => row.id !== id);
      publish();
    },
    failed: (id: string, reason: string) => {
      session(id).deletionFailed = reason;
      publish();
    },
    answer: (index: number, error?: string) => deletions[index]!.reply(error),
  },
});
location.hash = '/page/sessions';
createRoot(document.getElementById('root')!).render(
  <CircleWorkbench
    runtime={new LiveRuntime(host, update)}
    plugins={circlePlugins}
  />,
);
