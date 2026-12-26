// Model setup and the trust question, asked line by line, for a run that has a terminal on
// standard input but does not open the full-screen interface (`circle -p`, `--line`, a
// redirected standard output). The questions go to standard error so that standard output
// keeps only the answers.
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { addressAlone, normalizeBaseUrl } from './probe.js';
import {
  connectionModels,
  connectionSummary,
  modelRow,
  type ConnectionModels,
} from './connection_models.js';
import {
  openCodeProvider,
  PROVIDER_PRESETS,
  providerPreset,
  type ProviderPreset,
} from './providers.js';
import {
  defaultAuth,
  defaultSettings,
  keepsSavedKey,
  loadCredentials,
  loadSettings,
  saveCredentials,
  withConnectionLock,
  saveSettingsChange,
  trustFolder,
  withConnection,
  type CircleSettings,
} from './settings.js';
import { circleHome, normalizeWorkspace } from './paths.js';
import { OPENCODE_PROTOCOL, PROTOCOLS } from './protocols.js';
import { OpenCodeLists } from './opencode.js';
import {
  CHATGPT_RESOURCE,
  chatgptModels,
  signInWithChatGPT,
} from './chatgpt_plan.js';
import { openInBrowser } from './open_url.js';
export interface LinePrompter {
  // The next line typed, or undefined once input has ended or ctrl+c was pressed.
  ask(question: string, secret?: boolean): Promise<string | undefined>;
  say(text: string): void;
  close(): void;
}
export function terminalPrompter(
  input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): LinePrompter {
  let muted = false;
  const sink = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) output.write(chunk);
      done();
    },
  });
  const terminal = Boolean(input.isTTY);
  const reader = createInterface({ input, output: sink, terminal });
  const lines: string[] = [];
  const waiting: ((line: string | undefined) => void)[] = [];
  let ended = false;
  reader.on('line', (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else lines.push(line);
  });
  reader.on('close', () => {
    ended = true;
    for (const next of waiting.splice(0)) next(undefined);
  });
  reader.on('SIGINT', () => {
    output.write('\n');
    reader.close();
  });
  return {
    ask(question, secret = false) {
      if (lines.length) {
        // Typed ahead: a terminal has shown it already.
        output.write(question + '\n');
        return Promise.resolve(lines.shift());
      }
      if (ended) return Promise.resolve(undefined);
      if (secret) {
        // The key is not echoed: what readline draws goes nowhere until enter.
        output.write(question);
        reader.setPrompt('');
        muted = true;
      } else reader.setPrompt(question);
      reader.prompt();
      return new Promise((resolveLine) =>
        waiting.push((line) => {
          if (secret) {
            muted = false;
            if (line !== undefined) output.write('\n');
          }
          resolveLine(line);
        }),
      );
    },
    say(text) {
      output.write(text + '\n');
    },
    close() {
      reader.close();
    },
  };
}
/** `kept`: the option an empty enter keeps. */
async function pick(
  io: LinePrompter,
  label: string,
  options: string[],
  kept?: string,
): Promise<string | undefined> {
  io.say(label);
  options.forEach((option, index) => io.say(`  [${index + 1}] ${option}`));
  const question = `number${kept ? ` [${options.indexOf(kept) + 1}]` : ''}: `;
  while (true) {
    const raw = (await io.ask(question))?.trim();
    if (raw === undefined) return undefined;
    if (!raw && kept) return kept;
    const index = /^\d+$/.test(raw) ? Number(raw) : 0;
    if (index >= 1 && index <= options.length) return options[index - 1];
    io.say('Pick one of the numbers.');
  }
}
/**
 * `notListed`: what to say of an id outside the list, for a service that takes no other. `kept`: the
 * model an empty enter keeps, where the list still has it.
 */
async function pickModel(
  io: LinePrompter,
  models: string[],
  named?: ConnectionModels['named'],
  notListed?: (model: string) => string,
  kept = '',
): Promise<string | undefined> {
  io.say(
    notListed
      ? 'Model (a number, or an id from the list):'
      : models.length
        ? 'Model (a number, or any model id; an id that is not listed is not checked):'
        : 'Model id (the endpoint listed none, so it is not checked):',
  );
  models.forEach((model, index) => {
    const { label, about } = modelRow(model, named);
    io.say(`  [${index + 1}] ${label}${about ? ` · ${about}` : ''}`);
  });
  const keep = models.includes(kept);
  while (true) {
    const raw = (await io.ask(keep ? `model [${kept}]: ` : 'model: '))?.trim();
    if (raw === undefined) return undefined;
    if (!raw && keep) return kept;
    if (/^\d+$/.test(raw) && models.length) {
      const index = Number(raw);
      if (index >= 1 && index <= models.length) return models[index - 1];
    } else if (raw && notListed && !models.includes(raw)) {
      io.say(notListed(raw));
      continue;
    } else if (raw) return raw;
    io.say('Type a model id, or one of the numbers.');
  }
}
/**
 * The key of a provider that is asked for nothing else, and the address it is for: `url`, or one
 * typed in place of the key.
 */
async function askKeyOnly(
  io: LinePrompter,
  provider: ProviderPreset,
  url: string,
  previous: CircleSettings,
  savedKey: string,
): Promise<{ url: string; key: string } | undefined> {
  io.say(`Make a key at ${provider.keyPage}, under API keys.`);
  while (true) {
    const keep = Boolean(savedKey) && keepsSavedKey(previous, url);
    io.say(`The key is for ${url}. To use another address, type it here.`);
    const typed = (
      await io.ask(
        keep ? 'API KEY (enter keeps the saved one): ' : 'API KEY: ',
        true,
      )
    )?.trim();
    if (typed === undefined) return undefined;
    if (/^https?:\/\//i.test(typed) && !addressAlone(typed))
      io.say('Enter the address alone, then the key.');
    else if (/^https?:\/\//i.test(typed))
      try {
        url = normalizeBaseUrl(typed, provider.protocol!);
      } catch (error) {
        io.say(
          `Not an API URL: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    else if (typed || keep) return { url, key: typed || savedKey };
    else io.say('Enter a key.');
  }
}
// Setup: the URL, the key, the protocol when the endpoint does not tell, and the model.
// Enter keeps the saved URL, and the saved key while the URL stays on its host. Returns the
// saved settings, or undefined when it was left unfinished (the reason is said).
export async function runLineInit(
  home: string,
  io: LinePrompter = terminalPrompter(),
  plan: {
    signIn?: typeof signInWithChatGPT;
    open?: (url: string) => Promise<void>;
    userHome?: string;
    /** The Responses base; only checks point it at a local gateway. */
    baseUrl?: string;
  } = {},
): Promise<CircleSettings | undefined> {
  try {
    io.say('Set up Circle');
    let previous: CircleSettings;
    try {
      previous = loadSettings(home);
    } catch {
      previous = defaultSettings();
    }
    let savedUrl = '';
    let savedKey = '';
    /** The plan in use, whose address asks for nothing but a key. */
    let inUse: ProviderPreset | undefined;
    if (previous.initialized) {
      savedUrl = previous.auth.base_url;
      const own = openCodeProvider(savedUrl, previous.auth);
      if (own) inUse = providerPreset(own);
      try {
        savedKey =
          loadCredentials(home)[previous.auth.api_key_ref || 'api_key'] || '';
      } catch {
        savedKey = '';
      }
    }
    const providerName = await pick(
      io,
      'which provider?',
      PROVIDER_PRESETS.map((item) => item.name),
      inUse?.name,
    );
    if (!providerName) {
      io.say('Setup was not finished.');
      return undefined;
    }
    let provider = PROVIDER_PRESETS.find((item) => item.name === providerName)!;
    if (provider.source === 'signin') return await lineSignIn(home, io, plan);
    // The address in use is offered where it answers: a plan's own answers nothing under custom
    const defaultUrl =
      provider.id === (inUse?.id ?? 'custom') ? savedUrl : provider.baseUrl;
    let url: string;
    let key: string;
    if (provider.keyPage) {
      const answered = await askKeyOnly(
        io,
        provider,
        defaultUrl,
        previous,
        savedKey,
      );
      if (!answered) {
        io.say('Setup was not finished.');
        return undefined;
      }
      ({ url, key } = answered);
    } else {
      const typedUrl = await io.ask(
        `API URL${defaultUrl ? ` [${defaultUrl}]` : ''}: `,
      );
      url = typedUrl?.trim() || defaultUrl;
      // OpenCode's own address, typed as a custom one: its list says how each model is asked
      const own =
        provider.id === 'custom'
          ? openCodeProvider(
              url,
              previous.initialized ? previous.auth : undefined,
            )
          : undefined;
      if (own) {
        provider = providerPreset(own);
        io.say(`This is ${provider.name}.`);
      }
      // A key saved for another host is not sent to this one
      const keep = Boolean(savedKey) && keepsSavedKey(previous, url);
      const typedKey =
        typedUrl === undefined
          ? undefined
          : await io.ask(
              keep ? 'API KEY (enter keeps the saved one): ' : 'API KEY: ',
              true,
            );
      if (typedKey === undefined) {
        io.say('Setup was not finished.');
        return undefined;
      }
      key = typedKey.trim() || (keep ? savedKey : '');
    }
    if (!url || (!key && !savedKey)) {
      io.say('Both the URL and the key are needed.');
      return undefined;
    }
    let base: string;
    try {
      base = normalizeBaseUrl(
        url,
        provider.keyPage ? provider.protocol! : 'openai',
      );
    } catch (error) {
      io.say(
        `Not an API URL: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
    if (!key) {
      io.say('Enter the key for this endpoint: the saved one is for another.');
      return undefined;
    }
    if (provider.source === 'endpoint')
      io.say('Asking the endpoint for its models…');
    let found: ConnectionModels;
    try {
      found = await connectionModels(base, key, provider.id, undefined, home);
    } catch (error) {
      if (!provider.keyPage) throw error;
      // The service's own sentence: a refused key, no plan, or no list to choose from
      io.say(error instanceof Error ? error.message : String(error));
      io.say('Setup was not finished.');
      return undefined;
    }
    io.say(found.kept ?? connectionSummary(found));
    if (found.usage) io.say(found.usage);
    const protocol =
      (found.inferred || found.status === 'failed') && !provider.protocol
        ? await pick(io, 'Which kind of API is it?', [...PROTOCOLS])
        : found.protocol;
    const model =
      protocol &&
      (await pickModel(
        io,
        found.models,
        found.named,
        protocol === OPENCODE_PROTOCOL
          ? (id) =>
              new OpenCodeLists(circleHome(home)).notListed(base, id).refusal
          : undefined,
        protocol === OPENCODE_PROTOCOL ? previous.auth.model : undefined,
      ));
    if (!protocol || !model) {
      io.say('Setup was not finished.');
      return undefined;
    }
    const connection = withConnection(
      {
        ...defaultAuth(),
        provider: provider.id,
        protocol,
        base_url: normalizeBaseUrl(found.base_url || base, protocol),
        model,
      },
      home,
    );
    const settings = withConnectionLock(home, () => {
      saveCredentials({ api_key: key }, home);
      return saveSettingsChange(home, (saved) => {
        if (
          saved.auth.base_url.replace(/\/+$/, '') !==
          connection.auth.base_url.replace(/\/+$/, '')
        )
          saved.enabled_models = [];
        saved.auth = connection.auth;
        saved.initialized = true;
      });
    });
    io.say('Saved settings.json and credentials.json in the data folder.');
    return settings;
  } finally {
    io.close();
  }
}
// Sign in with ChatGPT from a line prompt: the browser must reach this machine, since a
// pasted address cannot be read while the callback is awaited on the same input.
async function lineSignIn(
  home: string,
  io: LinePrompter,
  plan: {
    signIn?: typeof signInWithChatGPT;
    open?: (url: string) => Promise<void>;
    userHome?: string;
    /** The Responses base; only checks point it at a local gateway. */
    baseUrl?: string;
  },
): Promise<CircleSettings | undefined> {
  io.say('Continue with ChatGPT: sign in in your browser.');
  let account;
  try {
    account = await (plan.signIn ?? signInWithChatGPT)({
      home,
      userHome: plan.userHome,
      open: plan.open ?? openInBrowser,
      progress: ({ url }) =>
        io.say(`If it did not open, open this address:\n${url}`),
    });
  } catch (error) {
    io.say(error instanceof Error ? error.message : String(error));
    return undefined;
  }
  const base = plan.baseUrl ?? CHATGPT_RESOURCE;
  let models: string[] = [];
  try {
    models = await chatgptModels(base, account.access_token!);
    io.say(`discovered ${models.length} models (chatgpt)`);
  } catch (error) {
    io.say(
      `model discovery failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const model = await pickModel(io, models);
  if (!model) {
    io.say('Setup was not finished.');
    return undefined;
  }
  const settings = withConnectionLock(home, () =>
    saveSettingsChange(home, (saved) => {
      if (saved.auth.base_url.replace(/\/+$/, '') !== base)
        saved.enabled_models = [];
      saved.auth = {
        ...defaultAuth(),
        provider: 'chatgpt',
        protocol: 'chatgpt',
        base_url: base,
        model,
      };
      saved.initialized = true;
    }),
  );
  io.say(
    'Saved settings.json; the ChatGPT sign-in is kept in the data folder.',
  );
  return settings;
}
// The trust question for a folder Circle has not worked in. Returns the settings with the
// folder trusted (and saved), or undefined when it was not trusted.
export async function runLineTrust(
  settings: CircleSettings,
  workspace: string,
  home: string,
  io: LinePrompter = terminalPrompter(),
): Promise<CircleSettings | undefined> {
  try {
    const target = normalizeWorkspace(workspace);
    io.say('Trust this folder?');
    io.say(`  ${target}`);
    io.say(
      "Circle reads, edits and runs commands here, asking first for anything that\nchanges files. Trusting also loads the folder's own commands, skills,\nextensions and hooks. Hooks are shell commands.",
    );
    const answer = (await io.ask('trust it? [y/N]: '))?.trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') {
      io.say('Not trusted.');
      return undefined;
    }
    saveSettingsChange(home, (saved) => {
      saved.trusted_folders = trustFolder(saved, target).trusted_folders;
    });
    return trustFolder(settings, target);
  } finally {
    io.close();
  }
}
