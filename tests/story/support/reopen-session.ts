// A full-screen session that can be closed and opened again over the same Circle home and folder, the way a person
// closes Circle and starts it again. support/session.ts closes its session only when the test ends; here close() can be
// called in the middle of a test, and the end of the test closes what is still open. A test may give any model: a
// scripted one, or one that talks to a gateway on loopback.
import { setTimeout as delay } from 'node:timers/promises';
import { SessionApp } from '../../../src/tui/session_app.js';
import { ScriptedModel } from '../../../src/testing.js';
import { defaultSettings, type CircleSettings } from '../../../src/settings.js';
import type { ChatModel } from '../../../src/types.js';
import { stripAnsi } from '../../../src/ink/string_width.js';
import { cleanup, scratch } from '../../helpers.js';
import { shimBrowser } from './browser-shim.js';

type TestContext = Parameters<typeof scratch>[0];

/** What a scripted model says, in order. */
export type Replies = NonNullable<
  ConstructorParameters<typeof ScriptedModel>[0]
>;

export interface OpenOptions {
  /** What a scripted model says, in order; ignored when a model is given. */
  replies?: Replies;
  model?: ChatModel;
  settings?: CircleSettings;
  home?: string;
  workspace?: string;
  userHome?: string;
  /** Start the way `circle -c` does: the latest saved session of this folder. */
  continue?: boolean;
  /** Answer cards by itself, as a person who chose auto mode. */
  auto?: boolean;
}

export async function openStory(t: TestContext, options: OpenOptions = {}) {
  // No page may open in a real browser, whatever a test goes on to do
  shimBrowser(t, { follow: false });
  const home = options.home ?? scratch(t);
  const workspace = options.workspace ?? scratch(t);
  const settings = options.settings ?? defaultSettings();
  // A person who chose auto mode has it in every session that opens, the one `/continue` opens included
  if (options.auto) settings.default_mode = 'auto';
  const scripted = new ScriptedModel(options.replies ?? []);
  const model: ChatModel = options.model ?? scripted;
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  // Nothing is written to the terminal this test runs in
  app.terminal = {
    platform: 'darwin',
    write: () => {},
    input: () => {},
    kill: () => {},
  } as unknown as typeof app.terminal;
  app.clipboard.copyNative = async () => true;
  await app.attach({
    workspace,
    home,
    userHome: options.userHome ?? scratch(t),
    settings,
    model,
    headless: true,
    ...(options.continue ? { continue: true } : {}),
  });
  const runtime = app.runtime!;
  if (options.auto) runtime.setMode('auto');
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      ui.off?.();
      ui.offSignals?.();
      if (ui.flashTimer) clearTimeout(ui.flashTimer);
      ui.input.close();
      for (const view of ui.views.values()) view.interactions.close();
      await Promise.all([
        ui.sessions?.close() ?? runtime.close(),
        ...[...ui.browsers.values()].map((browser: any) => browser.close()),
        // Leaving Circle closes the device consoles it holds
        ...[...ui.terminals.values()].map((terminals: any) =>
          terminals.close(),
        ),
      ]);
    })());
  cleanup(t, close);
  const key = async (name: string, char = ''): Promise<void> => {
    ui.handle({ type: 'key', key: name, char });
    await delay(20);
  };
  /** The screen as a person reads it now, without colours. */
  const screen = (): string => {
    ui.repaint();
    return rendered.map(stripAnsi).join('\n');
  };
  return {
    app,
    ui,
    runtime,
    screen,
    /** The scripted model, whose requests a test reads; with another model given, an empty one. */
    model: scripted,
    home,
    workspace,
    key,
    close,
  };
}

export type OpenStory = Awaited<ReturnType<typeof openStory>>;

/** What a person can read of the cards and notices of a session now. */
export function seenOnCards(story: OpenStory): string {
  return [
    ...story.app.state.notices,
    story.app.state.dialog ? JSON.stringify(story.app.state.dialog) : '',
    story.app.state.flash ?? '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Types a line the way a person does and waits until it is done. A card that waits for an answer is answered with
 * `answer` ('enter' takes the first choice, which allows once; 'escape' declines) and kept in `cards`.
 */
export async function submitAnswering(
  story: OpenStory,
  line: string,
  {
    answer = 'enter',
    within = 30000,
  }: { answer?: 'enter' | 'escape'; within?: number } = {},
): Promise<{ cards: string[] }> {
  const cards: string[] = [];
  let done = false;
  let failure: unknown;
  const running = story.app
    .submit(line)
    .catch((error: unknown) => {
      failure = error;
    })
    .finally(() => {
      done = true;
    });
  const deadline = Date.now() + within;
  while (!done) {
    if (Date.now() > deadline)
      throw new Error(
        `${line} did not finish in ${within} ms; on the screen: ${seenOnCards(story)}`,
      );
    if (story.app.state.dialog) {
      cards.push(JSON.stringify(story.app.state.dialog));
      await story.key(answer);
    } else await delay(20);
  }
  await running;
  if (failure) throw failure;
  return { cards };
}
