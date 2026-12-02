import { terminalText } from '../ink/components/markdown_renderer.js';
import { needsSignInOf } from '../mcp_config.js';
import type { McpStatus } from '../mcp_loader.js';

/** What the conversation says of one server's sign-in. */
export interface SignInLine {
  name: string;
  /** The server whose sign-in this one takes: its line goes under that server's. */
  under?: string;
  /** Nothing where the wait ended with nothing the person has to be told. */
  text?: string;
  /** A failure, drawn as a red `✖` line. */
  failed?: boolean;
}

function label(row: McpStatus): string {
  const shown = row.title ?? row.name;
  return `MCP ${row.signInOf ? `${row.signInOf} · ${shown}` : shown}`;
}

/**
 * What the conversation says as the sign-ins of the servers come and go. A server shows `authorize` (a page to sign in
 * on, or a code to type there) while it waits for the person: `started` is its row for as long as it does, and `ended`
 * is what takes that row's place at the first status after which it waits no more, the server connected, with its tools,
 * or what its row says is wrong with it and how to try again. A server that takes the sign-in of another waits with that
 * one without a row of its own, and is said to have connected, or not, under it. `waiting` is the servers that waited
 * at the status before; the `waiting` of the result is the servers that wait now. A server that was taken out, turned
 * off, or waits for approval ended with nothing to say: its row is taken away.
 */
export function signInChanges(
  waiting: ReadonlySet<string>,
  rows: readonly McpStatus[],
): { waiting: Set<string>; started: SignInLine[]; ended: SignInLine[] } {
  const now = new Set<string>();
  const started: SignInLine[] = [];
  const ended: SignInLine[] = [];
  for (const row of rows) {
    if (row.authorize) {
      now.add(row.name);
      if (!waiting.has(row.name))
        started.push({
          name: row.name,
          text: terminalText(
            `${label(row)} · ${row.error}\n/mcp shows the page's address if no browser opened`,
          ),
        });
      continue;
    }
    if (row.signInOf && row.error === needsSignInOf(row.signInOf)) {
      now.add(row.name);
      continue;
    }
    if (!waiting.has(row.name)) continue;
    const line: SignInLine = {
      name: row.name,
      ...(row.signInOf ? { under: row.signInOf } : {}),
    };
    if (row.approval || row.error === 'disabled') ended.push(line);
    else if (row.error)
      ended.push({
        ...line,
        text: terminalText(
          `${label(row)} · ${row.error} · /mcp reconnect ${row.name} tries again`,
        ),
        failed: true,
      });
    else {
      const tools = row.tools.length;
      ended.push({
        ...line,
        text: terminalText(
          `${label(row)} ${row.signInOf ? 'connected' : 'signed in'} · ${tools} ${tools === 1 ? 'tool' : 'tools'}`,
        ),
      });
    }
  }
  const listed = new Set(rows.map((row) => row.name));
  for (const name of waiting) if (!listed.has(name)) ended.push({ name });
  return { waiting: now, started, ended };
}
