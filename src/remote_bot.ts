import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeAttachment, mediaType } from './media.js';
import { GatewayModel } from './model.js';
import { providerErrorRecords } from './model_completion.js';
import { isQuotaFailureText } from './model_error.js';
import { httpStatus } from './model_guard.js';
import { isNetworkFailure } from './net.js';
import { panelQuestion, QUESTION_SCHEMA } from './questions.js';
import type {
  BotApprovalDecision,
  BotApprovalMode,
  BotCallContext,
  BotConversationSummary,
  BotDeliverable,
  BotHubAccess,
  BotMemberMcpServer,
  ChatFile,
  PendingBotApproval,
} from './remote_bot_protocol.js';
import type { ConfinementStatus } from './confinement.js';
import { MemberSecrets } from './remote_bot_member_secrets.js';
import {
  checkHub,
  HOST_STEPS,
  materializeMemberUploads,
  runBotWorkspaceTurn,
  type BotStepControl,
} from './remote_bot_runtime.js';
import { defaultSettings, isRecord } from './settings.js';
import type { ChatModel, Message, Tool, ToolCall } from './types.js';
import { buildVersion } from './build_info.js';

export interface RemoteModel {
  name: string;
  protocol: string;
  endpoint: string;
  model: string;
  key: string;
}

export class BotError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly noticeCode?: string,
  ) {
    super(message);
  }
}

interface PromptQuestion {
  call: ToolCall;
  text: string;
}

/** A request that is queued or running: whose it is, and what tells when it was accepted. */
interface LiveRequest {
  owner: string;
  conversation: string;
  /** Not named for a request a restart cut off that waits for a place: it is the latest one of its conversation. */
  request?: string;
  /** When it joined the queue, for a request that waited there; otherwise its message tells. */
  acceptedAt?: string;
}

export type BotCompleteFn = (
  home: string,
  config: RemoteModel,
  messages: Message[],
  signal: AbortSignal,
  token: (text: string) => void,
  test?: boolean,
  stepControl?: BotStepControl,
  cacheKey?: string,
) => Promise<string | { text: string; call: ToolCall }>;

export interface RemoteBotOptions {
  maxConcurrentRuns?: number;
  workspaceRuntime?: boolean;
  runtimeModel?: ChatModel;
  /** Whether this machine confines what a bot starts, as confinementStatus finds out; a test gives its own answer. */
  confinementStatus?: () => ConfinementStatus;
  resolveMemberMcp?: (
    owner: string,
  ) => Record<string, BotMemberMcpServer> | undefined;
  /**
   * How long a request that comes through a messaging app runs, with nothing told to its member, before the host tells
   * him how far it is. A few seconds by default, so that a quick request sends none.
   */
  progressFirstMs?: number;
  /** How long after a notice of how far it is the next may follow while the request runs. About a minute by default. */
  progressEveryMs?: number;
  /** How long reading the Hub's list of its components may take before a turn goes on without them, in milliseconds; ten seconds by default. */
  hubReadMs?: number;
}

export type ChatOperation =
  | { action: 'discover' }
  | { action: 'list' }
  | {
      action: 'list_conversations';
      query?: string;
      file?: string;
      cursor?: string;
      limit?: number;
    }
  | {
      action: 'search';
      query?: string;
      after?: string;
      before?: string;
      file?: string;
    }
  | { action: 'switch'; conversation: string }
  | { action: 'history'; conversation: string; after: number }
  | {
      action: 'send';
      conversation: string;
      request: string;
      text: string;
      files?: ChatFile[];
      replyTo?: string;
      mode?: BotApprovalMode;
    }
  | { action: 'new'; request: string }
  | { action: 'stop'; conversation: string; request: string }
  | {
      action: 'approve';
      conversation: string;
      approval_id: string;
      decision: BotApprovalDecision;
    }
  | {
      action: 'decide';
      conversation: string;
      interactionId: string;
      decision: BotDecision;
      answers?: Record<string, string | string[]>;
    }
  | { action: 'set_mode'; conversation: string; mode: BotApprovalMode }
  | { action: 'queue_status'; conversation?: string }
  | { action: 'deliverables'; conversation?: string }
  | { action: 'read_deliverable'; sha256: string };

/** What the Hub's contract calls a decision of the member: on an approval, or the answer to a question. */
export type BotDecision = 'allow_once' | 'allow_session' | 'deny' | 'answer';

export interface ChatRoute {
  source: 'client' | 'channel';
  issuer: string;
  subject: string | null;
}

function ownerHash(owner: string): string {
  return createHash('sha256').update(owner).digest('hex');
}

export function maskKey(text: string, key: string): string {
  return key ? text.replaceAll(key, '[redacted]') : text;
}

function describeQuestion(call: ToolCall): PromptQuestion {
  const questions = call.args.questions;
  if (
    !Array.isArray(questions) ||
    questions.length < 1 ||
    !questions.every(
      (v) =>
        isRecord(v) &&
        v.secret !== true &&
        typeof v.question === 'string' &&
        v.question.trim(),
    )
  )
    throw new BotError(
      502,
      'model_output_blocked',
      'model did not provide a valid question',
      'model_invalid_question',
    );
  const text = questions
    .map((q) => {
      const panel = panelQuestion(q);
      return [
        panel.question,
        ...panel.options.map(
          (option, i) => String(i + 1) + '. ' + option.label,
        ),
      ].join('\n');
    })
    .join('\n\n');
  return { call, text };
}

const questionTool: Tool = {
  name: 'question',
  description:
    'Ask the current member for a missing input. The member can answer with text or a file.',
  parameters: QUESTION_SCHEMA,
  effect: 'read',
  run: async () => {
    throw Error('question requires a member answer');
  },
};

export async function remoteCompletion(
  home: string,
  config: RemoteModel,
  messages: Message[],
  signal: AbortSignal,
  token: (text: string) => void,
  test = false,
  _stepControl?: BotStepControl,
  cacheKey?: string,
) {
  if (!config.key)
    throw new BotError(
      503,
      'bot_not_enabled',
      'bot model is not enabled',
      'bot_not_enabled',
    );
  const settings = defaultSettings();
  settings.auth = {
    protocol: config.protocol,
    base_url: config.endpoint,
    model: config.model,
    api_key_ref: '',
  };
  const model = new GatewayModel(
    settings,
    home,
    undefined,
    {},
    undefined,
    config.key,
  );
  try {
    const response = await model.complete({
      system: '',
      messages,
      tools: test ? [] : [questionTool],
      signal,
      ...(cacheKey ? { cacheKey } : {}),
      token: (text, thinking) => {
        if (!thinking) token(text);
      },
      ...(test ? { maxTokens: 16 } : {}),
    });
    if (
      !test &&
      response.message.tool_calls?.length === 1 &&
      response.message.tool_calls[0]!.name === 'question'
    ) {
      const call = response.message.tool_calls[0]!;
      if (config.key && JSON.stringify(call).includes(config.key))
        throw new BotError(
          502,
          'model_output_blocked',
          'model reply contained credentials',
          'model_credentials_blocked',
        );
      return describeQuestion(call);
    }
    if (!response.message.content.trim())
      throw new BotError(
        502,
        'model_empty_reply',
        'model returned an empty reply',
        'model_empty_reply',
      );
    return response.message.content;
  } catch (error) {
    if (error instanceof BotError) throw error;
    const status = httpStatus(error);
    const records = providerErrorRecords(error);
    const errMessage =
      error instanceof Error ? error.message : String(error ?? '');
    const extraCodes = records.flatMap((row) =>
      [row.code, row.type].filter((v): v is string => typeof v === 'string'),
    );
    const extraMessages = records.flatMap((row) =>
      [row.message].filter((v): v is string => typeof v === 'string'),
    );
    if (
      status === 402 ||
      isQuotaFailureText(errMessage, status, extraCodes, extraMessages)
    )
      throw new BotError(
        422,
        'model_quota_exceeded',
        'model quota or balance exhausted',
        'model_quota_exceeded',
      );
    if (status === 401 || status === 403)
      throw new BotError(
        422,
        'model_auth_failed',
        'model endpoint rejected credentials',
        'model_auth_failed',
      );
    if (
      records.some(
        (row) => row.code === 'model_not_found' || row.code === 'invalid_model',
      )
    )
      throw new BotError(
        422,
        'model_not_found',
        'model id is unavailable',
        'model_id_unavailable',
      );
    if (status === 404)
      throw new BotError(
        422,
        'model_not_found',
        'endpoint or model not found',
        'model_not_found',
      );
    if (signal.aborted || isNetworkFailure(error))
      throw new BotError(
        503,
        'model_unreachable',
        'model endpoint unreachable or timed out',
        'model_unreachable',
      );
    throw new BotError(
      502,
      'model_unreachable',
      'model did not return a valid reply',
      'model_invalid_reply',
    );
  }
}

export const MAX_HISTORY_TEXT_BYTES = 256 * 1024;
export const MAX_REPLY_DELIVERY_CHARS = 64_000;
const REPLY_CHUNK_CHARS = 60_000;
const NOTICE_CODE_PATTERN = /^[a-z0-9_]{1,64}$/;
const REQUEST_OR_RETRY_SQL =
  "(request=? OR (substr(request,1,length(?))=? AND substr(request,length(?)+1)<>'' AND substr(request,length(?)+1) NOT GLOB '*[^0-9]*'))";
const ADMIN_RECOVERABLE_NOTICES = new Set([
  'host_restarted_interrupted',
  'host_restarted_queued',
  'model_quota_exceeded',
  'model_auth_failed',
  'model_id_unavailable',
  'model_not_found',
  'model_unreachable',
]);

export function splitReplyText(text: string): string[] {
  if (text.length <= MAX_REPLY_DELIVERY_CHARS) return [text];
  const rawChunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + REPLY_CHUNK_CHARS, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (
        last >= 0xd800 &&
        last <= 0xdbff &&
        next >= 0xdc00 &&
        next <= 0xdfff
      ) {
        end -= 1;
      }
    }
    rawChunks.push(text.slice(start, end));
    start = end;
  }
  const total = rawChunks.length;
  return rawChunks.map(
    (chunk, index) => `${chunk}\n\n(part ${index + 1}/${total})`,
  );
}

/** What the host waits, with nothing told to a member, before it tells him how far his request is, and between two such notices. */
export const PROGRESS_FIRST_MS = 5_000;
export const PROGRESS_EVERY_MS = 60_000;

/** A span of time an option names: a positive number of milliseconds, or the default. */
function spanOf(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

/** What the host knows when it asks whether to tell a member how far his request is. */
export interface ProgressState {
  /** The time now, and the time the request began, in milliseconds. */
  now: number;
  startedAt: number;
  /** When something was last told to him in this conversation, a message or a notice. */
  toldAt?: number;
  /** How many notices of how far it is this request has sent. */
  sent: number;
  firstMs: number;
  everyMs: number;
  /** An approval waits for him to decide: that is what he reads now. */
  waitingForHim: boolean;
  /** The last such notice has not been taken to his account yet: another would only pile up behind it. */
  untaken: boolean;
  /**
   * There is a step of the request's own to name: a tool under way or done. Without one the first notice waits the whole
   * interval, so that an answer that only takes the model a while is not announced after a few seconds. Taken as true
   * when it is not given.
   */
  named?: boolean;
}

/**
 * Whether to tell a member how far his request is, or when to look again. The first notice is due when the request has
 * run `firstMs` with nothing told to him and is at a step of its own, so that a quick request sends none and an answer
 * that only takes the model a while is not announced; with no step of its own to name, the first is due after the whole
 * `everyMs`, and the host looks again every `firstMs` meanwhile. Each next one is due `everyMs` after the last thing
 * told to him, so that there is at most one in that time. It is then due even when the step has not changed: a step that
 * runs for an hour and says nothing looks like a hang. None while an approval of his waits, and none while the last one
 * is still on its way.
 */
export function progressStep(
  state: ProgressState,
): { tell: true } | { tell: false; again: number } {
  const look = state.sent === 0 ? state.firstMs : state.everyMs;
  if (state.waitingForHim) return { tell: false, again: look };
  const wait =
    state.sent === 0 && state.named !== false ? state.firstMs : state.everyMs;
  const since = state.now - Math.max(state.startedAt, state.toldAt ?? 0);
  if (since < wait) return { tell: false, again: Math.min(look, wait - since) };
  if (state.untaken) return { tell: false, again: state.everyMs };
  return { tell: true };
}

/**
 * What the notices of a request say of where it is, after their first words: the step it is at, the steps whose call
 * ended well, and then the steps whose call did not (an error, a refusal), each part there only when it has something to
 * say. The messaging adapter and the window read it with one pattern.
 */
function whereText(
  activeStep: string | null,
  completedSteps: readonly string[],
  failedSteps: readonly string[],
): string {
  return `${activeStep ? ` at step "${activeStep}"` : ''}${completedSteps.length ? `; completed: ${completedSteps.join(', ')}` : ''}${failedSteps.length ? `; failed: ${failedSteps.join(', ')}` : ''}`;
}

/** How far a request is, in the form of the stop notice: the step it is at, the steps that are done and those that failed. */
export function progressText(
  activeStep: string | null,
  completedSteps: readonly string[],
  failedSteps: readonly string[] = [],
): string {
  return `reply in progress${whereText(activeStep, completedSteps, failedSteps)}`;
}

/** What the stop notice says: where the request was when the member said stop, in the form of progressText. */
export function stoppedText(
  activeStep: string | null,
  completedSteps: readonly string[],
  failedSteps: readonly string[] = [],
): string {
  return `reply stopped${whereText(activeStep, completedSteps, failedSteps)}`;
}

export async function attachFiles(
  home: string,
  owner: string,
  files: ChatFile[],
  message: Message,
  budget: { media: number; text?: number } = { media: Infinity },
  allowMissing = false,
  /** A file's text as the model may read it. */
  shown: (body: string) => string = (body) => body,
): Promise<void> {
  for (const file of files) {
    if (!/^[a-f0-9]{64}$/.test(file.sha256)) {
      if (allowMissing) {
        message.content +=
          '\n' +
          JSON.stringify({
            name: file.name,
            size: file.size,
            sha256: file.sha256,
          }) +
          ' (file unavailable)';
        continue;
      }
      throw new BotError(
        400,
        'invalid_request',
        'invalid attachment digest',
        'invalid_attachment_digest',
      );
    }
    message.content +=
      '\n' +
      JSON.stringify({ name: file.name, size: file.size, sha256: file.sha256 });
    const mime = mediaType(file.name);
    const text = /\.(txt|md|json|csv|tsv|xml|km)$/i.test(file.name);
    const available = mime ? budget.media : (budget.text ?? budget.media);
    if ((!mime && !text) || file.size > available) {
      message.content += ' (file reference only)';
      continue;
    }
    try {
      const bytes = await readFile(
        join(home, 'files', ownerHash(owner), file.sha256),
      );
      if (
        bytes.length !== file.size ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      ) {
        throw new BotError(
          422,
          'attachment_integrity_failed',
          'attachment integrity check failed',
          'attachment_integrity_failed',
        );
      }
      if (mime) {
        const attachment = makeAttachment(bytes, mime, file.name);
        (message.attachments ??= []).push(attachment);
        budget.media -= bytes.length;
      } else {
        message.content += '\n' + shown(bytes.toString('utf8'));
        if (budget.text !== undefined) budget.text -= bytes.length;
        else budget.media -= bytes.length;
      }
    } catch (error) {
      if (allowMissing) {
        message.content += ' (file unavailable)';
        continue;
      }
      if (error instanceof BotError) throw error;
      throw new BotError(
        422,
        'attachment_unavailable',
        'attachment could not be read',
        'attachment_unavailable',
      );
    }
  }
}

/** The Hub's own limits on what a member keeps in his file area: how many files, how many bytes, and how long. */
const FILE_AREA_FILES = 256;
const FILE_AREA_BYTES = 512 * 1024 * 1024;
const FILE_AREA_FILE_BYTES = 100 * 1024 * 1024;
const FILE_AREA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The conversations a page of a list holds unless the caller asks for fewer. */
const LIST_PAGE = 100;

export class RemoteBot {
  readonly db: DatabaseSync;
  #activeConfig: RemoteModel | null = null;
  #configVersion = 0;
  private maxConcurrentRuns: number;
  private readonly options: RemoteBotOptions;
  private readonly progressFirstMs: number;
  private readonly progressEveryMs: number;
  private stopping = false;
  /** What the latest frame of each member said, as long as this process runs: his workspace, his credential. */
  private contexts = new Map<string, BotCallContext>();
  /**
   * The passwords each member saved in his own Circle, in memory only: the Hub's sealed copies and the key his Circle sends with
   * his calls, held while a request of his is queued or running and forgotten after.
   */
  private memberSecrets = new MemberSecrets();
  /**
   * The latest credential of each member for each address it came with, in memory only: a call of his brings one, and the
   * Hub's renewal gives a new one for the address of his last call. A request that runs reaches the Hub's tools with the one
   * for the address it started at.
   */
  private hubTokens = new Map<string, string>();
  /** Members who have unfinished requests that wait for a frame of theirs. */
  private waitingForMember = new Set<string>();
  /** Unfinished requests that wait for a place in the limit, oldest first. */
  private resumeWaiting: {
    conversation: string;
    owner: string;
    request?: string;
  }[] = [];
  /** Requests explicitly approved after restart that should resume once blocking approvals clear. */
  private approvedToResume = new Map<
    string,
    { conversation: string; owner: string; request: string }
  >();
  private modeWatchers = new Map<
    string,
    Set<(mode: BotApprovalMode) => void>
  >();
  private admissions = new Map<string, () => void>();
  private pendingApprovals = new Map<
    string,
    {
      conversation: string;
      resolve: (decision: BotApprovalDecision) => void;
    }
  >();
  private restoredApprovals = new Map<
    string,
    {
      conversation: string;
      request: string;
      toolName: string;
      summary: string;
      payload: string;
      blocking: number;
      createdAt: string;
    }
  >();
  /** The questions still open that a request may ask again (BotApprovalOptions.key), by conversation and key: the answer to one is the answer to each. */
  private openQuestions = new Map<string, Promise<BotApprovalDecision>>();
  private active = new Map<
    string,
    {
      owner: string;
      request: string;
      /** When the request was accepted, if it waited in the queue: its message is written only when it starts, which is later. */
      acceptedAt?: string;
      abort: AbortController;
      draft: string;
      activeStep: string | null;
      /** The steps whose call ended well, and the ones whose call failed or was refused: the second list is kept in memory only. */
      completedSteps: string[];
      failedSteps: string[];
      done: Promise<void>;
      disabled?: boolean;
      /** Where the request was when the member said stop: the notice tells that, not where it ended up while it wound down. */
      stopped?: {
        activeStep: string | null;
        completedSteps: string[];
        failedSteps: string[];
      };
    }
  >();

  constructor(
    private home: string,
    private complete: BotCompleteFn = remoteCompletion,
    options: RemoteBotOptions = {},
  ) {
    this.options = options;
    this.progressFirstMs = spanOf(options.progressFirstMs, PROGRESS_FIRST_MS);
    this.progressEveryMs = spanOf(options.progressEveryMs, PROGRESS_EVERY_MS);
    this.maxConcurrentRuns = RemoteBot.limitOf(options.maxConcurrentRuns);
    this.db = new DatabaseSync(join(home, 'chat.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS bot(owner TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, current TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES bot(owner), request TEXT NOT NULL, UNIQUE(owner, request));
      CREATE TABLE IF NOT EXISTS event(cursor INTEGER PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversation(id), id TEXT NOT NULL UNIQUE,
        request TEXT NOT NULL, role TEXT NOT NULL, code TEXT, text TEXT NOT NULL, at TEXT NOT NULL, UNIQUE(conversation,request,role));
      CREATE TABLE IF NOT EXISTS queued(seq INTEGER PRIMARY KEY,conversation TEXT NOT NULL REFERENCES conversation(id),request TEXT NOT NULL,body TEXT NOT NULL,at TEXT NOT NULL,UNIQUE(conversation,request));
      CREATE TABLE IF NOT EXISTS question(id TEXT PRIMARY KEY,conversation TEXT NOT NULL REFERENCES conversation(id),request TEXT NOT NULL,call TEXT NOT NULL,answered TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS open_question ON question(conversation) WHERE answered IS NULL;
      CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY REFERENCES event(id),files TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS file_delivery(
        event_id TEXT NOT NULL REFERENCES event(id), slot INTEGER NOT NULL, issuer TEXT NOT NULL, subject TEXT,
        file TEXT NOT NULL, state TEXT NOT NULL,receipt TEXT UNIQUE,PRIMARY KEY(event_id,slot)
      );
      CREATE TABLE IF NOT EXISTS delivery (
        id TEXT PRIMARY KEY REFERENCES event(id), issuer TEXT NOT NULL, subject TEXT, source TEXT NOT NULL,
        state TEXT NOT NULL, receipt TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS conversation_settings(
        conversation TEXT PRIMARY KEY REFERENCES conversation(id),
        mode TEXT NOT NULL DEFAULT 'auto'
      );
      CREATE TABLE IF NOT EXISTS approval(
        id TEXT PRIMARY KEY,
        conversation TEXT NOT NULL REFERENCES conversation(id),
        request TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision TEXT,
        decided_at TEXT,
        created_at TEXT NOT NULL,
        blocking INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS deliverable(
        owner TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        name TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        conversation TEXT,
        created_at TEXT NOT NULL,
        published INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(owner, sha256, rel_path)
      );
      CREATE TABLE IF NOT EXISTS conversation_meta(
        conversation TEXT PRIMARY KEY REFERENCES conversation(id),
        title TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        files TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS host_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS request_progress(
        conversation TEXT NOT NULL REFERENCES conversation(id),
        request TEXT NOT NULL,
        active_step TEXT,
        completed TEXT NOT NULL DEFAULT '[]',
        route TEXT,
        PRIMARY KEY(conversation, request)
      );
    `);
    // How many requests may run at once is what the Hub last said, kept over a restart: until a frame says it again
    // the host does not run more than it did
    const kept = this.db
      .prepare("SELECT value FROM host_state WHERE key='concurrency_limit'")
      .get() as { value?: string } | undefined;
    if (kept?.value !== undefined && options.maxConcurrentRuns === undefined)
      this.maxConcurrentRuns = RemoteBot.limitOf(Number(kept.value));
    const conversationMetaColumns = new Set(
      (
        this.db.prepare('PRAGMA table_info(conversation_meta)').all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (
      conversationMetaColumns.has('mindmaps') &&
      !conversationMetaColumns.has('files')
    ) {
      this.db.exec(
        'ALTER TABLE conversation_meta RENAME COLUMN mindmaps TO files',
      );
    } else if (!conversationMetaColumns.has('files')) {
      this.db.exec(
        "ALTER TABLE conversation_meta ADD COLUMN files TEXT NOT NULL DEFAULT '[]'",
      );
    }
    this.db
      .exec(`INSERT OR IGNORE INTO conversation_meta(conversation,title,created_at,updated_at,files)
      SELECT c.id,
        COALESCE((SELECT substr(trim(e.text),1,120) FROM event e WHERE e.conversation=c.id AND e.role='user' ORDER BY e.cursor LIMIT 1), ''),
        COALESCE((SELECT min(e.at) FROM event e WHERE e.conversation=c.id), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        COALESCE((SELECT max(e.at) FROM event e WHERE e.conversation=c.id), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        '[]'
      FROM conversation c`);
    const eventColumns = new Set(
      (
        this.db.prepare('PRAGMA table_info(event)').all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!eventColumns.has('code')) {
      this.db.exec('ALTER TABLE event ADD COLUMN code TEXT');
    }
    const approvalColumns = new Set(
      (
        this.db.prepare('PRAGMA table_info(approval)').all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!approvalColumns.has('blocking')) {
      this.db.exec(
        'ALTER TABLE approval ADD COLUMN blocking INTEGER NOT NULL DEFAULT 1',
      );
    }
    const deliverableColumns = new Set(
      (
        this.db.prepare('PRAGMA table_info(deliverable)').all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!deliverableColumns.has('published')) {
      this.db.exec(
        'ALTER TABLE deliverable ADD COLUMN published INTEGER NOT NULL DEFAULT 1',
      );
    }
    // Restore pending approvals from SQLite so they survive a host restart.
    for (const row of this.db
      .prepare(
        "SELECT id,conversation,request,tool_name,summary,payload,blocking,created_at FROM approval WHERE status='pending' ORDER BY created_at",
      )
      .all() as Array<{
      id: string;
      conversation: string;
      request: string;
      tool_name: string;
      summary: string;
      payload: string;
      blocking: number;
      created_at: string;
    }>) {
      this.restoredApprovals.set(row.id, {
        conversation: row.conversation,
        request: row.request,
        toolName: row.tool_name,
        summary: row.summary,
        payload: row.payload,
        blocking: row.blocking,
        createdAt: row.created_at,
      });
    }
    // A claimed message may already have left the host.
    this.db.exec("UPDATE delivery SET state='unknown' WHERE state='sending'");
    this.db.exec(`BEGIN IMMEDIATE;
      INSERT INTO event(conversation,id,request,role,code,text,at) SELECT conversation,lower(hex(randomblob(16))),request,'user',NULL,json_extract(body,'$.text'),at FROM queued ORDER BY seq;
      INSERT INTO attachments SELECT e.id,json_extract(q.body,'$.files') FROM queued q JOIN event e ON e.conversation=q.conversation AND e.request=q.request AND e.role='user' WHERE json_array_length(json_extract(q.body,'$.files'))>0;
      INSERT INTO event(conversation,id,request,role,code,text,at) SELECT conversation,lower(hex(randomblob(16))),request,'notice','host_restarted_queued','host restarted while queued; message runs again',strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM queued ORDER BY seq;
      DELETE FROM queued; COMMIT;`);
    // An interrupted call may have reached the endpoint: the notice marks where it was cut, and what it did before is
    // unknown. The request is not lost: it is continued once the model connection and the member's next call are back.
    this.db.exec(`INSERT INTO event(conversation,id,request,role,code,text,at)
      SELECT e.conversation, lower(hex(randomblob(16))), e.request,'notice','host_restarted_interrupted','host restarted; previous request outcome unknown',strftime('%Y-%m-%dT%H:%M:%fZ','now')
      FROM event e WHERE e.role='user' AND NOT EXISTS (SELECT 1 FROM event f WHERE f.conversation=e.conversation AND f.request=e.request AND f.role<>'user')
      AND NOT EXISTS (SELECT 1 FROM approval a WHERE a.conversation=e.conversation AND a.request=e.request AND a.status='pending')`);
    for (const row of this.unfinished()) this.waitingForMember.add(row.owner);
  }

  /** How many requests may run at once for what a frame or an option says: no limit unless it is a whole number from one. */
  private static limitOf(value: unknown): number {
    return typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 1
      ? value
      : Number.POSITIVE_INFINITY;
  }

  #applyConfig(
    config: RemoteModel | null,
    configVersion?: number,
    authoritative = false,
  ): void {
    if (configVersion !== undefined) {
      if (
        typeof configVersion !== 'number' ||
        !Number.isSafeInteger(configVersion) ||
        configVersion < 0
      ) {
        throw new BotError(400, 'invalid_request', 'invalid config version');
      }
      if (!authoritative && configVersion < this.#configVersion) return;
      this.#configVersion = configVersion;
    } else if (authoritative) {
      this.#configVersion = 0;
    } else if (this.#configVersion !== 0) {
      return;
    }
    if (config === null) {
      this.#activeConfig = null;
      for (const running of this.active.values()) {
        running.disabled = true;
        running.abort.abort();
      }
      return;
    }
    this.#activeConfig = config.key ? { ...config } : null;
  }

  configure(
    config: RemoteModel | null,
    configVersion?: number,
    authoritative = false,
  ): void {
    const prevVersion = this.#configVersion;
    this.#applyConfig(config, configVersion, authoritative);
    if (
      config !== null &&
      this.#activeConfig?.key &&
      !this.stopping &&
      (authoritative ||
        configVersion === undefined ||
        configVersion >= prevVersion)
    ) {
      this.resumeRecoverableRequests();
    }
  }

  disable(configVersion?: number, authoritative = false): void {
    this.#applyConfig(null, configVersion, authoritative);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private ensureBot(owner: string) {
    const existing = this.db
      .prepare('SELECT id,current FROM bot WHERE owner=?')
      .get(owner);
    if (existing)
      return { id: String(existing.id), current: String(existing.current) };
    const id = randomUUID(),
      current = randomUUID(),
      now = new Date().toISOString();
    this.tx(() => {
      this.db.prepare('INSERT INTO bot VALUES(?,?,?)').run(owner, id, current);
      this.db
        .prepare('INSERT INTO conversation VALUES(?,?,?)')
        .run(current, owner, 'default');
      this.db
        .prepare(
          "INSERT OR IGNORE INTO conversation_meta(conversation,title,created_at,updated_at,files) VALUES(?,'',?,?,'[]')",
        )
        .run(current, now, now);
    });
    return { id, current };
  }

  private appendInTx(
    conversation: string,
    request: string,
    role: string,
    text: string,
    route?: ChatRoute,
    files: ChatFile[] = [],
    question?: PromptQuestion,
    answer?: string,
    code?: string,
  ) {
    if (code !== undefined && !NOTICE_CODE_PATTERN.test(code)) {
      throw new Error(`invalid notice code: ${code}`);
    }
    const id = randomUUID();
    const at = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO event(conversation,id,request,role,code,text,at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(conversation, id, request, role, code ?? null, text, at);
    if (role === 'user' || role === 'assistant') {
      const existingMeta = this.db
        .prepare(
          'SELECT title,files FROM conversation_meta WHERE conversation=?',
        )
        .get(conversation) as { title?: string; files?: string } | undefined;
      let nextTitle = existingMeta?.title ?? '';
      if (!nextTitle && role === 'user' && text.trim()) {
        nextTitle = text.trim().replace(/\s+/g, ' ');
      }
      const existingFiles = existingMeta?.files
        ? (JSON.parse(existingMeta.files) as string[])
        : [];
      const newFiles = files.map((f) => f.name);
      const mergedFiles = [...new Set([...existingFiles, ...newFiles])];
      this.db
        .prepare(
          'INSERT INTO conversation_meta(conversation,title,created_at,updated_at,files) VALUES(?,?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET title=excluded.title,updated_at=excluded.updated_at,files=excluded.files',
        )
        .run(conversation, nextTitle, at, at, JSON.stringify(mergedFiles));
    }
    if (role === 'user')
      this.db
        .prepare('DELETE FROM queued WHERE conversation=? AND request=?')
        .run(conversation, request);
    if (question)
      this.db
        .prepare(
          'INSERT INTO question(id,conversation,request,call) VALUES(?,?,?,?)',
        )
        .run(id, conversation, request, JSON.stringify(question.call));
    if (answer)
      this.db
        .prepare(
          'UPDATE question SET answered=? WHERE conversation=? AND id=? AND answered IS NULL',
        )
        .run(id, conversation, answer);
    if (files.length)
      this.db
        .prepare('INSERT INTO attachments VALUES(?,?)')
        .run(id, JSON.stringify(files));
    if (route && (role !== 'user' || route.source === 'client')) {
      this.db
        .prepare(
          'INSERT INTO delivery(id,issuer,subject,source,state) VALUES(?,?,?,?,?)',
        )
        .run(
          id,
          route.issuer,
          route.subject,
          route.source,
          route.subject ? 'queued' : 'unbound',
        );
    }
    if (route && role === 'user' && route.source === 'client') {
      for (const [slot, file] of files.entries())
        this.db
          .prepare(
            'INSERT INTO file_delivery(event_id,slot,issuer,subject,file,state) VALUES(?,?,?,?,?,?)',
          )
          .run(
            id,
            slot,
            route.issuer,
            route.subject,
            JSON.stringify(file),
            route.subject ? 'queued' : 'unbound',
          );
    }
  }

  private append(
    conversation: string,
    request: string,
    role: string,
    text: string,
    route?: ChatRoute,
    files: ChatFile[] = [],
    question?: PromptQuestion,
    answer?: string,
    code?: string,
  ) {
    this.tx(() =>
      this.appendInTx(
        conversation,
        request,
        role,
        text,
        route,
        files,
        question,
        answer,
        code,
      ),
    );
  }

  // Reserve before any external write. A lost acknowledgment cannot recreate permission to send.
  claim(issuer: string) {
    const row = this.db
      .prepare(
        `SELECT q.id,q.slot,q.subject,c.owner,e.role,e.code,e.text,q.file FROM (
      SELECT id,-1 AS slot,subject,NULL AS file FROM delivery WHERE state='queued' AND issuer=?
      UNION ALL SELECT event_id,slot,subject,file FROM file_delivery WHERE state='queued' AND issuer=?
      ) q JOIN event e ON e.id=q.id JOIN conversation c ON c.id=e.conversation ORDER BY e.cursor,q.slot LIMIT 1`,
      )
      .get(issuer, issuer);
    if (!row) return null;
    const receipt = randomUUID();
    if (row.slot === -1)
      this.db
        .prepare(
          "UPDATE delivery SET state='unknown',receipt=? WHERE id=? AND state='queued'",
        )
        .run(receipt, String(row.id));
    else
      this.db
        .prepare(
          "UPDATE file_delivery SET state='unknown',receipt=? WHERE event_id=? AND slot=? AND state='queued'",
        )
        .run(receipt, String(row.id), Number(row.slot));
    const file = row.file
      ? (JSON.parse(String(row.file)) as ChatFile)
      : undefined;
    return {
      id: String(row.id),
      owner: String(row.owner),
      subject: String(row.subject),
      receipt,
      role: String(row.role),
      ...(row.code ? { code: String(row.code) } : {}),
      text: String(row.text),
      ...(file ? { file } : {}),
    };
  }

  delivered(
    receipt: string,
    state:
      | 'sent'
      | 'unknown'
      | 'refused'
      | 'issued'
      | 'target_rejected'
      | 'not_dispatched',
  ) {
    const stored =
      state === 'issued'
        ? 'sent'
        : state === 'target_rejected' || state === 'not_dispatched'
          ? 'refused'
          : state;
    this.db
      .prepare(
        "UPDATE delivery SET state=? WHERE receipt=? AND state='unknown'",
      )
      .run(stored, receipt);
    this.db
      .prepare(
        "UPDATE file_delivery SET state=? WHERE receipt=? AND state='unknown'",
      )
      .run(stored, receipt);
  }

  /**
   * A message that came through the chat platform. It names no conversation and goes in the member's current one. The
   * approval mode is his setting and the Hub keeps it: `kept` is the mode the Hub tells with the message, as a send from his
   * Circle carries one, for the conversation the Hub names, or, when it names none, for the one this message goes in.
   */
  inbound(
    owner: string,
    request: string,
    text: string,
    config: RemoteModel,
    route: ChatRoute,
    files: ChatFile[] = [],
    configVersion?: number,
    context?: BotCallContext,
    kept?: { mode: BotApprovalMode; conversation?: string },
  ) {
    try {
      return this.takeInbound(
        owner,
        request,
        text,
        config,
        route,
        files,
        configVersion,
        context,
        kept,
      );
    } finally {
      this.settleSecrets(owner);
    }
  }

  private takeInbound(
    owner: string,
    request: string,
    text: string,
    config: RemoteModel,
    route: ChatRoute,
    files: ChatFile[],
    configVersion: number | undefined,
    context: BotCallContext | undefined,
    kept: { mode: BotApprovalMode; conversation?: string } | undefined,
  ) {
    this.#applyConfig(config, configVersion);
    if (context) this.noteContext(owner, context);
    if (!this.#activeConfig?.key)
      throw new BotError(
        503,
        'bot_not_enabled',
        'bot model is not enabled',
        'bot_not_enabled',
      );
    const old = this.db
      .prepare(
        "SELECT e.conversation FROM (SELECT conversation,request FROM event WHERE role='user' UNION ALL SELECT conversation,request FROM queued) e JOIN conversation c ON c.id=e.conversation WHERE c.owner=? AND e.request=?",
      )
      .get(owner, request);
    const bot = this.ensureBot(owner);
    const current = old ? String(old.conversation) : bot.current;
    // The mode the Hub keeps is set where the Hub says it is kept, whichever conversation the message goes in; a
    // conversation that is not his is left alone, and nothing is put on another one instead
    if (kept) {
      const target = kept.conversation ?? current;
      if (
        this.db
          .prepare('SELECT 1 FROM conversation WHERE owner=? AND id=?')
          .get(owner, target)
      )
        this.setConversationMode(target, kept.mode);
    }
    const existing = this.db
      .prepare(
        "SELECT 1 FROM conversation c JOIN event e ON c.id=e.conversation WHERE c.owner=? AND e.request=? AND e.role='notice'",
      )
      .get(owner, request);
    if (existing) return { request };
    if (!files.length) {
      if (['帮助', 'help'].includes(text)) {
        this.append(
          current,
          request,
          'notice',
          'send text or files to chat with your personal bot. send /new for a new conversation, or /stop to cancel the active reply.',
          route,
          [],
          undefined,
          undefined,
          'help',
        );
        return { request };
      }
      if (['新对话', '新会话', '重置', '/new', '/reset'].includes(text)) {
        const next = this.newConversation(owner, request);
        this.append(
          String(next.conversation),
          request,
          'notice',
          'started a new conversation',
          route,
          [],
          undefined,
          undefined,
          'conversation_started',
        );
        return { request };
      }
      if (
        ['停止', '终止', '强制终止', '/stop', '/kill', '/abort'].includes(text)
      ) {
        const job = this.active.get(current);
        job?.abort.abort();
        this.append(
          current,
          request,
          'notice',
          job ? 'requested stop for active reply' : 'no active reply to stop',
          route,
          [],
          undefined,
          undefined,
          job ? 'stop_requested' : 'stop_idle',
        );
        return { request };
      }
    }
    return this.run(
      owner,
      { action: 'send', request, text, files, conversation: current },
      config,
      route,
      false,
      configVersion,
    );
  }

  private newConversation(owner: string, request: string) {
    const previous = this.db
      .prepare('SELECT id FROM conversation WHERE owner=? AND request=?')
      .get(owner, request);
    if (previous) return { conversation: String(previous.id) };
    const id = randomUUID();
    const now = new Date().toISOString();
    this.tx(() => {
      this.db
        .prepare('INSERT INTO conversation VALUES(?,?,?)')
        .run(id, owner, request);
      this.db
        .prepare(
          "INSERT OR IGNORE INTO conversation_meta(conversation,title,created_at,updated_at,files) VALUES(?,'',?,?,'[]')",
        )
        .run(id, now, now);
      this.db.prepare('UPDATE bot SET current=? WHERE owner=?').run(id, owner);
    });
    return { conversation: id };
  }

  private listConversations(owner: string): BotConversationSummary[] {
    const rows = this.db
      .prepare(
        `SELECT c.id,
          COALESCE(m.title, '') AS title,
          COALESCE(m.created_at, '') AS created_at,
          COALESCE(m.updated_at, '') AS updated_at,
          COALESCE(m.files, '[]') AS files,
          (SELECT count(*) FROM event e WHERE e.conversation=c.id) AS msg_count,
          (SELECT e.text FROM event e WHERE e.conversation=c.id AND e.role IN ('user','assistant') ORDER BY e.cursor DESC LIMIT 1) AS last_text
        FROM conversation c
        LEFT JOIN conversation_meta m ON m.conversation=c.id
        WHERE c.owner=?
        ORDER BY updated_at DESC, c.rowid DESC`,
      )
      .all(owner) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const id = String(row.id);
      const fileNames = JSON.parse(String(row.files || '[]')) as string[];
      const lastText =
        typeof row.last_text === 'string' ? row.last_text : undefined;
      return {
        id,
        title: String(row.title || '') || lastText || id.slice(0, 8),
        createdAt: String(row.created_at || ''),
        updatedAt: String(row.updated_at || ''),
        messageCount: Number(row.msg_count ?? 0),
        active: this.active.has(id),
        ...(lastText !== undefined ? { lastText } : {}),
        ...(fileNames.length ? { fileNames } : {}),
      };
    });
  }

  private searchConversations(
    owner: string,
    op: Extract<ChatOperation, { action: 'search' }>,
  ): BotConversationSummary[] {
    const all = this.listConversations(owner);
    const q = op.query?.trim().toLowerCase() ?? '';
    const fileQuery = op.file?.trim().toLowerCase() ?? '';
    const afterMs = op.after ? Date.parse(op.after) : Number.NaN;
    const beforeMs = op.before ? Date.parse(op.before) : Number.NaN;
    return all.filter((item) => {
      const ts = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN;
      if (Number.isFinite(afterMs) && (!Number.isFinite(ts) || ts < afterMs)) {
        return false;
      }
      if (
        Number.isFinite(beforeMs) &&
        (!Number.isFinite(ts) || ts > beforeMs)
      ) {
        return false;
      }
      if (fileQuery) {
        const recorded = (item.fileNames ?? []).map((m) => m.toLowerCase());
        const fileRows = this.db
          .prepare(
            'SELECT a.files FROM attachments a JOIN event e ON e.id=a.id WHERE e.conversation=?',
          )
          .all(item.id) as Array<{ files: string }>;
        const attachedNames = fileRows.flatMap((r) =>
          (JSON.parse(r.files) as ChatFile[]).map((f) => f.name.toLowerCase()),
        );
        if (
          !recorded.some((m) => m.includes(fileQuery)) &&
          !attachedNames.some((n) => n.includes(fileQuery)) &&
          !item.title.toLowerCase().includes(fileQuery)
        ) {
          return false;
        }
      }
      if (q) {
        const hay = [item.title, item.lastText ?? '', ...(item.fileNames ?? [])]
          .join('\n')
          .toLowerCase();
        if (hay.includes(q)) return true;
        const matchedEvent = this.db
          .prepare(
            'SELECT 1 FROM event WHERE conversation=? AND instr(lower(text), ?) > 0 LIMIT 1',
          )
          .get(item.id, q);
        if (!matchedEvent) return false;
      }
      return true;
    });
  }

  private switchConversation(owner: string, conversation: string) {
    if (
      !this.db
        .prepare('SELECT 1 FROM conversation WHERE owner=? AND id=?')
        .get(owner, conversation)
    ) {
      throw new BotError(
        404,
        'conversation_not_found',
        'conversation not found',
      );
    }
    this.db
      .prepare('UPDATE bot SET current=? WHERE owner=?')
      .run(conversation, owner);
    return { current: conversation };
  }

  private conversationMode(conversation: string): BotApprovalMode {
    const row = this.db
      .prepare('SELECT mode FROM conversation_settings WHERE conversation=?')
      .get(conversation) as { mode?: string } | undefined;
    return row?.mode === 'manual' ? 'manual' : 'auto';
  }

  private setConversationMode(
    conversation: string,
    mode: BotApprovalMode,
  ): BotApprovalMode {
    if (mode !== 'auto' && mode !== 'manual') {
      throw new BotError(400, 'invalid_request', 'invalid approval mode');
    }
    this.db
      .prepare(
        'INSERT INTO conversation_settings(conversation,mode) VALUES(?,?) ON CONFLICT(conversation) DO UPDATE SET mode=excluded.mode',
      )
      .run(conversation, mode);
    // A turn that is running goes on under the setting the member has now
    for (const listener of this.modeWatchers.get(conversation) ?? [])
      listener(mode);
    return mode;
  }

  private listApprovals(conversation: string): PendingBotApproval[] {
    return (
      this.db
        .prepare(
          'SELECT id,conversation,request,tool_name,summary,payload,status,decision,decided_at,created_at FROM approval WHERE conversation=? ORDER BY created_at',
        )
        .all(conversation) as Array<Record<string, unknown>>
    ).map((row) => ({
      id: String(row.id),
      conversation: String(row.conversation),
      request: String(row.request),
      toolName: String(row.tool_name),
      summary: String(row.summary),
      argsPreview: String(row.payload),
      status: String(row.status) as PendingBotApproval['status'],
      ...(row.decision
        ? { decision: String(row.decision) as BotApprovalDecision }
        : {}),
      ...(row.decided_at ? { decidedAt: String(row.decided_at) } : {}),
      createdAt: String(row.created_at),
    }));
  }

  private recordDeliverablesInDb(
    owner: string,
    conversation: string,
    items: readonly BotDeliverable[],
    /** The ones the member can download: they are in his file area. A file recorded without it is not listed. */
    published: ReadonlySet<BotDeliverable> = new Set(items),
  ): void {
    const stmt = this.db.prepare(
      'INSERT INTO deliverable(owner,sha256,name,rel_path,size,conversation,created_at,published) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner,sha256,rel_path) DO UPDATE SET size=excluded.size,conversation=excluded.conversation,published=excluded.published',
    );
    this.tx(() => {
      for (const item of items) {
        stmt.run(
          owner,
          item.sha256,
          item.name,
          item.path,
          item.size,
          conversation,
          item.createdAt,
          published.has(item) ? 1 : 0,
        );
      }
    });
  }

  private listDeliverables(
    owner: string,
    conversation?: string,
  ): BotDeliverable[] {
    const sql = conversation
      ? 'SELECT sha256,name,rel_path,size,conversation,created_at FROM deliverable WHERE owner=? AND conversation=? AND published=1 ORDER BY created_at DESC'
      : 'SELECT sha256,name,rel_path,size,conversation,created_at FROM deliverable WHERE owner=? AND published=1 ORDER BY created_at DESC';
    const rows = (
      conversation
        ? this.db.prepare(sql).all(owner, conversation)
        : this.db.prepare(sql).all(owner)
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      sha256: String(row.sha256),
      name: String(row.name),
      path: String(row.rel_path),
      size: Number(row.size),
      ...(row.conversation ? { conversation: String(row.conversation) } : {}),
      createdAt: String(row.created_at),
    }));
  }

  /** How many requests may run at once, as the Hub says: the ones that come after wait, each told its place. */
  setConcurrencyLimit(limit: number): void {
    const next = RemoteBot.limitOf(limit);
    if (next === this.maxConcurrentRuns) return;
    this.maxConcurrentRuns = next;
    this.db
      .prepare(
        "INSERT INTO host_state(key,value) VALUES('concurrency_limit',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(String(next));
    this.drainQueue();
  }

  /**
   * What a frame of the Hub says of this member now: his own workspace, the limit on runs at once, and the credential that
   * stands for him on the Hub. It is what his next turns work with, and what a request that waited for him goes on with.
   */
  noteContext(owner: string, context: BotCallContext): void {
    // The passwords he saved are not kept with the rest of what a frame says: they are held for as long as a request of his is
    const { memberSecrets, memberSecretKey, ...rest } = context;
    this.checkWorkspace(owner, rest.workspace);
    if (memberSecrets !== undefined || memberSecretKey !== undefined)
      this.memberSecrets.note(owner, {
        ...(memberSecrets !== undefined ? { copies: memberSecrets } : {}),
        ...(memberSecretKey !== undefined ? { key: memberSecretKey } : {}),
      });
    if (Object.keys(rest).length) this.contexts.set(owner, rest);
    if (rest.hub)
      this.hubTokens.set(RemoteBot.hubKey(owner, rest.hub), rest.hub.token);
    if (rest.concurrencyLimit !== undefined)
      this.setConcurrencyLimit(rest.concurrencyLimit);
    if (this.waitingForMember.has(owner)) this.resumeRecoverableRequests(owner);
  }

  /** Whether a request of his is queued, running or waiting for a place: what his key and his copies are held for. */
  private hasLiveRequest(owner: string): boolean {
    for (const job of this.active.values())
      if (job.owner === owner) return true;
    if (this.resumeWaiting.some((item) => item.owner === owner)) return true;
    for (const item of this.approvedToResume.values())
      if (item.owner === owner) return true;
    return (
      this.db
        .prepare(
          'SELECT 1 FROM queued q JOIN conversation c ON c.id=q.conversation WHERE c.owner=? LIMIT 1',
        )
        .get(owner) !== undefined
    );
  }

  /** What his call brought is held only while a request of his is live: when none is, it is forgotten at once. */
  private settleSecrets(owner: string): void {
    this.memberSecrets.settle(owner, this.hasLiveRequest(owner));
  }

  /**
   * The requests queued or running now. A request a restart cut off, which waits for a call of the member, is none of them:
   * it has no credential yet, and his next call brings one.
   */
  private liveRequests(): LiveRequest[] {
    const found: LiveRequest[] = [];
    for (const [conversation, job] of this.active)
      found.push({
        owner: job.owner,
        conversation,
        request: job.request,
        acceptedAt: job.acceptedAt,
      });
    for (const item of this.resumeWaiting)
      found.push({ owner: item.owner, conversation: item.conversation });
    const waiting = this.db
      .prepare(
        'SELECT c.owner AS owner, q.conversation AS conversation, q.request AS request, q.at AS at FROM queued q JOIN conversation c ON c.id=q.conversation',
      )
      .all() as Array<{
      owner: string;
      conversation: string;
      request: string;
      at: string;
    }>;
    for (const row of waiting)
      found.push({
        owner: row.owner,
        conversation: row.conversation,
        request: row.request,
        acceptedAt: row.at,
      });
    return found;
  }

  /**
   * The members who have a request queued or running now: the Hub asks for them to renew the credential of each while his
   * request lasts.
   */
  working(): string[] {
    return [...new Set(this.liveRequests().map((live) => live.owner))].sort();
  }

  /**
   * Since when each member that `working()` names has had a request queued or running, for the Hub to say so: the UTC
   * instant, ending in Z, at which the earliest of them was accepted. A request is accepted when the host takes its message
   * up, or when it joins the queue if it has to wait for a place: its message is written later, when it starts. A member
   * with no such request is absent, and so is one whose requests carry no time that can be read. How long a request waited
   * in the queue is kept in memory only: one that waited and runs on through a restart of the host is dated by its message
   * from then on, which is when it started.
   */
  workingSince(): Record<string, string> {
    const earliest = new Map<string, number>();
    for (const live of this.liveRequests()) {
      const accepted =
        live.acceptedAt ?? this.messageTime(live.conversation, live.request);
      const ms = accepted === undefined ? Number.NaN : Date.parse(accepted);
      const kept = earliest.get(live.owner);
      if (!Number.isNaN(ms) && (kept === undefined || ms < kept))
        earliest.set(live.owner, ms);
    }
    return Object.fromEntries(
      [...earliest.keys()]
        .sort()
        .map((owner) => [owner, new Date(earliest.get(owner)!).toISOString()]),
    );
  }

  /** The time the message of a request was written, which is when the host took it up; of the latest one of the conversation when none is named. */
  private messageTime(
    conversation: string,
    request?: string,
  ): string | undefined {
    const row = (
      request === undefined
        ? this.db
            .prepare(
              "SELECT at FROM event WHERE conversation=? AND role='user' ORDER BY cursor DESC LIMIT 1",
            )
            .get(conversation)
        : this.db
            .prepare(
              "SELECT at FROM event WHERE conversation=? AND request=? AND role='user'",
            )
            .get(conversation, request)
    ) as { at: string } | undefined;
    return row?.at;
  }

  /**
   * A credential the Hub renewed for this member with no call of his: it takes the place of the one he brought last, for
   * the address that came with that one, for his requests that run and for those that start later. A renewal brings no
   * address, so what it can be used at is only what his last call established. Nothing is taken, and false answers it, when
   * none of his requests is queued or running (his chain ends with them), when no address is kept for him or the one kept is
   * not one a credential may go to.
   */
  renew(owner: string, token: string): boolean {
    if (this.stopping || !this.working().includes(owner)) return false;
    const kept = this.contexts.get(owner);
    if (!kept?.hub || checkHub(kept.hub).why !== undefined) return false;
    this.contexts.set(owner, { ...kept, hub: { ...kept.hub, token } });
    this.hubTokens.set(RemoteBot.hubKey(owner, kept.hub), token);
    return true;
  }

  private static hubKey(owner: string, hub: BotHubAccess): string {
    return JSON.stringify([
      owner,
      hub.url ?? null,
      hub.certificateSha256 ?? null,
    ]);
  }

  /**
   * The credential a request of this member that runs reaches the Hub's tools with now: the latest one for the address it
   * started at. A call or a renewal for another address leaves it with what it has: a credential goes only where it came with.
   */
  private hubTokenFor(owner: string, started: BotHubAccess): string {
    return (
      this.hubTokens.get(RemoteBot.hubKey(owner, started)) ?? started.token
    );
  }

  /** The workspace the Hub names is this member's own on this host, or the frame is refused: no bot works in another's. */
  private checkWorkspace(owner: string, named: string | undefined): void {
    if (named === undefined) return;
    const own = this.workspaceOf(owner);
    let same = false;
    try {
      same = realpathSync(named) === realpathSync(own);
    } catch {
      same = resolve(named) === resolve(own);
    }
    if (!same)
      throw new BotError(
        503,
        'workspace_mismatch',
        "the workspace the Hub named is not this member's own workspace on this host",
      );
  }

  private listConversationPage(
    owner: string,
    current: string,
    op: Extract<ChatOperation, { action: 'list_conversations' }>,
  ) {
    const items = this.searchConversations(owner, {
      action: 'search',
      ...(op.query ? { query: op.query } : {}),
      ...(op.file ? { file: op.file } : {}),
    }).sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id),
    );
    let start = 0;
    if (op.cursor !== undefined) {
      let after: [string, string];
      try {
        const parsed = JSON.parse(
          Buffer.from(op.cursor, 'base64url').toString('utf8'),
        ) as unknown;
        if (
          !Array.isArray(parsed) ||
          typeof parsed[0] !== 'string' ||
          typeof parsed[1] !== 'string'
        )
          throw new Error('not a cursor');
        after = [parsed[0], parsed[1]];
      } catch {
        throw new BotError(400, 'invalid_request', 'invalid list cursor');
      }
      // The page after the last one the caller saw, whatever has changed since
      const next = items.findIndex(
        (item) =>
          item.updatedAt < after[0] ||
          (item.updatedAt === after[0] && item.id < after[1]),
      );
      start = next < 0 ? items.length : next;
    }
    const size = Math.min(op.limit ?? LIST_PAGE, LIST_PAGE);
    const page = items.slice(start, start + size);
    const last = page.at(-1);
    return {
      current,
      conversations: page,
      ...(start + size < items.length && last
        ? {
            nextCursor: Buffer.from(
              JSON.stringify([last.updatedAt, last.id]),
            ).toString('base64url'),
          }
        : {}),
    };
  }

  /** The place of this conversation's oldest waiting message among all that wait, or null when none waits. */
  private queuePositionOf(conversation: string): number | null {
    const first = this.db
      .prepare(
        'SELECT seq FROM queued WHERE conversation=? ORDER BY seq LIMIT 1',
      )
      .get(conversation) as { seq: number } | undefined;
    if (!first) return null;
    return (
      this.db
        .prepare('SELECT count(*) AS n FROM queued WHERE seq<=?')
        .get(first.seq) as { n: number }
    ).n;
  }

  /** What waits for the member in this conversation: an approval first, then a question, or nothing. */
  private pendingInteraction(conversation: string): {
    id: string;
    kind: 'approval' | 'question';
    tool?: string;
    summary?: string;
  } | null {
    const approval = this.db
      .prepare(
        "SELECT id,tool_name,summary FROM approval WHERE conversation=? AND status='pending' ORDER BY created_at LIMIT 1",
      )
      .get(conversation) as
      { id: string; tool_name: string; summary: string } | undefined;
    if (approval)
      return {
        id: approval.id,
        kind: 'approval',
        tool: approval.tool_name,
        summary: approval.summary,
      };
    const question = this.db
      .prepare(
        'SELECT id FROM question WHERE conversation=? AND answered IS NULL',
      )
      .get(conversation) as { id: string } | undefined;
    return question ? { id: question.id, kind: 'question' } : null;
  }

  /** Where a conversation stands, in the words of the Hub's contract. */
  private conversationStatus(
    conversation: string,
  ): 'idle' | 'queued' | 'running' | 'awaiting_decision' | 'interrupted' {
    if (this.pendingInteraction(conversation)) return 'awaiting_decision';
    if (this.active.has(conversation)) return 'running';
    if (
      this.queuePositionOf(conversation) !== null ||
      this.resumeWaiting.some((item) => item.conversation === conversation)
    )
      return 'queued';
    const pendingApprovalResume = this.approvedToResume.get(conversation);
    return this.unfinishedRequest(conversation) ||
      (pendingApprovalResume &&
        this.isRequestOpenForApprovalResume(
          conversation,
          pendingApprovalResume.request,
        ))
      ? 'interrupted'
      : 'idle';
  }

  private queueStatus(owner: string, conversation?: string) {
    const limit =
      this.maxConcurrentRuns < Number.POSITIVE_INFINITY
        ? { concurrency_limit: this.maxConcurrentRuns }
        : {};
    if (conversation !== undefined) {
      if (
        !this.db
          .prepare('SELECT 1 FROM conversation WHERE owner=? AND id=?')
          .get(owner, conversation)
      )
        throw new BotError(
          404,
          'conversation_not_found',
          'conversation not found',
        );
      return {
        conversation,
        status: this.conversationStatus(conversation),
        queue_position: this.queuePositionOf(conversation),
        ...limit,
      };
    }
    // Only his own: what the others run or wait for is not his to know, beyond the place his own messages have
    const running = [...this.active.values()].filter(
      (job) => job.owner === owner,
    ).length;
    const waiting = (
      this.db
        .prepare(
          'SELECT count(*) AS n FROM queued q JOIN conversation c ON c.id=q.conversation WHERE c.owner=?',
        )
        .get(owner) as { n: number }
    ).n;
    return { conversation: null, running, waiting, ...limit };
  }

  /** The member's decision on what his bot asked: an approval, or the answer to a question. */
  private decide(
    owner: string,
    conversation: string,
    op: Extract<ChatOperation, { action: 'decide' }>,
    route?: ChatRoute,
  ) {
    if (op.decision === 'answer')
      return this.answerQuestion(owner, conversation, op, route);
    const decision: BotApprovalDecision =
      op.decision === 'allow_once'
        ? 'approve'
        : op.decision === 'allow_session'
          ? 'always'
          : 'reject';
    return {
      conversation,
      interactionId: op.interactionId,
      ...this.approvePending(
        owner,
        conversation,
        op.interactionId,
        decision,
        route,
        true,
      ),
    };
  }

  private answerQuestion(
    owner: string,
    conversation: string,
    op: Extract<ChatOperation, { action: 'decide' }>,
    route?: ChatRoute,
  ) {
    const entries = Object.entries(op.answers ?? {});
    const word = (value: string | string[]) =>
      Array.isArray(value) ? value.join(', ') : value;
    const text =
      entries.length === 1
        ? word(entries[0]![1])
        : entries.map(([name, value]) => `${name}: ${word(value)}`).join('\n');
    if (!text.trim())
      throw new BotError(400, 'invalid_request', 'an answer is needed');
    // The same answer to the same question is the same message: sent twice, it is one
    const hash = createHash('sha256')
      .update(JSON.stringify(['answer', conversation, op.interactionId]))
      .digest();
    hash[6] = (hash[6]! & 15) | 0x80;
    hash[8] = (hash[8]! & 63) | 0x80;
    const hex = hash.subarray(0, 16).toString('hex');
    const request = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join('-');
    const question = this.db
      .prepare(
        'SELECT id,request,call FROM question WHERE conversation=? AND answered IS NULL',
      )
      .get(conversation) as
      { id: unknown; request: unknown; call: unknown } | undefined;
    const sent = this.db
      .prepare(
        "SELECT 1 FROM event WHERE conversation=? AND request=? AND role='user'",
      )
      .get(conversation, request);
    if (!sent && String(question?.id) !== op.interactionId)
      throw new BotError(404, 'approval_not_found', 'question not found');
    return {
      conversation,
      interactionId: op.interactionId,
      ...this.sendMessage(
        owner,
        {
          action: 'send',
          conversation,
          request,
          text,
          replyTo: op.interactionId,
        },
        question,
        route,
      ),
    };
  }

  /**
   * Hands the files a turn made over to the member. Each is recorded, and put in his own file area, which is where the
   * Hub serves a file from to whoever signs in as him: so he can download it from any computer, and no other member can.
   * A file the Hub's limits do not let him keep there is not listed, and the conversation says so once.
   */
  private deliver(
    owner: string,
    conversation: string,
    request: string,
    route: ChatRoute | undefined,
    items: readonly BotDeliverable[],
  ): void {
    const deliverablesDir = join(this.workspaceOf(owner), 'deliverables');
    const area = join(this.home, 'files', ownerHash(owner));
    mkdirSync(area, { recursive: true, mode: 0o700 });
    const use = this.fileAreaUse(area);
    const known = this.db.prepare(
      'SELECT published FROM deliverable WHERE owner=? AND sha256=? AND rel_path=?',
    );
    const published = new Set<BotDeliverable>();
    const refused: { item: BotDeliverable; code: string; text: string }[] = [];
    for (const item of items) {
      const before = known.get(owner, item.sha256, item.path) as
        { published: number } | undefined;
      const refusal = this.putInFileArea(area, use, deliverablesDir, item);
      if (!refusal) published.add(item);
      else if (before === undefined)
        refused.push({ item, code: refusal.code, text: refusal.text });
    }
    this.recordDeliverablesInDb(owner, conversation, items, published);
    for (const { item, code, text } of refused)
      this.append(
        conversation,
        this.nextNoticeRequestKey(
          conversation,
          `${request}:deliverable:${item.sha256.slice(0, 16)}`,
        ),
        'notice',
        text,
        route,
        [],
        undefined,
        undefined,
        code,
      );
  }

  /** What a member's file area holds now: how many files, how many bytes, and which digests can still be downloaded. */
  private fileAreaUse(area: string): {
    files: number;
    bytes: number;
    digests: Set<string>;
  } {
    const use = { files: 0, bytes: 0, digests: new Set<string>() };
    for (const name of readdirSync(area)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const info = statSync(join(area, name), { throwIfNoEntry: false });
      if (!info?.isFile()) continue;
      // Past its time the Hub no longer serves it, and clears it away
      if (Date.now() - info.mtimeMs >= FILE_AREA_RETENTION_MS) continue;
      use.files += 1;
      use.bytes += info.size;
      use.digests.add(name);
    }
    return use;
  }

  /** Puts one delivered file in the member's file area, or says why it cannot be: its refusal. */
  private putInFileArea(
    area: string,
    use: { files: number; bytes: number; digests: Set<string> },
    deliverablesDir: string,
    item: BotDeliverable,
  ): { code: string; text: string } | undefined {
    if (use.digests.has(item.sha256)) return undefined;
    if (item.size > FILE_AREA_FILE_BYTES)
      return {
        code: 'deliverable_too_large',
        text: `${item.name} is larger than 100 MiB and cannot be handed over`,
      };
    if (
      use.files + 1 > FILE_AREA_FILES ||
      use.bytes + item.size > FILE_AREA_BYTES
    )
      return {
        code: 'deliverable_quota_exceeded',
        text: `${item.name} cannot be handed over: your file area holds the most it may (256 files or 512 MiB)`,
      };
    const source = resolve(deliverablesDir, item.path);
    const temp = join(area, `${randomUUID()}.part`);
    try {
      if (!source.startsWith(resolve(deliverablesDir) + sep))
        throw new Error('outside the deliverables folder');
      const info = lstatSync(source);
      if (info.isSymbolicLink() || !info.isFile())
        throw new Error('not a regular file');
      const bytes = readFileSync(source);
      if (
        bytes.length !== item.size ||
        createHash('sha256').update(bytes).digest('hex') !== item.sha256
      )
        throw new Error('the file changed while it was handed over');
      writeFileSync(temp, bytes, { mode: 0o600 });
      renameSync(temp, join(area, item.sha256));
    } catch {
      try {
        unlinkSync(temp);
      } catch {
        /* Nothing was written. */
      }
      return {
        code: 'deliverable_unavailable',
        text: `${item.name} could not be handed over`,
      };
    }
    use.files += 1;
    use.bytes += item.size;
    use.digests.add(item.sha256);
    return undefined;
  }

  workspaceOf(owner: string): string {
    const dir = join(this.home, 'workspaces', ownerHash(owner));
    mkdirSync(join(dir, 'uploads'), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, 'deliverables'), { recursive: true, mode: 0o700 });
    return dir;
  }

  private readDeliverable(
    owner: string,
    sha256: string,
  ): { name: string; sha256: string; size: number; contentBase64: string } {
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new BotError(400, 'invalid_request', 'invalid deliverable digest');
    }
    const row = this.db
      .prepare(
        'SELECT name,rel_path,size FROM deliverable WHERE owner=? AND sha256=? LIMIT 1',
      )
      .get(owner, sha256) as
      { name: string; rel_path: string; size: number } | undefined;
    if (!row) {
      throw new BotError(404, 'deliverable_not_found', 'deliverable not found');
    }
    const deliverablesDir = join(this.workspaceOf(owner), 'deliverables');
    const full = resolve(deliverablesDir, String(row.rel_path));
    if (!full.startsWith(resolve(deliverablesDir) + sep)) {
      throw new BotError(404, 'deliverable_not_found', 'deliverable not found');
    }
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new BotError(404, 'deliverable_not_found', 'deliverable not found');
    }
    const bytes = readFileSync(full);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== sha256 || bytes.length !== Number(row.size)) {
      throw new BotError(
        422,
        'deliverable_integrity_failed',
        'deliverable integrity check failed',
      );
    }
    return {
      name: String(row.name),
      sha256,
      size: bytes.length,
      contentBase64: bytes.toString('base64'),
    };
  }

  private isRequestOpenForApprovalResume(
    conversation: string,
    request: string,
  ): boolean {
    const userRow = this.db
      .prepare(
        "SELECT cursor FROM event WHERE conversation=? AND request=? AND role='user' ORDER BY cursor DESC LIMIT 1",
      )
      .get(conversation, request) as { cursor: number } | undefined;
    if (!userRow) return false;
    const hasAssistant = this.db
      .prepare(
        "SELECT 1 FROM event WHERE conversation=? AND request=? AND role='assistant' AND cursor>? LIMIT 1",
      )
      .get(conversation, request, userRow.cursor);
    if (hasAssistant) return false;
    const retryPrefix = `${request}:retry:`;
    const hasStopped = this.db
      .prepare(
        `SELECT 1 FROM event WHERE conversation=? AND role='notice' AND code='reply_stopped' AND cursor>? AND ${REQUEST_OR_RETRY_SQL} LIMIT 1`,
      )
      .get(
        conversation,
        userRow.cursor,
        request,
        retryPrefix,
        retryPrefix,
        retryPrefix,
        retryPrefix,
      );
    if (hasStopped) return false;
    const approvalPrefix = `${request}:approval:`;
    const closedSuffix = '; request closed after host restart';
    const hasRestartReject = this.db
      .prepare(
        "SELECT 1 FROM event WHERE conversation=? AND role='notice' AND code='approval_rejected' AND cursor>? AND substr(request, 1, length(?))=? AND substr(text, length(text) - length(?) + 1)=? LIMIT 1",
      )
      .get(
        conversation,
        userRow.cursor,
        approvalPrefix,
        approvalPrefix,
        closedSuffix,
        closedSuffix,
      );
    return !hasRestartReject;
  }

  private hasPendingBlockingApproval(conversation: string): boolean {
    for (const item of this.restoredApprovals.values()) {
      if (item.conversation === conversation && item.blocking === 1)
        return true;
    }
    return (
      this.db
        .prepare(
          "SELECT 1 FROM approval WHERE conversation=? AND status='pending' AND blocking=1",
        )
        .get(conversation) !== undefined
    );
  }

  private approvePending(
    owner: string,
    conversation: string,
    approvalId: string,
    decision: BotApprovalDecision,
    route?: ChatRoute,
    /** The same decision sent again is answered as the first time was, not refused. */
    replay = true,
  ) {
    if (!['approve', 'reject', 'always'].includes(decision)) {
      throw new BotError(400, 'invalid_request', 'invalid approval decision');
    }
    const row = this.db
      .prepare(
        'SELECT a.id,a.request,a.tool_name,a.status,a.decision FROM approval a JOIN conversation c ON c.id=a.conversation WHERE a.id=? AND a.conversation=? AND c.owner=?',
      )
      .get(approvalId, conversation, owner) as
      | {
          id: string;
          request: string;
          tool_name: string;
          status: string;
          decision: string | null;
        }
      | undefined;
    if (!row) {
      throw new BotError(404, 'approval_not_found', 'approval not found');
    }
    if (row.status !== 'pending') {
      if (replay && row.decision === decision)
        return { approval_id: approvalId, decision, status: row.status };
      throw new BotError(409, 'invalid_request', 'approval already decided');
    }
    const restored = this.restoredApprovals.get(approvalId);
    const status = decision === 'reject' ? 'rejected' : 'approved';
    const decidedAt = new Date().toISOString();
    this.tx(() => {
      this.db
        .prepare(
          'UPDATE approval SET status=?,decision=?,decided_at=?,blocking=0 WHERE id=?',
        )
        .run(status, decision, decidedAt, approvalId);
      const noticeReq = this.nextNoticeRequestKey(
        conversation,
        `${row.request}:approval:${approvalId}`,
      );
      this.appendInTx(
        conversation,
        noticeReq,
        'notice',
        decision === 'reject'
          ? restored
            ? `approval rejected for ${row.tool_name}; request closed after host restart`
            : `approval rejected for ${row.tool_name}`
          : `approval granted for ${row.tool_name}`,
        route,
        [],
        undefined,
        undefined,
        decision === 'reject' ? 'approval_rejected' : 'approval_granted',
      );
    });
    this.restoredApprovals.delete(approvalId);
    const waiter = this.pendingApprovals.get(approvalId);
    if (waiter) {
      this.pendingApprovals.delete(approvalId);
      waiter.resolve(decision);
    } else if (restored) {
      if (restored.blocking === 1) {
        if (decision === 'reject') {
          this.db
            .prepare(
              'DELETE FROM request_progress WHERE conversation=? AND request=?',
            )
            .run(conversation, row.request);
          if (this.approvedToResume.get(conversation)?.request === row.request)
            this.approvedToResume.delete(conversation);
        } else if (
          this.isRequestOpenForApprovalResume(conversation, row.request)
        ) {
          this.approvedToResume.set(conversation, {
            conversation,
            owner,
            request: row.request,
          });
        }
        if (!this.hasPendingBlockingApproval(conversation))
          this.resumeRecoverableRequests(owner);
      }
      void this.drainQueue(conversation);
    }
    return { approval_id: approvalId, decision, status };
  }

  private readHistory(
    owner: string,
    conversation: string,
    after: number,
    questionId: string | null,
  ) {
    const job = this.active.get(conversation);
    const events = this.db
      .prepare(
        'SELECT e.cursor,e.id,e.request,e.role,e.code,e.text,e.at,d.state,a.files FROM event e LEFT JOIN attachments a ON a.id=e.id LEFT JOIN delivery d ON d.id=e.id WHERE conversation=? AND cursor>? ORDER BY cursor LIMIT 100',
      )
      .all(conversation, after)
      .map((row) => ({
        files: row.files ? (JSON.parse(String(row.files)) as ChatFile[]) : [],
        delivery: row.state ?? null,
        cursor: Number(row.cursor),
        id: String(row.id),
        request: String(row.request),
        role: String(row.role),
        ...(row.code ? { code: String(row.code) } : {}),
        text: String(row.text),
        at: String(row.at),
      }));
    const deliveries = this.db
      .prepare(
        'SELECT d.id,d.state FROM delivery d JOIN event e ON e.id=d.id WHERE e.conversation=? ORDER BY e.cursor DESC',
      )
      .all(conversation);
    const queuedRows = this.db
      .prepare(
        `SELECT q.request,q.at,json_extract(q.body,'$.text') AS text,
          (SELECT count(*) FROM queued q2 WHERE q2.seq<=q.seq) AS queue_position
        FROM queued q WHERE q.conversation=? ORDER BY q.seq`,
      )
      .all(conversation) as Array<{
      request: string;
      at: string;
      text: string;
      queue_position: number;
    }>;
    const hasProgress =
      job && (job.activeStep !== null || job.completedSteps.length > 0);
    return {
      mode: this.conversationMode(conversation),
      // What the Hub keeps of this conversation beside its history: where it stands, and what waits for the member
      status: this.conversationStatus(conversation),
      queue_position: this.queuePositionOf(conversation),
      pending_interaction: this.pendingInteraction(conversation),
      approvals: this.listApprovals(conversation),
      deliverables: this.listDeliverables(owner, conversation),
      queued: queuedRows.map((row) => ({
        request: String(row.request),
        at: String(row.at),
        text: String(row.text),
        ...(this.maxConcurrentRuns < Number.POSITIVE_INFINITY
          ? { queue_position: Number(row.queue_position) }
          : {}),
      })),
      fileDeliveries: this.db
        .prepare(
          'SELECT d.event_id AS id,d.slot,d.state FROM file_delivery d JOIN event e ON e.id=d.event_id WHERE e.conversation=? ORDER BY e.cursor DESC',
        )
        .all(conversation),
      question: questionId,
      deliveries,
      events,
      active: job
        ? {
            request: job.request,
            draft: job.draft,
            ...(hasProgress
              ? {
                  activeStep: job.activeStep,
                  completedSteps: [...job.completedSteps],
                }
              : {}),
          }
        : null,
    };
  }

  private drainQueue(_conversation?: string) {
    if (this.stopping) return;
    // What a restart cut off was asked before anything that waits in the queue
    while (
      this.resumeWaiting.length &&
      this.active.size < this.maxConcurrentRuns
    ) {
      const next = this.resumeWaiting.shift()!;
      if (!this.active.has(next.conversation)) this.startResumed(next);
    }
    const queuedRows = this.db
      .prepare('SELECT conversation,request FROM queued ORDER BY seq')
      .all() as Array<{ conversation: string; request: string }>;
    for (const row of queuedRows) {
      if (this.active.size >= this.maxConcurrentRuns) break;
      const conv = String(row.conversation);
      if (this.active.has(conv)) continue;
      if (
        this.db
          .prepare(
            'SELECT 1 FROM question WHERE conversation=? AND answered IS NULL',
          )
          .get(conv)
      ) {
        continue;
      }
      // A question the turn did not wait for does not hold the queue
      if (this.hasPendingBlockingApproval(conv)) {
        continue;
      }
      const key = conv + ':' + String(row.request);
      const start = this.admissions.get(key);
      if (!start) continue;
      this.admissions.delete(key);
      start();
    }
  }

  private buildTurnMessages(
    conversation: string,
    question?: { id: unknown; request: unknown; call: unknown },
  ): {
    messages: Message[];
    historyAttachments: Array<{ message: Message; files: ChatFile[] }>;
  } {
    const rows = this.db
      .prepare(
        "SELECT e.id,e.role,e.text,a.files FROM event e LEFT JOIN attachments a ON a.id=e.id WHERE e.conversation=? AND e.role IN ('user','assistant') ORDER BY e.cursor DESC",
      )
      .all(conversation)
      .reverse();
    const historyAttachments: Array<{ message: Message; files: ChatFile[] }> =
      [];
    const messages: Message[] = rows.map((row) => {
      const message: Message = {
        id: String(row.id),
        role: row.role === 'user' ? 'user' : 'assistant',
        content: String(row.text),
      };
      if (row.files) {
        const parsed = JSON.parse(String(row.files)) as ChatFile[];
        if (parsed.length) historyAttachments.push({ message, files: parsed });
      }
      return message;
    });
    if (question) {
      const preceding = messages.find((m) => m.id === question.id);
      const call = JSON.parse(String(question.call)) as ToolCall;
      if (preceding) {
        preceding.tool_calls = [call];
        messages.push({
          id: randomUUID(),
          role: 'tool',
          tool_call_id: call.id,
          name: 'question',
          content: '',
        });
      }
    }
    return { messages, historyAttachments };
  }

  private nextNoticeRequestKey(
    conversation: string,
    baseRequest: string,
  ): string {
    const existing = this.db
      .prepare(
        "SELECT 1 FROM event WHERE conversation=? AND request=? AND role='notice'",
      )
      .get(conversation, baseRequest);
    if (!existing) return baseRequest;
    const countRow = this.db
      .prepare(
        "SELECT count(*) AS n FROM event WHERE conversation=? AND request LIKE ? AND role='notice'",
      )
      .get(conversation, `${baseRequest}:retry:%`) as { n: number };
    return `${baseRequest}:retry:${countRow.n + 1}`;
  }

  private startModelTurn(params: {
    owner: string;
    conversation: string;
    request: string;
    messages: Message[];
    historyAttachments: Array<{ message: Message; files: ChatFile[] }>;
    currentFiles?: ChatFile[];
    route?: ChatRoute;
    /** The request was cut off by a restart and goes on: the model is told what it had done before. */
    resumed?: boolean;
    /** When it joined the queue, for a request that waited there. */
    acceptedAt?: string;
  }) {
    const {
      owner,
      conversation,
      request,
      messages,
      historyAttachments,
      currentFiles,
      route,
      resumed,
      acceptedAt,
    } = params;
    const running: {
      owner: string;
      request: string;
      acceptedAt?: string;
      abort: AbortController;
      draft: string;
      activeStep: string | null;
      completedSteps: string[];
      failedSteps: string[];
      done: Promise<void>;
      disabled?: boolean;
      /** Where the request was when the member said stop: the notice tells that, not where it ended up while it wound down. */
      stopped?: {
        activeStep: string | null;
        completedSteps: string[];
        failedSteps: string[];
      };
    } = {
      owner,
      request,
      acceptedAt,
      abort: new AbortController(),
      draft: '',
      activeStep: null,
      completedSteps: [],
      failedSteps: [],
      done: Promise.resolve(),
    };
    this.active.set(conversation, running);
    const viaRuntime =
      this.options.workspaceRuntime === true &&
      this.complete === remoteCompletion;
    // A turn through the member's own Circle may take hours (a compile): only the member, the Hub or the end of the host
    // stops it. A call of the model alone has the time a call may take.
    const signal = viaRuntime
      ? running.abort.signal
      : AbortSignal.any([running.abort.signal, AbortSignal.timeout(120000)]);
    const context = this.contexts.get(owner);
    const startedHub = context?.hub;
    const memberHome = join(this.home, 'members', ownerHash(owner));
    const memberWorkspace = this.workspaceOf(owner);
    const uploadsDir = join(memberWorkspace, 'uploads');
    const deliverablesDir = join(memberWorkspace, 'deliverables');
    // What a cut-off request had done is kept step by step, so that a restart can say it to the model
    const before = this.progressOf(conversation, request);
    this.saveProgress(
      conversation,
      request,
      before.activeStep,
      before.completed,
      route,
    );
    const stopWatching = this.watchProgress(
      conversation,
      request,
      running,
      route,
    );
    let tail = '';
    let modelInvoked = false;
    let refusedOnce = false;
    let componentsOnce = false;
    running.done = Promise.all([
      mkdir(memberHome, { recursive: true, mode: 0o700 }),
      (async () => {
        try {
          const mediaBudget = { media: Infinity };
          // Do not turn uploaded case material or execution records into %NAME%
          // when this call did not substitute a secret value.
          const shown = (body: string) => body;
          if (currentFiles !== undefined) {
            await attachFiles(
              this.home,
              owner,
              currentFiles,
              messages[messages.length - 1]!,
              mediaBudget,
              false,
              shown,
            );
            if (currentFiles.length) {
              await materializeMemberUploads(
                this.home,
                owner,
                currentFiles,
                uploadsDir,
              );
            }
          }
          const historyBudget = {
            media: mediaBudget.media,
            text: MAX_HISTORY_TEXT_BYTES,
          };
          for (const entry of [...historyAttachments].reverse()) {
            await attachFiles(
              this.home,
              owner,
              entry.files,
              entry.message,
              historyBudget,
              true,
              shown,
            );
          }
        } catch (error) {
          if (error instanceof BotError) throw error;
          throw new BotError(
            422,
            'attachment_unavailable',
            'attachment could not be read',
            'attachment_unavailable',
          );
        }
      })(),
    ])
      .then(() => {
        const currentConfig = this.#activeConfig;
        if (running.disabled) {
          running.abort.abort();
          running.abort.signal.throwIfAborted();
        }
        if (signal.aborted) {
          if (running.abort.signal.aborted)
            running.abort.signal.throwIfAborted();
          throw new BotError(
            503,
            'model_unreachable',
            'model endpoint unreachable or timed out',
            'model_unreachable',
          );
        }
        if (!currentConfig?.key) {
          throw new BotError(
            503,
            'bot_not_enabled',
            'bot model is not enabled',
            'bot_not_enabled',
          );
        }
        modelInvoked = true;
        const notes: string[] = [];
        if (resumed) {
          notes.push(this.interruptedNote(before));
          const decidedApprovals = this.db
            .prepare(
              "SELECT id,tool_name,status,decision FROM approval WHERE conversation=? AND request=? AND status<>'pending' ORDER BY decided_at, created_at",
            )
            .all(conversation, request) as Array<{
            id: string;
            tool_name: string;
            status: string;
            decision: string | null;
          }>;
          for (const item of decidedApprovals) {
            notes.push(
              `Approval ${item.id} for tool ${item.tool_name} was decided (${item.status}, decision=${item.decision ?? 'unknown'}).`,
            );
          }
        }
        // A credential that came without an address it may go to is not used: the member is told, and so is the model
        const hub = viaRuntime ? checkHub(context?.hub) : {};
        if (hub.why) {
          this.append(
            conversation,
            this.nextNoticeRequestKey(conversation, `${request}:hub`),
            'notice',
            `the Hub's tools are not available for this request: ${hub.why}`,
            route,
            [],
            undefined,
            undefined,
            'hub_tools_unavailable',
          );
        }
        const resolvedMcp = this.options.resolveMemberMcp?.(owner);
        const stepControl: BotStepControl = {
          workspace: memberWorkspace,
          uploadsDir,
          deliverablesDir,
          mode: this.conversationMode(conversation),
          reportStep: (activeStep, completedSteps, failedSteps) => {
            running.activeStep = activeStep;
            if (completedSteps) {
              running.completedSteps = [...before.completed, ...completedSteps];
            }
            // What failed or was refused is told in the notices and is not kept: only what was done is kept over a restart
            if (failedSteps) running.failedSteps = [...failedSteps];
            this.saveProgress(
              conversation,
              request,
              running.activeStep,
              running.completedSteps,
              route,
            );
          },
          requestApproval: (toolName, summary, payload, options) => {
            // The same question, still open in this conversation, is not asked twice: this request waits on the same answer
            const open = options?.key
              ? this.openQuestions.get(conversation + '\n' + options.key)
              : undefined;
            if (open) return open;
            const approvalId = randomUUID();
            const createdAt = new Date().toISOString();
            const argsPreview = maskKey(
              JSON.stringify(payload ?? {}),
              currentConfig.key,
            );
            const shown = maskKey(summary, currentConfig.key);
            this.tx(() => {
              this.db
                .prepare(
                  'INSERT INTO approval(id,conversation,request,tool_name,summary,payload,status,created_at,blocking) VALUES(?,?,?,?,?,?,?,?,?)',
                )
                .run(
                  approvalId,
                  conversation,
                  request,
                  toolName,
                  shown,
                  argsPreview,
                  'pending',
                  createdAt,
                  options?.blocking === false ? 0 : 1,
                );
              const noticeReq = this.nextNoticeRequestKey(
                conversation,
                `${request}:approval-ask:${approvalId}`,
              );
              this.appendInTx(
                conversation,
                noticeReq,
                'notice',
                `approval required for ${toolName}: ${shown} [approval_id=${approvalId}; conversation=${conversation}]`,
                route,
                [],
                undefined,
                undefined,
                'approval_required',
              );
            });
            const decided = new Promise<BotApprovalDecision>(
              (resolve, reject) => {
                const onAbort = () => {
                  this.pendingApprovals.delete(approvalId);
                  if (!this.stopping || running.disabled) {
                    this.db
                      .prepare(
                        "UPDATE approval SET status='rejected',decision='reject',decided_at=?,blocking=0 WHERE id=? AND status='pending'",
                      )
                      .run(new Date().toISOString(), approvalId);
                  }
                  reject(signal.reason ?? new Error('aborted'));
                };
                if (signal.aborted) {
                  onAbort();
                  return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
                this.pendingApprovals.set(approvalId, {
                  conversation,
                  resolve: (decision) => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(decision);
                  },
                });
              },
            );
            if (options?.key) {
              const key = conversation + '\n' + options.key;
              this.openQuestions.set(key, decided);
              const closed = () => {
                if (this.openQuestions.get(key) === decided)
                  this.openQuestions.delete(key);
              };
              decided.then(closed, closed);
            }
            return decided;
          },
          recordDeliverables: (deliverables) => {
            this.deliver(owner, conversation, request, route, deliverables);
          },
          watchMode: (listener) => {
            let watchers = this.modeWatchers.get(conversation);
            if (!watchers)
              this.modeWatchers.set(conversation, (watchers = new Set()));
            watchers.add(listener);
            return () => void watchers.delete(listener);
          },
          // The member is told, once for the request, when this machine cannot hold what his bot starts: nothing is
          // started then, and the model reads the same reason in the answer of the tool that was refused
          commandsRefused: (reason) => {
            if (refusedOnce) return;
            refusedOnce = true;
            this.append(
              conversation,
              this.nextNoticeRequestKey(conversation, `${request}:commands`),
              'notice',
              `no command of this bot was run: ${reason}; none is run that the operating system does not hold to the member's own folders, in any approval mode`,
              route,
              [],
              undefined,
              undefined,
              'commands_unavailable',
            );
          },
          // The member is told, once for the request, that the tools of the Hub's components are out of this request: its list of
          // them could not be read. Nothing he did is wrong, and the same request sent again later may find them
          componentsUnavailable: () => {
            if (componentsOnce) return;
            componentsOnce = true;
            this.append(
              conversation,
              this.nextNoticeRequestKey(conversation, `${request}:components`),
              'notice',
              "the tools of the Hub's components are not available for this request; sending the request again later may bring them back",
              route,
              [],
              undefined,
              undefined,
              'hub_components_unavailable',
            );
          },
          secrets: this.memberSecrets.viewFor(owner),
          ...(notes.length ? { notes } : {}),
          ...(startedHub
            ? {
                hub: startedHub,
                hubToken: () => this.hubTokenFor(owner, startedHub),
              }
            : {}),
          ...(resolvedMcp ? { memberMcp: resolvedMcp } : {}),
        };
        const streamToken = (delta: string) => {
          const accumulated = maskKey(tail + delta, currentConfig.key);
          // Keep a possible split credential out of live updates as well as final history.
          let length = 0;
          for (
            let i = 1;
            i <= Math.min(currentConfig.key.length - 1, accumulated.length);
            i++
          )
            if (accumulated.endsWith(currentConfig.key.slice(0, i))) length = i;
          running.draft += accumulated.slice(0, accumulated.length - length);
          tail = accumulated.slice(accumulated.length - length);
        };
        const replyPromise = viaRuntime
          ? runBotWorkspaceTurn({
              home: this.home,
              owner,
              conversation,
              config: currentConfig,
              messages,
              signal,
              onToken: streamToken,
              stepControl,
              modelOverride: this.options.runtimeModel,
              ...(this.options.confinementStatus
                ? { confinementStatus: this.options.confinementStatus }
                : {}),
              ...(this.options.hubReadMs !== undefined
                ? { hubReadMs: this.options.hubReadMs }
                : {}),
            })
          : this.complete(
              memberHome,
              currentConfig,
              messages,
              signal,
              streamToken,
              false,
              stepControl,
              conversation,
            );
        return replyPromise.then((reply) => ({
          reply,
          key: currentConfig.key,
        }));
      })
      .then(({ reply, key }) => {
        signal.throwIfAborted();
        const masked = maskKey(
          typeof reply === 'string' ? reply : reply.text,
          key,
        );
        const parts = splitReplyText(masked);
        const promptQuestion = typeof reply === 'string' ? undefined : reply;
        this.tx(() => {
          for (const [index, part] of parts.entries()) {
            this.appendInTx(
              conversation,
              index === 0 ? request : `${request}:part:${index + 1}`,
              'assistant',
              part,
              route,
              [],
              index === parts.length - 1 ? promptQuestion : undefined,
            );
          }
          this.db
            .prepare(
              'DELETE FROM request_progress WHERE conversation=? AND request=?',
            )
            .run(conversation, request);
        });
      })
      .catch((error: unknown) => {
        // The host is closing: the request is cut off, not stopped, and goes on when the host is back. It says nothing
        // now, so that the next start finds it unanswered
        if (this.stopping && !running.disabled) return;
        const where = running.stopped ?? running;
        const stopProgress = stoppedText(
          where.activeStep,
          where.completedSteps,
          where.failedSteps,
        );
        const notice = running.disabled
          ? {
              code: 'bot_disabled_aborted',
              text: 'bot model was disabled; active reply stopped',
            }
          : running.abort.signal.aborted
            ? { code: 'reply_stopped', text: stopProgress }
            : error instanceof BotError
              ? {
                  code: error.noticeCode ?? error.code,
                  text: error.message,
                }
              : modelInvoked
                ? {
                    code: 'reply_interrupted',
                    text: 'model reply interrupted; outcome unknown',
                  }
                : {
                    code: 'message_not_processed',
                    text: 'message was not processed; you can resend it',
                  };
        const noticeReq = this.nextNoticeRequestKey(conversation, request);
        this.append(
          conversation,
          noticeReq,
          'notice',
          notice.text,
          route,
          [],
          undefined,
          undefined,
          notice.code,
        );
        if (
          notice.code === 'reply_stopped' &&
          this.approvedToResume.get(conversation)?.request === request
        )
          this.approvedToResume.delete(conversation);
        // What the request had done is kept only for one that goes on again
        if (!ADMIN_RECOVERABLE_NOTICES.has(notice.code))
          this.db
            .prepare(
              'DELETE FROM request_progress WHERE conversation=? AND request=?',
            )
            .run(conversation, request);
      })
      .finally(() => {
        stopWatching();
        this.active.delete(conversation);
        this.drainQueue(conversation);
        // The key and the copies he brought are for the requests of his that are live: when this was the last, they are gone
        this.settleSecrets(owner);
      });
    return { request };
  }

  /** What a request had done when it was last seen, and where it came from. */
  private progressOf(
    conversation: string,
    request: string,
  ): { activeStep: string | null; completed: string[]; route?: ChatRoute } {
    const row = this.db
      .prepare(
        'SELECT active_step,completed,route FROM request_progress WHERE conversation=? AND request=?',
      )
      .get(conversation, request) as
      | { active_step: string | null; completed: string; route: string | null }
      | undefined;
    if (!row) return { activeStep: null, completed: [] };
    let route: ChatRoute | undefined;
    try {
      route = row.route ? (JSON.parse(row.route) as ChatRoute) : undefined;
    } catch {
      route = undefined;
    }
    return {
      activeStep: row.active_step,
      completed: JSON.parse(row.completed) as string[],
      ...(route ? { route } : {}),
    };
  }

  private saveProgress(
    conversation: string,
    request: string,
    activeStep: string | null,
    completed: readonly string[],
    route: ChatRoute | undefined,
  ): void {
    this.db
      .prepare(
        `INSERT INTO request_progress(conversation,request,active_step,completed,route) VALUES(?,?,?,?,?)
         ON CONFLICT(conversation,request) DO UPDATE SET active_step=excluded.active_step,completed=excluded.completed,route=excluded.route`,
      )
      .run(
        conversation,
        request,
        activeStep,
        JSON.stringify(completed),
        route ? JSON.stringify(route) : null,
      );
  }

  /**
   * Tells a member how far his request is while it runs, where nothing else shows it: the replies of a request that comes
   * through a messaging app (its route names his account there) are read in that app, which has no live step to read, as a
   * window has. A notice goes with the request's own route and into its own conversation, so it reaches the account the
   * request came from and no other. Returns what ends the watch.
   */
  private watchProgress(
    conversation: string,
    request: string,
    running: {
      abort: AbortController;
      activeStep: string | null;
      completedSteps: readonly string[];
      failedSteps: readonly string[];
    },
    route: ChatRoute | undefined,
  ): () => void {
    if (!route?.subject) return () => undefined;
    const startedAt = Date.now();
    let sent = 0;
    let last: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    let ended = false;
    const lookAgainIn = (ms: number) => {
      // A timer takes up to 2^31 - 1 milliseconds: past that the host looks again then, and works out what is left
      timer = setTimeout(
        look,
        Math.min(2_147_483_647, Math.max(1, Math.ceil(ms))),
      );
      timer.unref();
    };
    const look = () => {
      timer = undefined;
      // The request ended, was stopped or cut off, or the host is closing: nothing is told about it any more
      if (
        ended ||
        this.stopping ||
        this.active.get(conversation) !== running ||
        running.abort.signal.aborted
      )
        return;
      try {
        const told = this.db
          .prepare(
            'SELECT at FROM event WHERE conversation=? ORDER BY cursor DESC LIMIT 1',
          )
          .get(conversation) as { at?: string } | undefined;
        const toldAt = told?.at ? Date.parse(told.at) : Number.NaN;
        const next = progressStep({
          now: Date.now(),
          startedAt,
          ...(Number.isNaN(toldAt) ? {} : { toldAt }),
          sent,
          named:
            running.completedSteps.length > 0 ||
            running.failedSteps.length > 0 ||
            (running.activeStep !== null &&
              !HOST_STEPS.includes(running.activeStep)),
          firstMs: this.progressFirstMs,
          everyMs: this.progressEveryMs,
          // Only what the request waits for: a question it goes on without is not why it is quiet
          waitingForHim: this.hasPendingBlockingApproval(conversation),
          untaken:
            last !== undefined &&
            this.db
              .prepare(
                "SELECT 1 FROM delivery d JOIN event e ON e.id=d.id WHERE e.conversation=? AND e.request=? AND e.role='notice' AND d.state='queued'",
              )
              .get(conversation, last) !== undefined,
        });
        if (!next.tell) {
          lookAgainIn(next.again);
          return;
        }
        last = this.nextNoticeRequestKey(conversation, `${request}:progress`);
        this.append(
          conversation,
          last,
          'notice',
          progressText(
            running.activeStep,
            running.completedSteps,
            running.failedSteps,
          ),
          route,
          [],
          undefined,
          undefined,
          'reply_progress',
        );
        sent += 1;
        lookAgainIn(this.progressEveryMs);
      } catch {
        // How far a request is is a courtesy: when it cannot be written the request goes on, and so does the host
      }
    };
    lookAgainIn(this.progressFirstMs);
    return () => {
      ended = true;
      clearTimeout(timer);
    };
  }

  /** What the model is told of a request a restart cut off: what it had done, and that the results are gone. */
  private interruptedNote(progress: {
    activeStep: string | null;
    completed: readonly string[];
  }): string {
    const done = progress.completed.length
      ? `Steps that had finished before: ${progress.completed.join(', ')}.`
      : 'No step had finished before.';
    const open = progress.activeStep
      ? ` The step under way when it was cut off: ${progress.activeStep}; whether it took effect is not known.`
      : '';
    return `This request was cut off when the host restarted, and it goes on now. ${done}${open} What those steps returned is not in the conversation: look at what is already there before you repeat anything that changes something.`;
  }

  /**
   * The request a restart or a model failure cut off in this conversation: its last message has no reply, and the latest
   * notice after it, not counting the ones that say how far the request was, is one the host goes on from. It is not lost
   * and the member does not send it again.
   */
  private unfinishedRequest(
    conversation: string,
  ): { request: string; cursor: number } | undefined {
    const lastUser = this.db
      .prepare(
        "SELECT request, cursor FROM event WHERE conversation=? AND role='user' ORDER BY cursor DESC LIMIT 1",
      )
      .get(conversation) as { request: string; cursor: number } | undefined;
    if (!lastUser) return undefined;
    const hasAssistant = this.db
      .prepare(
        "SELECT 1 FROM event WHERE conversation=? AND role='assistant' AND cursor>? LIMIT 1",
      )
      .get(conversation, lastUser.cursor);
    if (hasAssistant) return undefined;
    const retryPrefix = `${lastUser.request}:retry:`;
    const latestNotice = this.db
      .prepare(
        `SELECT code FROM event WHERE conversation=? AND role='notice' AND cursor>? AND (code IS NULL OR code<>'reply_progress') AND ${REQUEST_OR_RETRY_SQL} ORDER BY cursor DESC LIMIT 1`,
      )
      .get(
        conversation,
        lastUser.cursor,
        lastUser.request,
        retryPrefix,
        retryPrefix,
        retryPrefix,
        retryPrefix,
      ) as { code: string | null } | undefined;
    return latestNotice?.code &&
      ADMIN_RECOVERABLE_NOTICES.has(latestNotice.code)
      ? lastUser
      : undefined;
  }

  /** The requests a restart or a model failure cut off, of all members, oldest first. They are not lost: the member does not send them again. */
  private unfinished(): {
    conversation: string;
    owner: string;
    request: string;
    cursor: number;
  }[] {
    const conversations = this.db
      .prepare('SELECT id, owner FROM conversation')
      .all() as Array<{ id: string; owner: string }>;
    const found: {
      conversation: string;
      owner: string;
      request: string;
      cursor: number;
    }[] = [];
    for (const row of conversations) {
      const open = this.unfinishedRequest(row.id);
      if (open) found.push({ conversation: row.id, owner: row.owner, ...open });
    }
    return found.sort((a, b) => a.cursor - b.cursor);
  }

  /**
   * Goes on with the requests that were cut off, of one member or of all. With the workspace runtime the bot acts as the
   * member, so a request waits until a call of his has come since the host started: it brings his credential. The limit
   * on runs at once holds for them as for any request, the oldest first.
   */
  private resumeRecoverableRequests(only?: string): void {
    if (this.stopping || !this.#activeConfig?.key) return;
    const waiting = new Set<string>();
    for (const item of [...this.approvedToResume.values()]) {
      if (only !== undefined && item.owner !== only) continue;
      if (
        !this.isRequestOpenForApprovalResume(item.conversation, item.request)
      ) {
        this.approvedToResume.delete(item.conversation);
        continue;
      }
      if (
        this.active.has(item.conversation) ||
        this.resumeWaiting.some(
          (entry) => entry.conversation === item.conversation,
        ) ||
        this.hasPendingBlockingApproval(item.conversation)
      )
        continue;
      if (this.options.workspaceRuntime && !this.contexts.has(item.owner)) {
        waiting.add(item.owner);
        continue;
      }
      this.approvedToResume.delete(item.conversation);
      if (this.active.size >= this.maxConcurrentRuns)
        this.resumeWaiting.push({
          conversation: item.conversation,
          owner: item.owner,
          request: item.request,
        });
      else
        this.startResumed({
          conversation: item.conversation,
          owner: item.owner,
          request: item.request,
        });
    }
    for (const row of this.unfinished()) {
      if (only !== undefined && row.owner !== only) continue;
      if (
        this.approvedToResume.has(row.conversation) ||
        this.active.has(row.conversation) ||
        this.resumeWaiting.some(
          (item) => item.conversation === row.conversation,
        ) ||
        this.hasPendingBlockingApproval(row.conversation)
      )
        continue;
      if (this.options.workspaceRuntime && !this.contexts.has(row.owner)) {
        waiting.add(row.owner);
        continue;
      }
      if (this.active.size >= this.maxConcurrentRuns)
        this.resumeWaiting.push({
          conversation: row.conversation,
          owner: row.owner,
        });
      else this.startResumed(row);
    }
    if (only === undefined) this.waitingForMember = waiting;
    else if (waiting.has(only)) this.waitingForMember.add(only);
    else this.waitingForMember.delete(only);
  }

  private startResumed(row: {
    conversation: string;
    owner: string;
    request?: string;
  }): void {
    const request =
      row.request ??
      (
        this.db
          .prepare(
            "SELECT request FROM event WHERE conversation=? AND role='user' ORDER BY cursor DESC LIMIT 1",
          )
          .get(row.conversation) as { request: string } | undefined
      )?.request;
    if (!request) return;
    const { messages, historyAttachments } = this.buildTurnMessages(
      row.conversation,
    );
    if (!messages.length) return;
    const progress = this.progressOf(row.conversation, request);
    const delivery = this.db
      .prepare(
        'SELECT d.issuer, d.subject, d.source FROM delivery d JOIN event e ON e.id=d.id WHERE e.conversation=? AND e.request=? LIMIT 1',
      )
      .get(row.conversation, request) as ChatRoute | undefined;
    const route = progress.route ?? delivery;
    this.startModelTurn({
      owner: row.owner,
      conversation: row.conversation,
      request,
      messages,
      historyAttachments,
      ...(route ? { route } : {}),
      resumed: true,
    });
  }

  private sendMessage(
    owner: string,
    op: Extract<ChatOperation, { action: 'send' }>,
    question: { id: unknown; request: unknown; call: unknown } | undefined,
    route?: ChatRoute,
    promoted = false,
  ) {
    const conversation = op.conversation;
    if (op.mode) {
      this.setConversationMode(conversation, op.mode);
    }
    const job = this.active.get(conversation);
    const previous = this.db
      .prepare(
        "SELECT e.text,a.files FROM event e LEFT JOIN attachments a ON a.id=e.id WHERE conversation=? AND request=? AND role='user'",
      )
      .get(conversation, op.request);
    if (previous) {
      if (
        previous.text !== op.text ||
        (previous.files ?? '[]') !== JSON.stringify(op.files ?? [])
      )
        throw new BotError(
          409,
          'invalid_request',
          'request id already used with different content',
        );
      return { request: op.request };
    }
    if (op.replyTo && question?.id !== op.replyTo)
      throw new BotError(409, 'invalid_request', 'question already closed');
    const queuedBody = JSON.stringify({ text: op.text, files: op.files ?? [] });
    const queued = this.db
      .prepare(
        'SELECT seq,body,at FROM queued WHERE conversation=? AND request=?',
      )
      .get(conversation, op.request) as
      { seq: number; body: string; at: string } | undefined;
    if (queued && !promoted) {
      if (queued.body !== queuedBody)
        throw new BotError(
          409,
          'invalid_request',
          'request id already used with different content',
        );
      const posRow = this.db
        .prepare('SELECT count(*) AS n FROM queued WHERE seq<=?')
        .get(queued.seq) as { n: number };
      return {
        request: op.request,
        queued: true,
        ...(this.maxConcurrentRuns < Number.POSITIVE_INFINITY
          ? { queue_position: posRow.n }
          : {}),
      };
    }
    const activeConfig = this.#activeConfig;
    if (promoted && (!activeConfig || !activeConfig.key)) {
      this.append(
        conversation,
        op.request,
        'user',
        op.text,
        route,
        op.files,
        undefined,
        question ? String(question.id) : undefined,
      );
      this.append(
        conversation,
        op.request,
        'notice',
        'bot model is disabled; queued message was not executed',
        route,
        [],
        undefined,
        undefined,
        'disabled_queued',
      );
      return { request: op.request };
    }
    if (!activeConfig || !activeConfig.key)
      throw new BotError(
        503,
        'bot_not_enabled',
        'bot model is not enabled',
        'bot_not_enabled',
      );
    if (op.text.includes(activeConfig.key)) {
      if (promoted) {
        this.append(
          conversation,
          op.request,
          'user',
          maskKey(op.text, activeConfig.key),
          route,
          op.files,
          undefined,
          question ? String(question.id) : undefined,
        );
        this.append(
          conversation,
          op.request,
          'notice',
          'message cannot contain bot credentials',
          route,
          [],
          undefined,
          undefined,
          'credential_blocked',
        );
        return { request: op.request };
      }
      throw new BotError(
        400,
        'invalid_request',
        'message cannot contain bot credentials',
        'credential_blocked',
      );
    }
    if (
      job ||
      this.hasPendingBlockingApproval(conversation) ||
      this.active.size >= this.maxConcurrentRuns
    ) {
      if (
        (this.db
          .prepare('SELECT count(*) AS n FROM queued WHERE conversation=?')
          .get(conversation)!.n as number) >= 64
      )
        throw new BotError(429, 'bot_busy', 'queued message limit reached');
      const inserted = this.db
        .prepare(
          'INSERT INTO queued(conversation,request,body,at) VALUES(?,?,?,?)',
        )
        .run(conversation, op.request, queuedBody, new Date().toISOString());
      const seq = Number(inserted.lastInsertRowid);
      const posRow = this.db
        .prepare('SELECT count(*) AS n FROM queued WHERE seq<=?')
        .get(seq) as { n: number };
      this.admissions.set(conversation + ':' + op.request, () => {
        this.run(owner, op, undefined, route, true);
      });
      return {
        request: op.request,
        queued: true,
        ...(this.maxConcurrentRuns < Number.POSITIVE_INFINITY
          ? { queue_position: posRow.n }
          : {}),
      };
    }
    const { messages, historyAttachments } = this.buildTurnMessages(
      conversation,
      question,
    );
    if (question && messages.at(-1)?.role === 'tool') {
      messages.at(-1)!.content = op.text || 'member attached files';
    }
    this.append(
      conversation,
      op.request,
      'user',
      op.text,
      route,
      op.files,
      undefined,
      question ? String(question.id) : undefined,
    );
    messages.push({ id: op.request, role: 'user', content: op.text });
    return this.startModelTurn({
      owner,
      conversation,
      request: op.request,
      messages,
      historyAttachments,
      currentFiles: op.files ?? [],
      route,
      acceptedAt: promoted ? queued?.at : undefined,
    });
  }

  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'discover' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { id: string; current: string; version: string };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'list' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { current: string; conversations: BotConversationSummary[] };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'list_conversations' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): {
    current: string;
    conversations: BotConversationSummary[];
    nextCursor?: string;
  };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'search' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { conversations: BotConversationSummary[] };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'switch' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { current: string };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'new' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { conversation: string };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'history' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): ReturnType<RemoteBot['readHistory']>;
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'stop' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): {
    stopping: boolean;
    activeStep?: string | null;
    completedSteps?: string[];
  };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'send' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { request: string; queued?: boolean; queue_position?: number };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'approve' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { approval_id: string; decision: BotApprovalDecision; status: string };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'decide' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): ReturnType<RemoteBot['decide']>;
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'set_mode' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { conversation: string; mode: BotApprovalMode };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'queue_status' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): ReturnType<RemoteBot['queueStatus']>;
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'deliverables' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { deliverables: BotDeliverable[] };
  run(
    owner: string,
    op: Extract<ChatOperation, { action: 'read_deliverable' }>,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): { name: string; sha256: string; size: number; contentBase64: string };
  run(
    owner: string,
    op: ChatOperation,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted?: boolean,
    configVersion?: number,
    context?: BotCallContext,
  ): unknown;
  run(
    owner: string,
    op: ChatOperation,
    config?: RemoteModel | null,
    route?: ChatRoute,
    promoted = false,
    configVersion?: number,
    context?: BotCallContext,
  ) {
    try {
      return this.operate(
        owner,
        op,
        config,
        route,
        promoted,
        configVersion,
        context,
      );
    } finally {
      this.settleSecrets(owner);
    }
  }

  private operate(
    owner: string,
    op: ChatOperation,
    config: RemoteModel | null | undefined,
    route: ChatRoute | undefined,
    promoted: boolean,
    configVersion: number | undefined,
    context: BotCallContext | undefined,
  ) {
    if (!promoted && config !== undefined)
      this.#applyConfig(config, configVersion);
    // A frame of the Hub says whose workspace this call is under and what limit holds, and brings the member's credential:
    // what waited for it goes on
    if (!promoted && context) this.noteContext(owner, context);
    const bot = this.ensureBot(owner);
    if (op.action === 'discover') return { ...bot, version: buildVersion() };
    if (op.action === 'list') {
      return {
        current: bot.current,
        conversations: this.listConversations(owner),
      };
    }
    if (op.action === 'list_conversations')
      return this.listConversationPage(owner, bot.current, op);
    if (op.action === 'search') {
      return { conversations: this.searchConversations(owner, op) };
    }
    if (op.action === 'switch') {
      return this.switchConversation(owner, op.conversation);
    }
    if (op.action === 'new') return this.newConversation(owner, op.request);
    if (op.action === 'queue_status')
      return this.queueStatus(owner, op.conversation);
    if (op.action === 'deliverables') {
      if (op.conversation) {
        if (
          !this.db
            .prepare('SELECT 1 FROM conversation WHERE owner=? AND id=?')
            .get(owner, op.conversation)
        ) {
          throw new BotError(
            404,
            'conversation_not_found',
            'conversation not found',
          );
        }
      }
      return { deliverables: this.listDeliverables(owner, op.conversation) };
    }
    if (op.action === 'read_deliverable') {
      return this.readDeliverable(owner, op.sha256);
    }
    const conversation = op.conversation;
    if (
      !this.db
        .prepare('SELECT 1 FROM conversation WHERE owner=? AND id=?')
        .get(owner, conversation)
    )
      throw new BotError(
        404,
        'conversation_not_found',
        'conversation not found',
      );
    if (op.action === 'set_mode') {
      return {
        conversation,
        mode: this.setConversationMode(conversation, op.mode),
      };
    }
    if (op.action === 'approve') {
      return this.approvePending(
        owner,
        conversation,
        op.approval_id,
        op.decision,
        route,
      );
    }
    if (op.action === 'decide')
      return this.decide(owner, conversation, op, route);
    const question = this.db
      .prepare(
        'SELECT id,request,call FROM question WHERE conversation=? AND answered IS NULL',
      )
      .get(conversation) as
      { id: unknown; request: unknown; call: unknown } | undefined;
    if (op.action === 'history')
      return this.readHistory(
        owner,
        conversation,
        op.after,
        question ? String(question.id) : null,
      );
    if (op.action === 'stop') {
      const job = this.active.get(conversation);
      if (job?.request === op.request) {
        const hasProgress =
          job.activeStep !== null || job.completedSteps.length > 0;
        const progress = hasProgress
          ? {
              activeStep: job.activeStep,
              completedSteps: [...job.completedSteps],
            }
          : undefined;
        job.stopped ??= {
          activeStep: job.activeStep,
          completedSteps: [...job.completedSteps],
          failedSteps: [...job.failedSteps],
        };
        job.abort.abort();
        return { stopping: true, ...(progress ?? {}) };
      }
      return { stopping: false };
    }
    return this.sendMessage(owner, op, question, route, promoted);
  }

  async close() {
    this.stopping = true;
    this.admissions.clear();
    this.restoredApprovals.clear();
    this.approvedToResume.clear();
    this.resumeWaiting = [];
    this.contexts.clear();
    this.memberSecrets.clear();
    this.hubTokens.clear();
    const jobs = [...this.active.values()];
    for (const job of jobs) job.abort.abort();
    await Promise.all(jobs.map((job) => job.done));
    this.db.close();
  }
}
