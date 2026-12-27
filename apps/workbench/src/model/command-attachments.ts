import { holdsWords } from './goal';
import { promptAttachments } from './state';
import type { Attachment } from './types';

/** Whether `/loop` starts one: the other forms list the loops or stop them. */
const startsLoop = (args: string): boolean =>
  !/^(?:$|list$|stop(?:\s|$))/.test(args.trim());
/** A pasted text stands in the box as a mark. The command gets the text itself, each mark the paste it was made for. */
export function withPastes(
  args: string,
  attachments: readonly Attachment[],
): { args: string; rest: Attachment[] } {
  const rest: Attachment[] = [];
  let text = '';
  let left = args;
  // From the first mark in the line to the last: a pasted text can hold a mark's words itself
  const pastes = attachments.filter(({ kind }) => kind === 'paste');
  while (pastes.length) {
    const [next] = pastes
      .map((paste, index) => ({ paste, index, at: left.indexOf(paste.name) }))
      .filter(({ at }) => at >= 0)
      .sort((a, b) => a.at - b.at || a.index - b.index);
    if (!next) break;
    text += left.slice(0, next.at) + next.paste.content;
    left = left.slice(next.at + next.paste.name.length);
    pastes.splice(next.index, 1);
  }
  for (const item of attachments)
    if (item.kind !== 'paste' || pastes.includes(item)) rest.push(item);
  return { args: text + left, rest };
}
/**
 * What `/goal` or `/loop` takes along of what stands beside the box. A goal has the files for its
 * first turn, as those that its text names; a loop can only name them. Nothing for a command that
 * starts no work: what stands there waits for the next message.
 */
export function commandAttachments(
  name: string,
  typed: string,
  attachments: readonly Attachment[],
):
  | {
      args: string;
      /** The files and the pictures as the runtime takes them. */
      given?: { files: string; attachments: Attachment[] };
      /** Files that this command has no way to take. */
      refused?: string[];
    }
  | undefined {
  if (!attachments.length || !['goal', 'loop'].includes(name)) return undefined;
  const { args, rest } = withPastes(typed, attachments);
  if (!(name === 'goal' ? holdsWords(args) : startsLoop(args)))
    return undefined;
  if (!rest.length) return { args };
  if (name === 'loop') return { args, refused: rest.map((item) => item.name) };
  const { text, attachments: media } = promptAttachments('', rest);
  return {
    args,
    given: {
      files: media.length === rest.length ? '' : text,
      attachments: media,
    },
  };
}
