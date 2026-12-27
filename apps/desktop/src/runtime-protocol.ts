import { validateKnowledgeRequest } from '../../../src/knowledge/desktop-contract';
import type { WorkbenchSnapshot } from '../../workbench/src/model/types';
import type { RuntimeHistory } from './runtime-history-wire';

export type RuntimeCommandName =
  | 'knowledge'
  | 'workspace-service'
  | 'state'
  | 'prompt'
  | 'abort'
  | 'session-automation'
  | 'send-queued'
  | 'clear-queue'
  | 'background'
  | 'new-session'
  | 'begin-session'
  | 'checkouts'
  | 'checkout-branches'
  | 'checkout-move-status'
  | 'create-checkout'
  | 'switch-checkout'
  | 'move-session'
  | 'select-session'
  | 'delete-session'
  | 'rename-session'
  | 'archive-session'
  | 'archive-workspace'
  | 'remove-workspace'
  | 'fork'
  | 'clone'
  | 'select-branch'
  | 'label-branch'
  | 'set-model'
  | 'set-effort'
  | 'set-plan-mode'
  | 'set-auto'
  | 'set-mode'
  | 'configure'
  | 'probe-connection'
  | 'chatgpt-sign-in'
  | 'chatgpt-connect'
  | 'logout'
  | 'trust'
  | 'save-settings'
  | 'reload'
  | 'mcp-reload-server'
  | 'mcp-reauthorize-server'
  | 'answer'
  | 'terminal-tab-run'
  | 'compact'
  | 'export'
  | 'import'
  | 'stop-job'
  | 'revoke-approval'
  | 'open-workspace'
  | 'set-default-workspace'
  | 'set-task-folder'
  | 'load-skill'
  | 'close'
  | 'custom-command'
  | 'init'
  | 'list-external-file-grants'
  | 'revoke-external-file-grant'
  | 'preview-file-undo'
  | 'restore-turn-files'
  | 'write-file'
  | 'share'
  | 'unshare'
  | 'launch-options'
  | 'check-update'
  | 'discover-models'
  | 'plan-usage'
  | 'shell'
  | 'edit-queued'
  | 'remove-queued'
  | 'save-command'
  | 'save-secret'
  | 'remove-secret'
  | 'create-skill'
  | 'dismiss-whats-new'
  | 'confirm-version-upgrade'
  | 'dismiss-version-requirement'
  | 'link-opened'
  | 'remote-bot-native-file'
  | 'remote-bot'
  | 'hub-connect'
  | 'hub-login'
  | 'hub-disconnect'
  | 'trust-certificate'
  | 'resume-paused-turn';

export interface RuntimeCommand {
  id: string;
  name: RuntimeCommandName;
  sessionId?: string;
  payload: Record<string, unknown>;
}
export interface RuntimeReply {
  id: string;
  ok: boolean;
  error?: string;
  errorStatus?: number;
  errorCode?: string;
  errorDetail?: string;
  errorScope?: string;
  errorUploaded?: number;
  errorTotal?: number;
  errorFileName?: string;
  errorReason?: string;
  errorCertificate?: import('../../../src/tls_trust').UntrustedCertificateChallenge;
  data?: unknown;
  /** The exact authoritative full publication made after this command's effect. */
  appliedState?: { epoch: string; seq: number };
}
export interface RuntimeUpdate {
  seq: number;
  connected: boolean;
  snapshot: WorkbenchSnapshot;
  /** Cursor of the separate token channel included in this authoritative snapshot. */
  tokenStream?: { epoch: string; seq: number };
  /** Set when the worker sent this: how to read stored history, left out of `snapshot`. */
  history?: RuntimeHistory;
  event?: {
    kind: string;
    sessionId: string;
    payload: Record<string, unknown>;
    runId?: string;
    eventSeq?: number;
    at?: string;
    parentRunId?: string;
    /** With the end of a turn that was the goal's: the goal goes on, or its own line says why it does not. */
    goalTells?: true;
  };
  error?: string;
}
/** Streaming-only chunks never carry the full conversation history. */
export interface RuntimeTokenDelta {
  epoch: string;
  seq: number;
  baseSeq: number;
  sessionId: string;
  streamId: string;
  parentId: string | null;
  text?: string;
  thinking?: string;
  activity?: string;
  at: string;
  turn?: WorkbenchSnapshot['sessions'][number]['turn'];
  /** Progress-only update: no assistant message or conversation history. */
  compaction?: import('../../../src/compaction').CompactionSnapshot;
}
export const runtimeCommands = new Set<RuntimeCommandName>([
  'knowledge',
  'workspace-service',
  'state',
  'prompt',
  'abort',
  'session-automation',
  'send-queued',
  'clear-queue',
  'background',
  'new-session',
  'begin-session',
  'checkouts',
  'checkout-branches',
  'checkout-move-status',
  'create-checkout',
  'switch-checkout',
  'move-session',
  'select-session',
  'delete-session',
  'rename-session',
  'archive-session',
  'archive-workspace',
  'remove-workspace',
  'fork',
  'clone',
  'select-branch',
  'label-branch',
  'set-model',
  'set-effort',
  'set-plan-mode',
  'set-auto',
  'set-mode',
  'configure',
  'probe-connection',
  'chatgpt-sign-in',
  'chatgpt-connect',
  'logout',
  'trust',
  'save-settings',
  'reload',
  'mcp-reload-server',
  'mcp-reauthorize-server',
  'answer',
  'terminal-tab-run',
  'compact',
  'export',
  'import',
  'stop-job',
  'revoke-approval',
  'open-workspace',
  'set-default-workspace',
  'set-task-folder',
  'load-skill',
  'close',
  'custom-command',
  'init',
  'list-external-file-grants',
  'revoke-external-file-grant',
  'preview-file-undo',
  'restore-turn-files',
  'write-file',
  'share',
  'unshare',
  'launch-options',
  'check-update',
  'discover-models',
  'plan-usage',
  'shell',
  'edit-queued',
  'remove-queued',
  'save-command',
  'save-secret',
  'remove-secret',
  'create-skill',
  'dismiss-whats-new',
  'confirm-version-upgrade',
  'dismiss-version-requirement',
  'link-opened',
  'remote-bot-native-file',
  'remote-bot',
  'hub-connect',
  'hub-login',
  'hub-disconnect',
  'trust-certificate',
  'resume-paused-turn',
]);

// A message carries its pictures and PDFs as base64, up to 20 MiB each in the core: room for
// a few full-size ones together. Every other command is small.
export const MAX_PROMPT_PAYLOAD = 64_000_000;
export const MAX_COMMAND_PAYLOAD = 5_000_000;
export function validateRuntimeCommand(
  value: unknown,
  nativeSelection = false,
): RuntimeCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('invalid runtime command');
  const command = value as RuntimeCommand;
  if (
    typeof command.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(command.id) ||
    !runtimeCommands.has(command.name)
  )
    throw Error('invalid runtime command');
  if (
    command.sessionId !== undefined &&
    (typeof command.sessionId !== 'string' || command.sessionId.length > 200)
  )
    throw Error('invalid session identity');
  if (
    !command.payload ||
    typeof command.payload !== 'object' ||
    Array.isArray(command.payload) ||
    JSON.stringify(command.payload).length >
      (command.name === 'prompt' ? MAX_PROMPT_PAYLOAD : MAX_COMMAND_PAYLOAD)
  )
    throw Error(
      command.name === 'prompt'
        ? 'the message and its files are over 64 MB; remove some pictures or PDFs'
        : 'invalid runtime payload',
    );
  if (command.name === 'knowledge')
    validateKnowledgeRequest(command.payload, nativeSelection);
  return command;
}
