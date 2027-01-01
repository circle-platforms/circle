// A full-screen session without a terminal, as the existing slash-command tests build one: the real runtime, store and
// event handling, a scripted model in place of the endpoint, and a data folder of its own. The terminal opens a sign-in
// page with the system's opener whatever options it is given: a test that can reach one calls shimBrowser first.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionApp } from '../../../src/tui/session_app.js';
import { ScriptedModel } from '../../../src/testing.js';
import {
  defaultSettings,
  saveSettings,
  type CircleSettings,
} from '../../../src/settings.js';
import {
  emptyUsage,
  type ModelRequest,
  type ModelResponse,
} from '../../../src/types.js';
import { stripAnsi } from '../../../src/ink/string_width.js';
import { cleanup, scratch } from '../../helpers.js';

type TestContext = Parameters<typeof scratch>[0];

export interface StoryOptions {
  settings?: CircleSettings;
  home?: string;
  workspace?: string;
  /** In place of the machine's home, for its user skill folders. */
  userHome?: string;
  /** Where a pack's local tools are installed. */
  localSkillsRoot?: string;
  integrations?: boolean;
}

export async function storySession(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0] = [],
  options: StoryOptions = {},
) {
  const home = options.home ?? scratch(t);
  const workspace = options.workspace ?? scratch(t);
  const userHome = options.userHome ?? scratch(t);
  const settings = options.settings ?? defaultSettings();
  const model = new ScriptedModel(replies);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  app.clipboard.copyNative = async () => true;
  await app.attach({
    workspace,
    home,
    userHome,
    ...(options.localSkillsRoot
      ? { localSkillsRoot: options.localSkillsRoot }
      : {}),
    settings,
    model,
    headless: true,
    integrations: options.integrations,
  });
  const runtime = app.runtime!;
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await (ui.sessions?.close() ?? runtime.close());
    await Promise.all(
      [...ui.browsers.values()].map((browser: any) => browser.close()),
    );
  });
  const key = async (name: string, char = ''): Promise<void> => {
    ui.handle({ type: 'key', key: name, char });
    await delay(20);
  };
  /** One key, as a person presses it; a single character is typed as itself. */
  const press = (name: string): void =>
    ui.handle({
      type: 'key',
      key: name,
      char: Array.from(name).length === 1 ? name : '',
    });
  const type = (text: string): void => {
    for (const char of text) press(char);
  };
  /** The screen as it is drawn now, without its colours. */
  const screen = (): string => {
    ui.repaint();
    return rendered.map(stripAnsi).join('\n');
  };
  return {
    app,
    ui,
    runtime,
    model,
    home,
    workspace,
    userHome,
    key,
    press,
    type,
    screen,
  };
}

export type Story = Awaited<ReturnType<typeof storySession>>;

/** What a person can read on the screen now: the notices, a card waiting for an answer, and the line that flashes. */
export function screenText(app: SessionApp): string {
  return [
    ...app.state.notices,
    app.state.dialog ? JSON.stringify(app.state.dialog) : '',
    app.state.flash ?? '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** A card that waits for an answer, as it was when it opened. */
export interface CardSeen {
  /**
   * secret-choice: the first card of a secret or input prompt (enter secret / enter value, cancel); secret-entry:
   * the entry card that follows it, or that comes up on its own; other: any other card.
   */
  stage: 'secret-choice' | 'secret-entry' | 'other';
  title: string;
  options: string[];
  /** Everything the card said when it opened, as JSON text. */
  text: string;
}

/** What a card gets: a key, the first option that matches (or does not), or the value of a secret prompt. */
export type CardAction =
  | 'enter'
  | 'escape'
  | { choose: RegExp }
  | { avoid: RegExp }
  | { secret: string };

export interface Submitted {
  /** The cards that came up, as JSON text, each as it opened (nothing typed in it yet). */
  cards: string[];
  seen: CardSeen[];
  /** The screen as drawn while a secret was typed, before it was sent. */
  frames: string[];
}

/**
 * Types a line the way a person does and waits until it is done. A card that waits for an answer is answered with
 * `answer`: 'enter' takes the first choice (which allows once), 'escape' declines, or a function decides per card.
 * A secret or input prompt is answered with {secret: value}: its first card takes 'enter secret' or 'enter value',
 * its entry the typed value.
 */
export async function submit(
  story: Story,
  line: string,
  {
    answer = 'enter',
    within = 30000,
    settle = 0,
  }: {
    answer?: 'enter' | 'escape' | ((card: CardSeen) => CardAction);
    within?: number;
    /** After the line is done, keep answering cards that come up late until none came for this many milliseconds. */
    settle?: number;
  } = {},
): Promise<Submitted> {
  const seen: CardSeen[] = [];
  const cards: string[] = [];
  const frames: string[] = [];
  let secret: string | undefined;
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
  let quietSince = Date.now();
  while (!done || Date.now() - quietSince < settle) {
    if (Date.now() > deadline)
      throw new Error(
        `${line} did not finish in ${within} ms; on the screen: ${screenText(story.app)}`,
      );
    const dialog = story.app.state.dialog;
    if (!dialog) {
      await delay(20);
      if (!done) quietSince = Date.now();
      continue;
    }
    quietSince = Date.now();
    const options = [...(dialog.options ?? [])];
    const card: CardSeen = {
      stage:
        dialog.title !== 'secret' && dialog.title !== 'input'
          ? 'other'
          : options.includes('enter secret') || options.includes('enter value')
            ? 'secret-choice'
            : 'secret-entry',
      title: String(dialog.title ?? ''),
      options,
      text: JSON.stringify(dialog),
    };
    seen.push(card);
    cards.push(card.text);
    if (card.stage === 'secret-entry') {
      // After a choice that said "enter secret" its value is typed; a masked entry that comes up on its own is the
      // answer's to fill, or to leave
      if (secret === undefined) {
        const action = typeof answer === 'function' ? answer(card) : answer;
        secret =
          typeof action === 'object' && 'secret' in action
            ? action.secret
            : undefined;
      }
      if (secret === undefined) story.press('escape');
      else {
        story.type(secret);
        frames.push(story.screen());
        secret = undefined;
        story.press('enter');
      }
    } else {
      const action = typeof answer === 'function' ? answer(card) : answer;
      if (action === 'enter' || action === 'escape') story.press(action);
      else if ('secret' in action) {
        if (card.stage !== 'secret-choice')
          throw new Error(
            `a secret was given to a card that does not ask for one: ${card.text}`,
          );
        secret = action.secret;
        story.press('enter');
      } else {
        const index =
          'choose' in action
            ? options.findIndex((option) => action.choose.test(option))
            : options.findIndex((option) => !action.avoid.test(option));
        if (index < 0 || index > 8)
          throw new Error(`no option to choose in: ${card.text}`);
        story.press(String(index + 1));
      }
    }
    await delay(20);
  }
  await running;
  if (failure) throw failure;
  return { cards, seen, frames };
}

export type PromptKind = 'username' | 'password';

/** A prompt for a secret that was shown, and what it asked for. */
export interface Prompt {
  kind: PromptKind | undefined;
  text: string;
}

/** What a prompt for a secret asks for: a prompt for a password may name the user, so the password is told first. */
export function promptKind(text: string): PromptKind | undefined {
  if (/pass ?word|密码/i.test(text)) return 'password';
  if (/user ?name|user id|account|login name|用户名|账号/i.test(text))
    return 'username';
  return undefined;
}

/**
 * Answers the prompts of a sign-in with a user name and a password, as a person types them: the user name when it is
 * asked for, and the passwords one by one for the passwords that are asked for. Every prompt is noted, with its kind.
 * Any other card is declined.
 */
export function typing(
  answers: { username?: string; passwords: readonly string[] },
  prompts: Prompt[] = [],
): (card: CardSeen) => CardAction {
  const passwords = [...answers.passwords];
  return (card) => {
    if (card.stage === 'other') return 'escape';
    const kind = promptKind(card.text);
    prompts.push({ kind, text: card.text });
    if (kind === 'username' && answers.username !== undefined)
      return { secret: answers.username };
    if (kind === 'password' && passwords.length)
      return { secret: passwords.shift()! };
    return 'escape';
  };
}

/** The files under these folders that hold any of these texts, as bytes: where a secret must not be kept. */
export function filesMentioning(
  folders: string[],
  texts: string[],
): { path: string; text: string }[] {
  const found: { path: string; text: string }[] = [];
  const needles = texts.map((text) => ({ text, bytes: Buffer.from(text) }));
  const walk = (folder: string): void => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        let bytes: Buffer;
        try {
          bytes = readFileSync(path);
        } catch {
          continue;
        }
        for (const needle of needles)
          if (bytes.includes(needle.bytes))
            found.push({ path, text: needle.text });
      }
    }
  };
  for (const folder of folders) walk(folder);
  return found;
}

/** Settings with the Hub extension on, as the person turned it on, saved in this home. */
export function withHubExtension(home: string): CircleSettings {
  const settings = defaultSettings();
  settings.extensions = { ...settings.extensions, hub: { enabled: true } };
  saveSettings(settings, home);
  return settings;
}

/**
 * A model that calls this tool whenever it is the person's turn, and says so once the tool answered; enough replies
 * for a few turns.
 */
export const toolUser = (
  tool: string,
): ConstructorParameters<typeof ScriptedModel>[0] =>
  Array.from(
    { length: 16 },
    (_, n) =>
      async (request: ModelRequest): Promise<ModelResponse> => ({
        message:
          request.messages.at(-1)?.role === 'tool'
            ? { id: `answer-${n}`, role: 'assistant', content: `answer ${n}` }
            : {
                id: `call-${n}`,
                role: 'assistant',
                content: '',
                tool_calls: [{ id: `tool-${n}`, name: tool, args: {} }],
              },
        usage: emptyUsage(),
      }),
  );
