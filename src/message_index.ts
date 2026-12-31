import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readSafePackFileSync } from './pack_files.js';

const validEnPrefix = /^(?:ERROR [45]|WARNING 3|NOTICE [12])\d{3}$/;
const validZhPrefix = /^(?:错误 [45]|警告 3|提示 [12])\d{3}$/;
const unsafeSummary =
  /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

export type MessageLookup = ((
  code: unknown,
  scenario?: unknown,
) => string | undefined) & {
  /** Chinese display line (`<levels[level]> <number> <zh>`), when the index supplies one. */
  zh?: (code: unknown, scenario?: unknown) => string | undefined;
};

function validSummary(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed === value && !unsafeSummary.test(value);
}

export function messageIndex(text: string): MessageLookup | undefined {
  const index = JSON.parse(text);
  if (index?.schema !== 'message-index@1' || !Array.isArray(index.messages))
    return;
  const levels =
    index.levels &&
    typeof index.levels === 'object' &&
    !Array.isArray(index.levels)
      ? (index.levels as Record<string, unknown>)
      : undefined;
  const lines = new Map<string, string>();
  const zhLines = new Map<string, string>();
  for (const raw of index.messages) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const { code, scenario, number, level, summary, zh } = entry;
    if (!Number.isInteger(number) || typeof level !== 'string') continue;
    const key = JSON.stringify([code, scenario]);
    const head = `${level} ${number}`;
    if (validSummary(summary) && validEnPrefix.test(head))
      lines.set(key, `${head} ${summary}`);
    const zhLevel =
      levels && Object.hasOwn(levels, level) ? levels[level] : undefined;
    if (typeof zhLevel === 'string' && validSummary(zh)) {
      const zhHead = `${zhLevel} ${number}`;
      if (validZhPrefix.test(zhHead)) zhLines.set(key, `${zhHead} ${zh}`);
    }
  }
  if (!lines.size && !zhLines.size) return;
  const match = (
    map: Map<string, string>,
    code: unknown,
    scenario?: unknown,
  ) =>
    typeof code === 'string' &&
    (scenario == null || typeof scenario === 'string')
      ? map.get(JSON.stringify([code, scenario]))
      : undefined;
  const lookup: MessageLookup = (code, scenario) =>
    match(lines, code, scenario);
  if (zhLines.size) {
    lookup.zh = (code, scenario) => match(zhLines, code, scenario);
  }
  return lookup;
}

/** An error for a person at the command line. The original stays on the error. */
export class IndexedError extends Error {
  constructor(
    readonly event: string,
    detail: string,
  ) {
    super(detail);
  }
}

export function installedMessages(
  root = join(homedir(), '.agents', 'skills'),
): MessageLookup | undefined {
  const tryPath = (relPath: string): MessageLookup | undefined => {
    try {
      const file = readSafePackFileSync(root, relPath, 1024 * 1024);
      return messageIndex(file.toString());
    } catch {
      return undefined;
    }
  };
  const docIndex = tryPath('hub-doc/references/messages/index.json');
  if (docIndex) return docIndex;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const packs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
  for (const pack of packs) {
    if (pack === 'hub-doc') continue;
    const found =
      tryPath(`${pack}/references/messages/index.json`) ??
      tryPath(`${pack}/tables/message-index.json`);
    if (found) return found;
  }
  return undefined;
}

export interface CircleNoticeInput {
  hook?: import('./hooks.js').HookNotice;
  compaction?: { status: string };
  automationNotice?: import('./session_automation_text.js').AutomationNotice;
  planCompleted?: number;
  folderEvent?: string;
  failureCause?: string;
  signInExpired?: boolean;
  completionFailure?: string;
}

function circleNoticeCode(notice: CircleNoticeInput): string | undefined {
  const event = notice.automationNotice;
  if (
    notice.folderEvent === 'workspace_folder_missing' ||
    notice.folderEvent === 'workspace_unavailable'
  )
    return 'circle.' + notice.folderEvent;
  const hook = notice.hook?.kind;
  if (hook === 'blocked' || hook === 'denied')
    return 'circle.hook_blocked_operation';
  if (hook === 'failed' || hook === 'limit') return 'circle.hook_failed';
  if (hook === 'untrusted') return 'circle.hook_skipped';
  if (hook === 'stopped') return 'circle.turn_interrupted';
  const status = notice.compaction?.status;
  if (status === 'succeeded') return 'circle.compaction_completed';
  if (status === 'failed') return 'circle.compaction_failed';
  if (status === 'cancelled' || status === 'interrupted')
    return 'circle.compaction_interrupted';
  if (event?.kind === 'goal') {
    if (event.event === 'cleared' && event.was) return 'circle.goal_cleared';
    if (!event.goal) return;
    if (event.by === 'restart')
      return 'circle.session_resumed_after_interruption';
    if (event.event === 'edited') return 'circle.goal_changed';
    if (event.event === 'paused' || event.event === 'resumed')
      return 'circle.goal_' + event.event;
  } else if (event && ['started', 'stopped', 'finished'].includes(event.kind))
    return 'circle.loop_' + event.kind;
  if (notice.planCompleted !== undefined) return 'circle.plan_completed';
  if (notice.signInExpired) return 'circle.sign_in_expired';
  if (notice.completionFailure) return 'circle.turn_failed';
  const cause = notice.failureCause;
  if (cause === 'quota' || cause === 'spent_limit')
    return 'circle.quota_exhausted';
  if (cause === 'auth' || cause === 'sign_in') return 'circle.sign_in_required';
  if (cause === 'refused') return 'circle.access_denied';
  if (cause && ['network', 'dns', 'proxy', 'timeout', 'tls'].includes(cause))
    return 'circle.model_service_unavailable';
}

/** Circle event identities, shared by the terminal and the desktop host. */
export function circleNotice(
  lookup: MessageLookup | undefined,
  notice: CircleNoticeInput,
): string | undefined {
  if (!lookup) return;
  const code = circleNoticeCode(notice);
  return code ? lookup(code) : undefined;
}

/** Chinese display line for Circle event identities (used by desktop zh-CN UI). */
export function circleNoticeZh(
  lookup: MessageLookup | undefined,
  notice: CircleNoticeInput,
): string | undefined {
  if (!lookup?.zh) return;
  const code = circleNoticeCode(notice);
  return code ? lookup.zh(code) : undefined;
}

export function expiredSignIn(codes: string[]) {
  return codes.some(
    (code) => code === 'token_expired' || code === 'refresh_token_expired',
  );
}
