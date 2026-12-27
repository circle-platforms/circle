import type { Message } from './types';

/** What is known of the turn under way. */
type Turn = { verb?: string; startedAt?: number } | undefined;
/** Whether a row came since the turn began. */
export const cameSince = ({ at }: Pick<Message, 'at'>, turn: Turn): boolean =>
  turn?.startedAt === undefined ||
  at === 'streaming' ||
  !(Date.parse(at) < turn.startedAt);

/**
 * The busy line (a verb and the elapsed time) belongs to the turn under way: what came
 * since it began, and after the latest user message. A turn of a goal, a loop or a notice
 * begins without a message that is shown. It stays while that turn has no answer yet.
 * Answer text, streaming or stored, hides it. A tool still running after that answer
 * brings it back.
 */
export function showTurnClock(
  messages: Pick<Message, 'role' | 'at' | 'text' | 'tool'>[],
  pending: number,
  turn: Turn,
): boolean {
  if (!turn || pending > 0) return false;
  let start = 0;
  for (let index = messages.length - 1; index >= 0; index--)
    if (messages[index]!.role === 'user') {
      start = index + 1;
      break;
    }
  const current = messages
    .slice(start)
    .filter((message) => cameSince(message, turn));
  let answer = -1;
  for (let index = current.length - 1; index >= 0; index--) {
    const message = current[index]!;
    if (message.role !== 'assistant') continue;
    if (!message.text.trim() && message.at !== 'streaming') continue;
    answer = index;
    break;
  }
  if (answer < 0) return true;
  const message = current[answer]!;
  if (message.at === 'streaming') return !message.text.trim();
  return current
    .slice(answer + 1)
    .some(
      (row) =>
        !!row.tool &&
        (row.tool.status === 'running' || row.tool.status === 'waiting'),
    );
}
