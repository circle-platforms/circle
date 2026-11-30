import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { terminalText } from '../ink/components/markdown_renderer.js';
import {
  RemoteBotError,
  remoteBotPort,
  remoteBotRequest,
  type BotDiscoverResponse,
  type BotHistoryResponse,
} from '../remote_bot_client.js';
import { tlsAwareFetch } from '../tls_trust.js';
import type { CommandHost } from './slash_handlers.js';

function notice(host: CommandHost, text: string): void {
  host.notice(terminalText(text));
}

// A command that cannot reach the bot has failed, and the person has to read why and what to do: that is a line of the
// conversation (a failure, as the interface's contract has it), not the footer's flash, which goes after a second or two.
function failure(host: CommandHost, text: string): void {
  host.fail(terminalText(text));
}

function formatHistoryLines(
  discover: BotDiscoverResponse,
  history: BotHistoryResponse,
): string[] {
  const lines = [
    `personal hub bot · conversation ${discover.current}`,
    `  bot id: ${discover.id}`,
  ];
  if (history.active) {
    lines.push(
      `  active reply (${history.active.request}): ${history.active.draft || '(working...)'}`,
    );
  }
  if (history.queued.length) {
    lines.push(`  queued: ${history.queued.length}`);
  }
  const recent = history.events.slice(-12);
  if (!recent.length) {
    lines.push(
      '  no messages yet · /bot send <message> · /bot new · /bot stop',
    );
    return lines;
  }
  lines.push('');
  for (const event of recent) {
    const label =
      event.role === 'user'
        ? 'you'
        : event.role === 'assistant'
          ? 'bot'
          : `notice${event.code ? ` (${event.code})` : ''}`;
    lines.push(`  [${label}] ${event.text}`);
  }
  if (history.question) {
    lines.push(
      '',
      'bot is waiting for your reply · send your answer with /bot send <answer>',
    );
  }
  return lines;
}

function describeBotUnavailable(error: unknown): string {
  if (error instanceof RemoteBotError) {
    if (error.status === 401 || error.status === 403)
      return 'hub bot sign-in required or expired · open /mcp to reauthorize';
    if (error.code === 'BOT_DISABLED' || error.status === 503)
      return `personal hub bot is disabled or unavailable (${error.message})`;
    return `hub bot request failed: ${error.message}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('remote bot unavailable'))
    return 'no hub mcp server configured · connect a hub in /mcp first';
  return `hub bot unavailable: ${message}`;
}

export async function botCommand(
  host: CommandHost,
  args: string,
): Promise<void> {
  const trimmed = args.trim();
  const spaceIdx = trimmed.search(/\s/);
  const verb = (
    spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
  ).toLowerCase();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx).trim();

  if (verb === 'help') {
    notice(host, 'usage: /bot [status|history|new|send <message>|stop]');
    return;
  }

  let port;
  try {
    port = remoteBotPort(host.home);
  } catch (error) {
    failure(host, describeBotUnavailable(error));
    return;
  }
  const fetcher = tlsAwareFetch({ home: host.home });

  try {
    if (!verb || verb === 'status' || verb === 'history') {
      const discover = (await remoteBotRequest(
        port,
        { action: 'discover' },
        fetcher,
      )) as BotDiscoverResponse;
      const history = (await remoteBotRequest(
        port,
        {
          action: 'history',
          conversation: discover.current,
          binding: discover.binding,
          after: 0,
        },
        fetcher,
      )) as BotHistoryResponse;
      notice(host, formatHistoryLines(discover, history).join('\n'));
      return;
    }

    if (verb === 'new') {
      const discover = (await remoteBotRequest(
        port,
        { action: 'discover' },
        fetcher,
      )) as BotDiscoverResponse;
      const created = (await remoteBotRequest(
        port,
        {
          action: 'new',
          binding: discover.binding,
          request: randomUUID(),
        },
        fetcher,
      )) as { conversation: string };
      notice(host, `started new bot conversation · ${created.conversation}`);
      return;
    }

    if (verb === 'stop') {
      const discover = (await remoteBotRequest(
        port,
        { action: 'discover' },
        fetcher,
      )) as BotDiscoverResponse;
      const history = (await remoteBotRequest(
        port,
        {
          action: 'history',
          conversation: discover.current,
          binding: discover.binding,
          after: 0,
        },
        fetcher,
      )) as BotHistoryResponse;
      if (!history.active) {
        host.flash('no active bot reply to stop');
        return;
      }
      const res = (await remoteBotRequest(
        port,
        {
          action: 'stop',
          conversation: discover.current,
          binding: discover.binding,
          request: history.active.request,
        },
        fetcher,
      )) as { stopping: boolean };
      notice(
        host,
        res.stopping
          ? `requested stop for ${history.active.request}`
          : 'no active bot reply to stop',
      );
      return;
    }

    if (verb === 'send') {
      if (!rest) {
        host.flash('Usage: /bot send <message>');
        return;
      }
      const discover = (await remoteBotRequest(
        port,
        { action: 'discover' },
        fetcher,
      )) as BotDiscoverResponse;
      const request = randomUUID();
      const sent = (await remoteBotRequest(
        port,
        {
          action: 'send',
          conversation: discover.current,
          binding: discover.binding,
          request,
          text: rest,
        },
        fetcher,
      )) as { request: string; queued?: boolean };
      if (sent.queued) {
        notice(
          host,
          `queued for bot · request ${request} · /bot history to view`,
        );
        return;
      }
      const deadline = Date.now() + 1500;
      let settled: BotHistoryResponse | undefined;
      while (Date.now() < deadline && !host.runtime.isClosing) {
        const hist = (await remoteBotRequest(
          port,
          {
            action: 'history',
            conversation: discover.current,
            binding: discover.binding,
            after: 0,
          },
          fetcher,
        )) as BotHistoryResponse;
        const replyEvent = hist.events.find(
          (e) =>
            e.request.startsWith(request) &&
            (e.role === 'assistant' || e.role === 'notice'),
        );
        if (replyEvent && !hist.active) {
          settled = hist;
          break;
        }
        await delay(40);
      }
      if (settled) {
        notice(host, formatHistoryLines(discover, settled).join('\n'));
      } else {
        notice(
          host,
          `sent to bot · request ${request} · /bot history to read reply`,
        );
      }
      return;
    }

    host.flash('Usage: /bot [status|history|new|send <message>|stop]');
  } catch (error) {
    failure(host, describeBotUnavailable(error));
  }
}
