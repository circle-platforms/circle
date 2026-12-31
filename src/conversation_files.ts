import { open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mentions, WRITTEN_PICTURES } from './mentions.js';
import { WORKFLOW_RUNS_FOLDER } from './sandbox.js';
import type { Message } from './types.js';

/*
 * What a conversation has beside the database, in its project's data folder: the results too
 * long for a request in `large_tool_results/`, the messages a summary replaced in
 * `conversation_history/`, its plan, its pictures (pasted in `pasted_images/`, of the screen or
 * a page in `screenshots/`, sent with a message to a model that reads none in `images/`) and a
 * folder in `workflow_runs/` for each workflow it ran. A file is named here from the data
 * folder, as the model names the first ones; pictures it names by their whole path. No two
 * conversations have the same one, but for a copy of one: its messages and its context name the
 * files of the first.
 */
const TEXTS = ['large_tool_results', 'conversation_history'];
const PICTURES = ['pasted_images', 'screenshots', 'images'];
// In a path of Windows, and in the JSON of one, backslashes stand between. In JSON a new line or
// a tab before a name is a backslash and a letter
const NAMED = new RegExp(
  String.raw`(?:\b|(?<=\\[bfnrt]))(${[...TEXTS, WORKFLOW_RUNS_FOLDER, ...PICTURES].join('|')})[\\/]+(` +
    [
      String.raw`[a-f0-9]{24}\.(?:txt|jsonl)`,
      String.raw`w[a-f0-9]{8}\b`,
      String.raw`(?:[a-f0-9]{16}|\d{4}-\d\d-\d\dT[\d-]+Z(?:-browser)?)\.(?:png|jpg|gif|webp)`,
    ].join('|') +
    ')',
  'g',
);
const namedIn = (text: string, folders: readonly string[]): string[] =>
  [...text.matchAll(NAMED)]
    .filter(([, folder]) => folders.includes(folder!))
    .map(([, folder, name]) => `/${folder}/${name}`);
const RUN_STARTED = 'started as run ';
const RUN = new RegExp(`${RUN_STARTED}(w[a-f0-9]{8})\\b`, 'g');
const runsStartedIn = (text: string): string[] =>
  [...text.matchAll(RUN)].map(([, id]) => `/${WORKFLOW_RUNS_FOLDER}/${id}`);
export const filesNamedIn = (text: string): string[] => [
  ...namedIn(text, [...TEXTS, WORKFLOW_RUNS_FOLDER, ...PICTURES]),
  ...runsStartedIn(text),
];
/** Words of which a text that names one of these files has one. */
export const wordsNaming = (files: ReadonlySet<string>): string[] => {
  const folders = new Set([...files].map((file) => file.split('/')[1]!));
  const words = [
    ...folders,
    ...(folders.has(WORKFLOW_RUNS_FOLDER) ? [RUN_STARTED] : []),
  ];
  // A text with `pasted_images` has `images` too: each word more is looked for in all of them
  return words.filter(
    (word) => !words.some((other) => other !== word && word.includes(other)),
  );
};

/** Before the path, where the model is told of a tool's result that was put in a file. */
export const KEPT_IN_FULL = 'it was kept in full in ';
const KEPT = new RegExp(
  `${KEPT_IN_FULL}(/large_tool_results/[a-f0-9]{24}\\.txt)`,
  'g',
);
const SCREENSHOT_TOOLS = ['screenshot', 'browser_screenshot'];
const WRITTEN = new RegExp(
  `^${WRITTEN_PICTURES.replace('[', '\\[')}(.*)\\]$`,
  'gm',
);
/** Words of which a message in which Circle tells of a file has one. */
export const TOLD = [KEPT_IN_FULL, RUN_STARTED, 'images', 'screenshots'];
/** What a person gave with `/skill` stands before the text of the skill. */
export const SKILL_ARGUMENTS =
  /\nUser arguments: ([\s\S]*?)\nFollow it for subsequent requests until/;
/**
 * The files that Circle itself tells of in a message, and so made for its conversation or for the
 * one it is a copy of. Elsewhere a file is named in passing, and another's: a list of a folder, or
 * what a person quotes.
 */
export function filesToldIn({
  role,
  name,
  internal,
  shell,
  inlined,
  content,
}: Message): string[] {
  if (role === 'tool' || internal === 'job_notice')
    return [
      ...[...content.matchAll(KEPT)].map(([, file]) => file!),
      ...(name === 'workflow' ? runsStartedIn(content) : []),
      ...(SCREENSHOT_TOOLS.includes(name ?? '')
        ? namedIn(content, ['screenshots'])
        : []),
    ];
  // A person sends a message, a goal, a loop or a skill. What a command of theirs printed is not
  // theirs, nor is the text of a file that they name, or of the skill
  if (role !== 'user' || shell) return [];
  const sent =
    internal === 'skill'
      ? (SKILL_ARGUMENTS.exec(content)?.[1] ?? '')
      : internal && !['goal', 'loop'].includes(internal)
        ? ''
        : inlined
          ? `${content.slice(0, inlined.start)}\n${content.slice(inlined.end)}`
          : content;
  return [
    ...namedIn(mentions(sent).join('\n'), ['pasted_images']),
    ...[...sent.matchAll(WRITTEN)].flatMap(([, paths]) =>
      namedIn(paths!, ['images']),
    ),
  ];
}

/** The runs of these conversations, by the record each run has in its folder. */
export async function runsOf(
  sessionIds: ReadonlySet<string>,
  projects: string,
): Promise<string[]> {
  const runs: string[] = [];
  for (const project of await names(projects))
    for (const run of await names(
      join(projects, project, WORKFLOW_RUNS_FOLDER),
    )) {
      const owner = await ownerOf(
        join(projects, project, WORKFLOW_RUNS_FOLDER, run),
      );
      if (owner && sessionIds.has(owner))
        runs.push(`/${WORKFLOW_RUNS_FOLDER}/${run}`);
    }
  return runs;
}
/** A record can be long, and says at its beginning whose it is. */
async function ownerOf(folder: string): Promise<string | undefined> {
  const record = await open(join(folder, 'run.json')).catch(() => undefined);
  if (!record) return undefined;
  try {
    const { buffer, bytesRead } = await record.read(
      Buffer.alloc(512),
      0,
      512,
      0,
    );
    const head = buffer.toString('utf8', 0, bytesRead);
    return /"sessionId": *"([^"]+)"/.exec(head)?.[1];
  } catch {
    return undefined;
  } finally {
    await record.close();
  }
}
const names = (folder: string): Promise<string[]> =>
  readdir(folder).catch(() => []);

/** Removes files from every project's data folder: a conversation can move, and its files stay behind. */
export async function removeFiles(
  files: ReadonlySet<string>,
  projects: string,
): Promise<void> {
  const folders = new Set([...files].map((file) => file.split('/')[1]!));
  for (const project of folders.size ? await names(projects) : [])
    for (const folder of folders)
      for (const name of await names(join(projects, project, folder)))
        if (files.has(`/${folder}/${name}`))
          // One that cannot be removed stays, as harmless as before
          await rm(join(projects, project, folder, name), {
            recursive: true,
            force: true,
            maxRetries: 3,
          }).catch(() => {});
}
