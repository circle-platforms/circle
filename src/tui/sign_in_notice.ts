import { terminalText } from '../ink/components/markdown_renderer.js';
import type { McpStatus } from '../mcp_loader.js';

/** What the conversation says of a sign-in that ended: a line, and whether it is a failure (a red `✖` line). */
export interface SignInNotice {
  text: string;
  failed: boolean;
}

/**
 * What the conversation says when a sign-in that waited for the person is over. A server shows `authorize` (a page to
 * sign in on, or a code to type there) while it waits; the first status after which it does not any more is the end of
 * that sign-in, and the notice says how it ended: the server connected, with its tools, or what its row says is wrong
 * with it and how to try again. `waiting` is the servers that waited at the status before; the `waiting` of the result
 * is the servers that wait now. A server that was taken out, turned off, or waits for approval ended nothing the person
 * has to be told.
 */
export function signInEnded(
  waiting: ReadonlySet<string>,
  rows: readonly McpStatus[],
): { waiting: Set<string>; notices: SignInNotice[] } {
  const now = new Set<string>();
  const notices: SignInNotice[] = [];
  for (const row of rows) {
    if (row.authorize) {
      now.add(row.name);
      continue;
    }
    if (!waiting.has(row.name) || row.approval || row.error === 'disabled')
      continue;
    const tools = row.tools.length;
    notices.push(
      row.error
        ? {
            text: terminalText(
              `MCP ${row.name} · ${row.error} · /mcp reconnect ${row.name} tries again`,
            ),
            failed: true,
          }
        : {
            text: terminalText(
              `MCP ${row.name} signed in · ${tools} ${tools === 1 ? 'tool' : 'tools'}`,
            ),
            failed: false,
          },
    );
  }
  return { waiting: now, notices };
}
