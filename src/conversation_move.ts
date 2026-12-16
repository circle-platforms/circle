// `/cd`: one conversation goes on in another folder, with its history. The session manager closes it
// and opens it again there (SessionRuntimeManager.replace); this is what the terminal and the
// desktop application share of it.
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { expandUser } from './paths.js';
import type { AgentRuntime } from './runtime.js';
import type { Message } from './types.js';

/**
 * What a conversation keeps when it is opened again in another folder: its mode, model,
 * thinking level and plan. Taken while it is still open; the function it gives puts them back.
 */
export function keepConversation(
  runtime: AgentRuntime,
): (owner: AgentRuntime) => void {
  const mode = runtime.mode;
  const model = runtime.harness.model.model;
  const effort = runtime.options.settings.default_thinking;
  const plan = runtime.plan();
  return (owner) => {
    if (owner.harness.model.model !== model) owner.setModel(model);
    if (effort) owner.setThinkingLevel(effort);
    owner.setMode(mode);
    if (plan?.text) {
      mkdirSync(dirname(owner.planFile.path), { recursive: true });
      writeFileSync(owner.planFile.path, plan.text);
    }
  };
}

/** The folder typed after `/cd`: quoted or dragged in, under `~`, or relative to the one it leaves. */
export function typedFolder(
  typed: string,
  from: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let path = typed.trim();
  const quoted = /^(["'])(.*)\1$/s.exec(path);
  if (quoted) path = quoted[2]!;
  // A terminal writes a dragged-in path with its spaces escaped
  else if (platform !== 'win32') path = path.replace(/\\(.)/gs, '$1');
  path = expandUser(path);
  return isAbsolute(path) ? resolve(path) : resolve(from, path);
}

/** What the model is told: its own words about files so far are about the folder it left. */
export function movedForModel(from: string, to: string): Message {
  return {
    // Read by the notice of a folder that goes away: this one is there
    id: `workspace-folder:there:${randomUUID()}`,
    role: 'user',
    internal: 'workspace-folder',
    content: `[Circle system] The user moved this conversation to another folder: ${to}. It was in ${from}. Commands, relative paths and the project's instructions are those of the new folder from here on; what you read before is of the old one.`,
  };
}

export function movedForPerson(
  from: string,
  to: string,
  chinese = false,
): string {
  return chinese
    ? `会话已移到 ${to} · 原来在 ${from}`
    : `moved to ${to} · was in ${from}`;
}
