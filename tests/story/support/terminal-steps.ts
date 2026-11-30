// What a story test about device terminals needs on top of a session: scripted tool calls, a saved profile, and what
// the model and the person each read of a result.
import { join } from 'node:path';
import {
  saveProfiles,
  type TerminalProfile,
} from '../../../src/terminal/profiles.js';
import type { Message } from '../../../src/types.js';
import type { SessionApp } from '../../../src/tui/session_app.js';

/** What the helpers below read of a session: both support/session.ts and support/reopen-session.ts give this. */
type Story = { app: SessionApp; screen?: () => string };

/** A reply of the scripted model that calls one tool. */
export const step = (
  id: string,
  name: string,
  args: Record<string, unknown>,
) => ({
  message: {
    id,
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ id, name, args }],
  },
});

/** A reply of the scripted model that only says something. */
export const answer = (content: string) => ({
  message: { id: `answer-${content}`, role: 'assistant' as const, content },
});

/** A saved SSH profile whose password is the secret of this name. */
export function sshProfile(
  name: string,
  port: number,
  passwordSecret = 'DEVICE_PASS',
): TerminalProfile {
  return {
    name,
    transport: 'ssh',
    host: '127.0.0.1',
    port,
    user: 'operator',
    passwordSecret,
    cols: 80,
    rows: 24,
  };
}

/** The profiles a person saved, as the file in the Circle home keeps them. */
export function saveDeviceProfiles(
  home: string,
  profiles: TerminalProfile[],
): void {
  saveProfiles(join(home, 'terminal-sessions.json'), profiles);
}

/** The tool results of the conversation so far, in order: what the model was told. */
export function toolResults(story: Story): Message[] {
  return story.app.runtime!.harness.messages.filter(
    (message) => message.role === 'tool',
  );
}

/** What the model was told of the tool call that ended last. */
export function lastToolText(story: Story): string {
  const last = toolResults(story).at(-1);
  return typeof last?.content === 'string' ? last.content : '';
}

/** What a person can read of a conversation: every message in it, tool results included, and the notices. */
export function transcript(story: Story): string {
  return [
    ...story.app.state.messages.map((message) =>
      typeof message.content === 'string' ? message.content : '',
    ),
    ...story.app.state.notices,
  ].join('\n');
}
