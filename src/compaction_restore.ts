// What a conversation is given again once a summary took the place of its earlier messages: the
// skills it loaded, the files it worked on last, and its plan. The summary keeps in words what
// happened; these it keeps whole, so that the model goes on from the same instructions and the
// files as they are. They are found in the conversation's whole record, not in what the request
// still has, so that after a second summary they are the originals still, never a summary's
// account of them.
import { tokenLen } from './middleware/tool_result_prune.js';
import { escapeReminder } from './reminder_tag.js';
import type { Message } from './types.js';

/** A skill as the conversation loaded it last: its name, and its text from the record. */
export interface LoadedSkill {
  name: string;
  text: string;
}

/** A skill given back: cut to its start when it was longer than a skill may be. */
export interface RestoredSkill extends LoadedSkill {
  cut: boolean;
}

/** A file given back: whole, or by its name alone when it is too long to give. */
export interface RestoredFile {
  path: string;
  text?: string;
}

export interface Restored {
  /** Oldest loaded first. */
  skills: RestoredSkill[];
  /** Skills loaded earlier that did not fit inline, by name. */
  omittedSkills?: string[];
  /** The conversation has no tool to load a skill again with: a subagent that was given it. */
  cannotLoad?: boolean;
  /** Most recently changed first. */
  files: RestoredFile[];
  /** Files worked on that did not fit in this reminder, by path. */
  omittedFiles?: string[];
  /** The files are only named, whatever their length: a subagent reads again what it needs. */
  byName?: boolean;
  plan?: { path: string; text: string };
}

const SKILL_BLOCK =
  /<skill_content name="([^"]+)">[\s\S]*?(?:<\/skill_content>|$)/;

/** The calls of a record by their id, with whether each got a result that was no error. */
function callsOf(
  messages: readonly Message[],
): Map<string, { name: string; args: Record<string, unknown>; ok?: boolean }> {
  const calls = new Map<
    string,
    { name: string; args: Record<string, unknown>; ok?: boolean }
  >();
  for (const message of messages) {
    if (message.role === 'assistant')
      for (const call of message.tool_calls ?? [])
        calls.set(call.id, { name: call.name, args: call.args ?? {} });
    else if (message.role === 'tool' && message.tool_call_id) {
      const call = calls.get(message.tool_call_id);
      if (call) call.ok = message.status !== 'error';
    }
  }
  return calls;
}

/**
 * The skills a conversation loaded, the last load of each, the one loaded longest ago first: by
 * the `skill` tool, by `/skill`, or given to it before its task. A load that failed is none,
 * and so is one of a skill's reference files, which comes in the skill's name but is not it.
 */
export function loadedSkills(messages: readonly Message[]): LoadedSkill[] {
  const calls = callsOf(messages);
  const found = new Map<string, LoadedSkill>();
  for (const message of messages) {
    const loaded =
      message.internal === 'skill' ||
      (message.role === 'tool' &&
        message.name === 'skill' &&
        message.status !== 'error' &&
        !calls.get(message.tool_call_id ?? '')?.args.reference);
    if (!loaded) continue;
    const block = SKILL_BLOCK.exec(String(message.content ?? ''));
    if (!block) continue;
    const name = block[1]!;
    // Loaded again: it counts from the later load
    found.delete(name);
    found.set(name, { name, text: block[0] });
  }
  return [...found.values()];
}

const PATCH_PATHS = /^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm;

/**
 * The files a conversation read or changed with its file tools, as the model named them, the
 * one used last at the end. Only a call that succeeded counts: a read that was refused, by a
 * rule, a hook or the window's file backend, brings nothing back. A command that read a file is
 * not counted, nor a file a patch deleted.
 */
export function workedFiles(messages: readonly Message[]): string[] {
  const found = new Set<string>();
  const use = (path: unknown): void => {
    if (typeof path !== 'string' || !path.trim()) return;
    found.delete(path);
    found.add(path);
  };
  for (const call of callsOf(messages).values()) {
    if (!call.ok) continue;
    const args = call.args;
    if (['read_file', 'write_file', 'edit_file'].includes(call.name))
      use(args.file_path ?? args.filePath ?? args.path);
    else if (call.name === 'apply_patch')
      for (const match of String(args.patchText ?? '').matchAll(PATCH_PATHS))
        use(match[1]!.trim());
  }
  return [...found];
}

/** The files to name to a subagent after a summary: all files it used, the latest first. */
export function namedFiles(paths: readonly string[]): RestoredFile[] {
  return [...paths].reverse().map((path) => ({ path }));
}

/** A text cut to its start, at a line end where one is near, so that it costs `tokens` at most. */
export function startOf(text: string, tokens: number): string {
  if (tokenLen(text) <= tokens) return text;
  // The longest start that fits, found by halves
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (tokenLen(text.slice(0, middle)) <= tokens) low = middle;
    else high = middle - 1;
  }
  const start = text.slice(0, low);
  const line = start.lastIndexOf('\n');
  return line > low * 0.8 ? start.slice(0, line) : start;
}

/**
 * All loaded skills returned whole (oldest loaded first); if the model's context window
 * cannot fit all of them, `withLess` drops oldest skills and lists them in `omittedSkills`.
 */
export function skillsWithin(skills: readonly LoadedSkill[]): RestoredSkill[] {
  return skills.map((skill) => ({ ...skill, cut: false }));
}

/**
 * A text inside the message: nothing of it can end the reminder, nor the file or the plan it
 * is given in.
 */
const inner = (text: string): string =>
  escapeReminder(text).replace(/<(\/?(?:file|plan)\b)/gi, '&lt;$1');

/** A value inside an attribute: nothing of it reads as markup, and it is one line. */
const attribute = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[\r\n]+/g, ' ');

/**
 * The message that gives them back: a reminder of Circle's own, which no transcript shows, or
 * nothing when there is nothing to give. Nothing a file or a skill says can end the reminder.
 */
export function restoredMessage(
  id: string,
  restored: Restored,
): Message | undefined {
  const whole = restored.files.filter((file) => file.text !== undefined);
  const named = restored.files.filter((file) => file.text === undefined);
  const omittedSkills = restored.omittedSkills ?? [];
  const omittedFiles = restored.omittedFiles ?? [];
  if (
    !restored.skills.length &&
    !restored.files.length &&
    !restored.plan &&
    !omittedSkills.length &&
    !omittedFiles.length
  )
    return undefined;
  const parts: string[] = [
    'The conversation before this point was summarized. These were part of it and are given again as they are now: they hold as they did before the summary.',
  ];
  if (restored.skills.length)
    parts.push(
      'The skills you loaded:\n\n' +
        restored.skills
          .map(
            (skill) =>
              escapeReminder(skill.text) +
              (!skill.cut
                ? ''
                : restored.cannotLoad
                  ? `\n[the skill ${attribute(skill.name)} exceeded the model context window; see the conversation history or skill file on disk for the full text]`
                  : `\n[the skill goes on: load ${attribute(skill.name)} again for the rest]`),
          )
          .join('\n\n'),
    );
  if (omittedSkills.length)
    parts.push(
      (restored.cannotLoad
        ? 'Earlier skills not inlined here due to model context window budget (see the conversation history or skill files on disk):\n'
        : 'Earlier skills not inlined here due to model context window budget; load one again with the skill tool if needed:\n') +
        omittedSkills.map((name) => `- ${attribute(name)}`).join('\n'),
    );
  if (whole.length)
    parts.push(
      'The files you worked on last, as they are now:\n\n' +
        whole
          .map(
            (file) =>
              `<file path="${attribute(file.path)}">\n${inner(file.text!)}\n</file>`,
          )
          .join('\n\n'),
    );
  if (named.length)
    parts.push(
      (restored.byName
        ? 'The files you worked on last, by name; read one with read_file when you need its text, and before you change it:\n'
        : 'Also worked on, too long to give again; read one with read_file before you change it:\n') +
        named.map((file) => `- ${attribute(file.path)}`).join('\n'),
    );
  if (omittedFiles.length)
    parts.push(
      'Other files worked on, not inlined here due to budget; read one with read_file when needed:\n' +
        omittedFiles.map((path) => `- ${attribute(path)}`).join('\n'),
    );
  if (restored.plan)
    parts.push(
      `Your plan:\n\n<plan path="${attribute(restored.plan.path)}">\n${inner(restored.plan.text)}\n</plan>`,
    );
  return {
    id,
    role: 'user',
    internal: 'restored',
    content: `<system-reminder data-source="circle-restored">\n${escapeReminder(parts.join('\n\n'))}\n</system-reminder>`,
  };
}

/**
 * What an earlier give-back says once a later summary gave back again: it keeps its place in the
 * conversation, and says nothing more.
 */
export const EARLIER_RESTORED =
  '<system-reminder data-source="circle-restored">\nWhat an earlier summary gave back is given again after a later one.\n</system-reminder>';

/** What stands in place of a give-back that an endpoint had no room for. */
export const restoredLeftOut = (id: string): Message => ({
  id,
  role: 'user',
  internal: 'restored',
  content:
    '<system-reminder data-source="circle-restored">\nWhat the summary gave back is left out: the request was too long for the model. Load a skill or read a file again when you need it.\n</system-reminder>',
});
/** Whether something was given back that no answer has followed yet. */
export const endsGivenBack = (messages: readonly Message[]): boolean => {
  const last = messages.findLast(
    (message) => message.role !== 'user' || message.internal === 'restored',
  );
  return (
    last?.internal === 'restored' &&
    last.content !== restoredLeftOut('').content
  );
};

/** Messages with every give-back but the last made the short one that says so. */
export function laterRestoredOnly(messages: readonly Message[]): Message[] {
  const last = messages.findLastIndex(
    (message) => message.internal === 'restored',
  );
  return messages.map((message, index) =>
    message.internal === 'restored' && index !== last
      ? { ...message, content: EARLIER_RESTORED }
      : message,
  );
}

/**
 * The same with less in it, for a request that has no room for all of it: a file first, the
 * one changed longest ago, then the skill loaded longest ago, the plan last. Nothing when
 * nothing is left.
 */
export function withLess(restored: Restored): Restored | undefined {
  if (restored.files.length) {
    const dropped = restored.files.at(-1)!;
    return {
      ...restored,
      files: restored.files.slice(0, -1),
      omittedFiles: [...(restored.omittedFiles ?? []), dropped.path],
    };
  }
  if (restored.skills.length) {
    const dropped = restored.skills[0]!;
    return {
      ...restored,
      skills: restored.skills.slice(1),
      omittedSkills: [...(restored.omittedSkills ?? []), dropped.name],
    };
  }
  return undefined;
}
