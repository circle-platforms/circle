import { createRoot } from 'react-dom/client';
import { Tooltip } from 'radix-ui';
import { useState } from 'react';
import { RuntimeProvider } from '../src/app/context';
import { PreviewRuntime } from '../src/model/state';
import { applyTheme } from '../src/theme';
import { ToolGroup } from '../src/components/ToolGroup';
import { InlineRequest } from '../src/features/InlineRequest';
import { InteractionDialog } from '../src/features/Dialogs';
import type { Interaction } from '../src/model/types';
import '../src/styles/app.css';
applyTheme(
  new URLSearchParams(location.search).get('theme') === 'dark'
    ? 'dark'
    : 'light',
);
const runtime = new PreviewRuntime();
const sessionId = runtime.getSnapshot().activeSessionId;
const calls: unknown[] = [];
let resolveAnswer: (() => void) | undefined;
let rejectAnswer: ((error: Error) => void) | undefined;
let settled = 0;
const opened: string[] = [];
runtime.answer = async (...args) => {
  calls.push(args);
  await new Promise<void>((resolve, reject) => {
    resolveAnswer = resolve;
    rejectAnswer = reject;
  });
};
const kind = new URLSearchParams(location.search).get('kind');
const question = kind === 'question';
// The same request opened in its dialog, as the overview opens it, rather than in the conversation
const dialog = new URLSearchParams(location.search).get('view') === 'dialog';
const item: Interaction = {
  id: 'approval-local',
  sessionId,
  revision: 4,
  kind: question ? 'question' : 'approval',
  status: 'pending',
  title: 'update source',
  tool: 'edit_file',
  target: 'src/example.ts',
  command: 'node local-only.js',
  choices: question ? ['small patch', 'full rewrite'] : ['approve', 'always'],
  multiple: question,
};
function Fixture() {
  const [show, setShow] = useState(true);
  if (dialog)
    return (
      <RuntimeProvider runtime={runtime}>
        <InteractionDialog
          item={show ? item : null}
          onClose={() => {
            settled++;
            setShow(false);
          }}
        />
      </RuntimeProvider>
    );
  return (
    <RuntimeProvider runtime={runtime}>
      <ToolGroup
        rows={[
          {
            id: 'waiting-tool',
            parentId: null,
            role: 'tool',
            text: '',
            at: 'now',
            tool: {
              id: 'call1',
              name: 'execute',
              status: 'waiting',
              input: { command: 'node local-only.js' },
              output: '',
            },
          },
        ]}
        expanded={false}
        onFile={(path) => opened.push(path)}
        onAgent={() => {}}
      />
      <textarea
        data-check-scaffold
        aria-label="draft"
        defaultValue="keep this draft"
      />
      {show && (
        <InlineRequest
          item={item}
          onSecret={() => {}}
          onFile={(path) => opened.push(path)}
          onSettled={() => {
            settled++;
            setShow(false);
          }}
        />
      )}
    </RuntimeProvider>
  );
}
Object.assign(window, {
  fixture: {
    calls,
    opened,
    runtime,
    reject: () => rejectAnswer?.(new Error('controlled answer failure')),
    resolve: () => resolveAnswer?.(),
    settled: () => settled,
    switchAway: () =>
      runtime.change((state) => {
        state.sessions.push({ ...state.sessions[0]!, id: 'another-session' });
        state.activeSessionId = 'another-session';
      }),
    snapshot: () => JSON.stringify(runtime.getSnapshot()),
  },
});
// The window's provider: a request's actions are icons with tips
createRoot(document.getElementById('root')!).render(
  <Tooltip.Provider delayDuration={0}>
    <Fixture />
  </Tooltip.Provider>,
);
