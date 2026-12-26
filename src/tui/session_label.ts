// A shared title gets the start of the first reply, or the short id when that
// reply is shared too. The recent list and /resume use the same line, including
// a row that search left on its own.

export function shortSessionId(id: string): string {
  return id.startsWith('circle-') ? id.slice('circle-'.length) : id.slice(-8);
}

/** A reply preview with markdown marks removed, so `**title**` is not the hint. */
export function plainPreview(text: string, limit = 18): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)]\([^)]*\)/g, '$1')
    .replace(/[`*_~>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return '';
  return plain.length <= limit ? plain : `${plain.slice(0, limit).trimEnd()}…`;
}

interface Titled {
  id: string;
  title: string;
}
interface Replies {
  messages(id: string): {
    role: string;
    content?: string;
    display?: string;
    internal?: string;
  }[];
}
const titleOf = (session: Titled): string => session.title || '(untitled)';

function replySnippet(store: Replies, id: string): string {
  try {
    const reply = store
      .messages(id)
      .find(
        (message) =>
          message.role === 'assistant' &&
          !message.internal &&
          (message.display || message.content),
      );
    return plainPreview(reply?.display || reply?.content || '');
  } catch {
    return '';
  }
}

/** The line of each session in `rows` by its id, told apart from all of `sessions`. */
export function sessionRowLabels(
  sessions: Titled[],
  store: Replies,
  rows: Titled[] = sessions,
): Map<string, string> {
  const hints = new Map<string, string>();
  const hint = (item: Titled): string => {
    let line = hints.get(item.id);
    if (line === undefined) {
      line = `${titleOf(item)} · ${replySnippet(store, item.id) || shortSessionId(item.id)}`;
      hints.set(item.id, line);
    }
    return line;
  };
  const groups = new Map(rows.map((row) => [titleOf(row), [] as Titled[]]));
  for (const item of sessions) groups.get(titleOf(item))?.push(item);
  // For a title that several sessions have, how many of them have each hint
  const shared = new Map<string, Map<string, number>>();
  for (const [title, group] of groups) {
    if (group.length < 2) continue;
    const times = new Map<string, number>();
    for (const item of group)
      times.set(hint(item), (times.get(hint(item)) ?? 0) + 1);
    shared.set(title, times);
  }
  return new Map(
    rows.map((row) => {
      const title = titleOf(row);
      const times = shared.get(title);
      if (!times) return [row.id, title];
      const mine = hint(row);
      return [
        row.id,
        (times.get(mine) ?? 0) < 2
          ? mine
          : `${title} · ${shortSessionId(row.id)}`,
      ];
    }),
  );
}

export function sessionRowLabel(
  session: Titled,
  sessions: Titled[],
  store: Replies,
): string {
  return sessionRowLabels(sessions, store, [session]).get(session.id)!;
}
