import { createRoot } from 'react-dom/client';
import {
  activeGoal,
  AutomationRefused,
  editedGoal,
  newGoal,
  outOfBudget,
  parseGoalCommand,
  PAUSE_REASONS,
  pausedGoal,
  type PauseCause,
  type SessionGoal,
} from '../../../src/session_goal';
import { circlePlugins } from '../src/plugins/builtins';
import { createFixtures } from '../src/preview/fixtures';
import { setLanguage } from '../src/i18n';
import { PreviewRuntime } from '../src/model/state';
import type { CommandResult, LoopState } from '../src/model/types';
import { CircleWorkbench } from '../src/workbench';

// The whole window over a goal that its own commands change, as the core changes it: the same
// parser and the same transitions, so that what the card sends is judged by what it does. A
// command can be held, to look at the window while it is under way.
const query = new URLSearchParams(location.search);
const data = createFixtures();
data.settings.theme = query.get('theme') === 'dark' ? 'dark' : 'light';
data.interactions = [];
data.requests = [];
const session = data.sessions[0]!;
session.state = 'idle';
session.messages[4]!.text += Array.from(
  { length: 60 },
  (_, index) => `\n\nRetained reading paragraph ${index}.`,
).join('');
const runtime = new PreviewRuntime({
  getItem: () => JSON.stringify(data),
  setItem: () => {},
  removeItem: () => {},
});
const goals = new Map<string, SessionGoal>();
const loops = new Map<string, LoopState[]>();
// As the desktop's runtime projects them (apps/desktop/src/goal-state.ts)
const publish = (id: string) =>
  runtime.change((state) => {
    const row = state.sessions.find((item) => item.id === id)!;
    const goal = goals.get(id);
    row.loops = loops.get(id);
    row.goal = goal && {
      id: goal.id,
      objective: goal.objective,
      title: goal.title ?? '',
      status: goal.status as 'active' | 'paused',
      pause: goal.pause,
      budget: goal.budget,
      ...(outOfBudget(goal) ? { outOfBudget: true } : {}),
      ...(goal.status === 'active'
        ? { since: Date.now() - goal.ms }
        : { ms: goal.ms }),
    };
  });
const shown = () => runtime.getSnapshot().activeSessionId;
const commands: { args: string; goal: unknown; sessionId?: string }[] = [];
let held: Promise<void> | undefined;
let release = () => {};
const run = async (
  name: string,
  args = '',
  sessionId = shown(),
  meant?: { id: string },
): Promise<CommandResult> => {
  if (name !== 'goal')
    return PreviewRuntime.prototype.command.call(runtime, name, args);
  commands.push({ args, goal: meant, sessionId });
  await held;
  await new Promise((done) => setTimeout(done, 5));
  const goal = goals.get(sessionId);
  const command = parseGoalCommand(args);
  if (meant && meant.id !== goal?.id)
    throw new AutomationRefused('the goal has changed meanwhile');
  let event: 'set' | 'paused' | 'resumed' | 'edited' = 'set';
  if (command.do === 'set') goals.set(sessionId, newGoal(command.objective));
  else if (command.do === 'clear') {
    goals.delete(sessionId);
    publish(sessionId);
    return { notice: 'goal cleared' };
  } else if (command.do === 'pause') {
    event = 'paused';
    goals.set(sessionId, pausedGoal(goal!, 'user', PAUSE_REASONS.user));
  } else if (goal?.status !== 'paused')
    throw new AutomationRefused('a goal is active · /goal pause first', true);
  else if (command.do === 'resume') {
    event = 'resumed';
    goals.set(sessionId, activeGoal(goal));
  } else if (command.do === 'edit') {
    event = 'edited';
    goals.set(sessionId, editedGoal(goal, command));
  }
  publish(sessionId);
  return { notice: `goal ${event}` };
};
// What the window asks the runtime to stop
const stops: string[] = [];
const request = runtime.request;
runtime.request = (kind, payload) => {
  if (kind === 'abort') stops.push(kind);
  return request(kind, payload);
};
Object.assign(runtime, { command: run });
Object.assign(window, {
  goalFixture: {
    runtime,
    commands,
    stops: () => stops.length,
    // A turn runs or none does, and between the turns the goal waits for background jobs or goes on
    state: (state: 'idle' | 'waiting', jobs?: string[]) =>
      runtime.change((draft) => {
        const row = draft.sessions.find((item) => item.id === shown())!;
        row.state = state;
        row.goal!.waits = jobs && { jobs };
      }),
    goal: (id = shown()) => goals.get(id),
    /** A goal as the runtime has it: paused with a cause and its words, or active. */
    set: (
      goal: Partial<SessionGoal> & { objective: string },
      pause?: { by: PauseCause; reason: string },
      id = shown(),
    ) => {
      const next = { ...newGoal(goal.objective), ...goal };
      goals.set(id, pause ? pausedGoal(next, pause.by, pause.reason) : next);
      publish(id);
    },
    /** The same goal with something else about it. */
    patch: (change: Partial<SessionGoal>, id = shown()) => {
      goals.set(id, { ...goals.get(id)!, ...change });
      publish(id);
    },
    clear: (id = shown()) => {
      goals.delete(id);
      publish(id);
    },
    loops: (rows: LoopState[], id = shown()) => {
      loops.set(id, rows);
      publish(id);
    },
    hold: () => {
      held = new Promise((done) => {
        release = () => {
          held = undefined;
          done();
        };
      });
    },
    release: () => release(),
  },
});
setLanguage(query.get('locale') === 'zh-CN' ? 'zh-CN' : 'en');
location.hash = `/session/${session.id}`;
createRoot(document.getElementById('root')!).render(
  <CircleWorkbench runtime={runtime} plugins={circlePlugins} />,
);
