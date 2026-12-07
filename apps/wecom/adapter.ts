import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
} from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import lockfile from 'proper-lockfile';
import { decryptFile, WSClient } from '@wecom/aibot-node-sdk';
import {
  DEFAULT_TRANSFER_STALL_TIMEOUT_MS,
  getFile,
  postHub,
  transferHubFile,
} from './hub-client.ts';
import { approvalSummaryInChinese } from './approval-text.ts';
import {
  WeComApiError,
  WeComApplication,
  WeComHttpError,
  loginUrl,
} from './identity.ts';
import {
  identityOf,
  inspectPrivateInput,
  privateInput,
  safeAttachmentName,
  type Channel,
  type ConfigureFrame,
  type DeliveryItem,
  type FileRef,
  type Frame,
  type Identity,
  type Media,
  type ReceiptOutcome,
} from './protocol.ts';

export { privateInput };

const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const WECOM_AES_PADDING_BYTES = 32;
const MAX_INLINE_TEXT_BYTES = 20480;
const MAX_BATCH_ATTEMPTS = 5;
const BATCH_BACKOFF_BASE_MS = 1000;
const BATCH_BACKOFF_MAX_MS = 60_000;
const MAX_CONCURRENT_DOWNLOADS = 2;
const STAGING_PART_MAX_AGE_MS = 15 * 60_000;
const DEFAULT_MAX_STAGING_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_STAGING_FILES = 128;
const DEFAULT_MAX_SENDER_STAGING_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_STAGING_AGE_MS = 2 * 60 * 60_000;
const REJECTION_NOTICE_WINDOW_MS = 5 * 60_000;
const MAX_HUB_INBOUND_TEXT_CHARS = 16000;
const MAX_HUB_INBOUND_FILES = 8;
// What the Hub registers for a refusal because the sender is bound to no member, and what the console gives a member to bind: six digits
const UNBOUND_CODE = 'CHANNEL_IDENTITY_UNBOUND';
const BIND_CODE_RE = /^[0-9]{6}$/;
const TRANSIENT_WECOM_ERRCODES = new Set([
  -1, 40014, 42001, 42007, 45009, 45011, 45033,
]);
const DEFAULT_WECOM_MEDIA_HOSTS = new Set([
  'qyapi.weixin.qq.com',
  'wwcdn.weixin.qq.com',
  'wework.qpic.cn',
  'wx.qlogo.cn',
]);
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha256Utf8 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const CHANNEL_NOTICE_MESSAGES: Record<string, string> = {
  help: '发送文本或文件即可与机器人对话；发送 /new 或“新对话”开启新会话，发送 /stop 或“停止”可取消当前回复。',
  conversation_started: '已开启新对话。',
  stop_requested: '已请求停止当前回复。',
  stop_idle: '当前没有正在生成的回复。',
  disabled_queued: '机器人模型已停用，排队的请求未执行。',
  bot_disabled_aborted: '机器人模型已停用，当前回复已中止。',
  credential_blocked: '消息不能包含机器人凭据，未予处理。',
  reply_stopped: '已停止回复。',
  reply_progress: '仍在处理，请稍候。',
  host_restarted_queued: '机器人宿主已重启，排队的请求会重新执行。',
  host_restarted_interrupted:
    '机器人宿主已重启，上一条请求被中断、结果未知；机器人会接着处理，不用重新发送。',
  bot_not_enabled: '机器人模型尚未启用，请联系管理员配置。',
  model_invalid_question: '模型提问格式无效，请稍后重试。',
  model_credentials_blocked: '模型回复疑似包含凭据，已被拦截。',
  model_empty_reply: '模型未返回有效回复，请稍后重试。',
  model_auth_failed: '模型服务鉴权失败，请联系管理员检查配置。',
  model_id_unavailable: '当前配置的模型标识不可用，请联系管理员检查配置。',
  model_not_found: '未找到配置的模型或服务地址，请联系管理员检查配置。',
  model_unreachable: '无法连接模型服务或请求超时，请稍后重试。',
  model_quota_exceeded: '模型配额或余额不足，请联系管理员检查配置或额度。',
  model_invalid_reply: '模型未返回有效应答，请稍后重试。',
  attachment_integrity_failed: '附件完整性校验失败，请重新上传后再试。',
  invalid_attachment_digest: '附件摘要无效，请重新上传后再试。',
  attachment_unavailable: '附件无法读取，请重新上传后再试。',
  reply_interrupted: '模型回复已中断，结果未知，请按需重试。',
  message_not_processed: '本条消息未被处理，可以重新发送。',
  approval_required:
    '需要审批后才能继续执行：请直接回复 1（同意）、2（始终同意）或 3（拒绝）。',
  approval_granted: '已同意该工具调用。',
  approval_rejected: '已拒绝该工具调用。',
  queued_position: '请求已进入排队队列，请稍候。',
  hub_tools_unavailable:
    'Hub 给出的工具地址不能使用，这次请求里机器人用不了 Hub 的工具。请联系管理员检查 Hub 的地址配置。',
  hub_components_unavailable:
    '这次请求里机器人用不了 Hub 组件的工具。稍后重新发送请求，可能就能用上了。',
  commands_unavailable:
    '机器人宿主所在的系统无法为机器人启动的程序提供沙箱隔离，这次请求里的命令都没有执行。请联系管理员检查。',
};

const LEGACY_ENGLISH_NOTICE_TEXTS: Record<string, string> = {
  'send text or files to chat with your personal bot. send /new for a new conversation, or /stop to cancel the active reply.':
    CHANNEL_NOTICE_MESSAGES.help!,
  'started a new conversation': CHANNEL_NOTICE_MESSAGES.conversation_started!,
  'requested stop for active reply': CHANNEL_NOTICE_MESSAGES.stop_requested!,
  'no active reply to stop': CHANNEL_NOTICE_MESSAGES.stop_idle!,
  'bot model is disabled; queued message was not executed':
    CHANNEL_NOTICE_MESSAGES.disabled_queued!,
  'bot model was disabled; active reply stopped':
    CHANNEL_NOTICE_MESSAGES.bot_disabled_aborted!,
  'message cannot contain bot credentials':
    CHANNEL_NOTICE_MESSAGES.credential_blocked!,
  'reply stopped': CHANNEL_NOTICE_MESSAGES.reply_stopped!,
  'host restarted while queued; message not executed':
    '机器人宿主已重启，排队的请求未执行。',
  'host restarted while queued; message runs again':
    CHANNEL_NOTICE_MESSAGES.host_restarted_queued!,
  'host restarted; previous request outcome unknown':
    CHANNEL_NOTICE_MESSAGES.host_restarted_interrupted!,
  'bot model is not enabled': CHANNEL_NOTICE_MESSAGES.bot_not_enabled!,
  'model did not provide a valid question':
    CHANNEL_NOTICE_MESSAGES.model_invalid_question!,
  'model reply contained credentials':
    CHANNEL_NOTICE_MESSAGES.model_credentials_blocked!,
  'model returned an empty reply': CHANNEL_NOTICE_MESSAGES.model_empty_reply!,
  'model endpoint rejected credentials':
    CHANNEL_NOTICE_MESSAGES.model_auth_failed!,
  'model id is unavailable': CHANNEL_NOTICE_MESSAGES.model_id_unavailable!,
  'endpoint or model not found': CHANNEL_NOTICE_MESSAGES.model_not_found!,
  'model endpoint unreachable or timed out':
    CHANNEL_NOTICE_MESSAGES.model_unreachable!,
  'model quota exceeded': CHANNEL_NOTICE_MESSAGES.model_quota_exceeded!,
  'model did not return a valid reply':
    CHANNEL_NOTICE_MESSAGES.model_invalid_reply!,
  'attachment integrity check failed':
    CHANNEL_NOTICE_MESSAGES.attachment_integrity_failed!,
  'invalid attachment digest':
    CHANNEL_NOTICE_MESSAGES.invalid_attachment_digest!,
  'attachment could not be read':
    CHANNEL_NOTICE_MESSAGES.attachment_unavailable!,
  'model reply interrupted; outcome unknown':
    CHANNEL_NOTICE_MESSAGES.reply_interrupted!,
  'message was not processed; you can resend it':
    CHANNEL_NOTICE_MESSAGES.message_not_processed!,
};

// The host writes the approval and the conversation it waits in: the Hub takes the member's answer for both. What is asked can run over
// several lines (a command often does), which the first line of it does not end: the approval id is at the end
const APPROVAL_PROMPT_RE =
  /^approval required for ([^:\n]+):\s*(.*?)\s*\[approval_id=([^\];]+)(?:;\s*conversation=([^\]]+))?\]\s*$/s;
// The steps whose call ended well come after the step it is at, and after them those whose call failed or was refused
const REPLY_STOPPED_RE =
  /^reply stopped(?:\s+at step "([^"]+)")?(?:;\s*completed:\s*(.+?))?(?:;\s*failed:\s*(.+))?$/;
// How far a request is while it runs: the host writes it in the form of the stop notice
const REPLY_PROGRESS_RE =
  /^reply in progress(?:\s+at step "([^"]+)")?(?:;\s*completed:\s*(.+?))?(?:;\s*failed:\s*(.+))?$/;

function parseApprovalPrompt(text: string):
  | {
      toolName: string;
      summary: string;
      approvalId: string;
      conversation?: string;
    }
  | undefined {
  const match = text.trim().match(APPROVAL_PROMPT_RE);
  if (!match) return undefined;
  return {
    toolName: match[1]!.trim(),
    summary: match[2]!.trim(),
    approvalId: match[3]!.trim(),
    ...(match[4] ? { conversation: match[4].trim() } : {}),
  };
}

function parseWeComApprovalReply(
  text: string,
): 'approve' | 'always' | 'reject' | undefined {
  const normalized = text
    .trim()
    .replace(/[。！!.,，\s]+$/g, '')
    .toLowerCase();
  if (
    normalized === '1' ||
    normalized === '同意' ||
    normalized === '同意本次' ||
    normalized === '本次同意' ||
    normalized === '批准' ||
    normalized === '允许' ||
    normalized === '确认' ||
    normalized === 'yes' ||
    normalized === 'y' ||
    normalized === 'approve'
  ) {
    return 'approve';
  }
  if (
    normalized === '2' ||
    normalized === '始终同意' ||
    normalized === '总是同意' ||
    normalized === '全部同意' ||
    normalized === 'always'
  ) {
    return 'always';
  }
  if (
    normalized === '3' ||
    normalized === '不同意' ||
    normalized === '拒绝' ||
    normalized === '取消' ||
    normalized === 'no' ||
    normalized === 'n' ||
    normalized === 'reject' ||
    normalized === 'deny'
  ) {
    return 'reject';
  }
  return undefined;
}

// The host's own words for where a turn is before and between its tools; a tool's own name is shown as it is
const HOST_STEP_NAMES: Record<string, string> = {
  'preparing workspace': '准备工作区',
  'running turn': '生成回答',
};
const hostStepName = (step: string): string =>
  Object.hasOwn(HOST_STEP_NAMES, step) ? HOST_STEP_NAMES[step]! : step;

export function formatChannelNotice(
  code: string | undefined,
  fallbackText: string,
): string {
  const trimmed = fallbackText.trim();
  if (code === 'approval_required') {
    const parsed = parseApprovalPrompt(trimmed);
    if (parsed) {
      return `需要审批后才能继续使用工具「${parsed.toolName}」：${approvalSummaryInChinese(parsed.toolName, parsed.summary)}\n请直接回复：\n1. 同意（本次）\n2. 始终同意（本会话）\n3. 拒绝`;
    }
    return CHANNEL_NOTICE_MESSAGES.approval_required!;
  }
  if (code === 'approval_granted') {
    const match = trimmed.match(/^approval granted for (.+)$/);
    if (match?.[1]) {
      return `已同意工具「${match[1]}」的执行。`;
    }
    return CHANNEL_NOTICE_MESSAGES.approval_granted!;
  }
  if (code === 'approval_rejected') {
    const match = trimmed.match(/^approval rejected for (.+)$/);
    if (match?.[1]) {
      return `已拒绝工具「${match[1]}」的执行。`;
    }
    return CHANNEL_NOTICE_MESSAGES.approval_rejected!;
  }
  if (code === 'reply_stopped') {
    const match = trimmed.match(REPLY_STOPPED_RE);
    if (match && (match[1] || match[2] || match[3])) {
      const parts: string[] = [];
      if (match[1]) parts.push(`停在步骤「${hostStepName(match[1])}」`);
      if (match[2]) parts.push(`已完成：${match[2]}`);
      if (match[3]) parts.push(`未成功：${match[3]}`);
      return `已停止回复（${parts.join('，')}）。`;
    }
    return CHANNEL_NOTICE_MESSAGES.reply_stopped!;
  }
  if (code === 'reply_progress') {
    const match = trimmed.match(REPLY_PROGRESS_RE);
    if (match && (match[1] || match[2] || match[3])) {
      const parts: string[] = [];
      if (match[1]) parts.push(`当前步骤「${hostStepName(match[1])}」`);
      if (match[2]) parts.push(`已完成：${match[2]}`);
      if (match[3]) parts.push(`未成功：${match[3]}`);
      return `仍在处理（${parts.join('，')}）。`;
    }
    return CHANNEL_NOTICE_MESSAGES.reply_progress!;
  }
  if (code && Object.hasOwn(CHANNEL_NOTICE_MESSAGES, code)) {
    return CHANNEL_NOTICE_MESSAGES[code]!;
  }
  if (trimmed && Object.hasOwn(LEGACY_ENGLISH_NOTICE_TEXTS, trimmed)) {
    return LEGACY_ENGLISH_NOTICE_TEXTS[trimmed]!;
  }
  if (!trimmed) return '系统提示：处理状态已更新。';
  if (/[\u4e00-\u9fff]/.test(trimmed)) return trimmed;
  return '系统提示：' + trimmed;
}

export function sanitizeLogError(
  error: unknown,
  secrets: readonly string[] = [],
  maxLength = 200,
): string {
  let text =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error ?? '');
  const uniqueSecrets = [
    ...new Set(secrets.filter((s) => typeof s === 'string' && s.length > 0)),
  ].sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    if (text.includes(secret)) {
      text = text.replaceAll(secret, '[REDACTED]');
    }
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret && text.includes(escaped)) {
      text = text.replaceAll(escaped, '[REDACTED]');
    }
  }
  text = text
    .replace(/Bearer\s+[^\s"',;}\]]+/gi, 'Bearer [REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!text) return 'inbound failed';
  return maxLength > 0 ? text.slice(0, maxLength) : text;
}

class TransientInboundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientInboundError';
  }
}

class PermanentInboundError extends Error {
  readonly status: number;
  readonly reason?: RejectionReason;
  // The registered code the Hub's refusal carried, when it carried one
  readonly code?: string;

  constructor(
    status: number,
    message: string,
    reason?: RejectionReason,
    code?: string,
  ) {
    super(message);
    this.name = 'PermanentInboundError';
    this.status = status;
    this.reason = reason;
    this.code = code;
  }
}

class StagingLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagingLimitError';
  }
}

function verifyDeliveryIntent(
  item: DeliveryItem,
  maxAttachmentBytes = MAX_ATTACHMENT_BYTES,
) {
  const intent = item.intent;
  if (!intent || typeof item.text !== 'string')
    throw new Error('delivery intent missing');
  const textSize = Buffer.byteLength(item.text, 'utf8');
  const textSha256 = textSize > 0 ? sha256Utf8(item.text) : null;
  if (intent.text_size !== textSize || intent.text_sha256 !== textSha256)
    throw new Error('text intent mismatch');
  const file = item.file ?? null;
  const fileSha256 = file ? file.sha256 : null;
  const fileSize = file ? file.size : null;
  const nameSha256 = file ? sha256Utf8(file.name) : null;
  if (
    file &&
    (typeof file.name !== 'string' ||
      !/^[0-9a-f]{64}$/.test(file.sha256) ||
      !Number.isInteger(file.size) ||
      file.size < 0 ||
      file.size > maxAttachmentBytes)
  )
    throw new Error('file declaration invalid');
  if (
    intent.file_sha256 !== fileSha256 ||
    intent.file_size !== fileSize ||
    intent.name_sha256 !== nameSha256
  )
    throw new Error('file intent mismatch');
  const combinedSize = textSize + (fileSize ?? 0);
  const combinedSha256 = sha256Utf8(
    JSON.stringify({
      file_sha256: fileSha256,
      file_size: fileSize,
      name_sha256: nameSha256,
      text_sha256: textSha256,
      text_size: textSize,
    }),
  );
  if (
    intent.size !== combinedSize ||
    intent.sha256 !== combinedSha256 ||
    item.size !== intent.size ||
    item.sha256 !== intent.sha256
  )
    throw new Error('combined intent mismatch');
}

function maxUnixSocketPathBytes(platform = process.platform): number {
  return platform === 'darwin' ? 103 : 107;
}

function parseMediaFilename(
  contentDisposition: string | null,
): string | undefined {
  if (!contentDisposition) return undefined;
  const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;\s]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      return utf8Match[1];
    }
  }
  const match = contentDisposition.match(/filename="?([^";\s]+)"?/i);
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return undefined;
}

function normalizeMediaHosts(hosts: Iterable<string>): Set<string> {
  const normalized = new Set<string>();
  for (const host of hosts) {
    const trimmed = host.trim().toLowerCase();
    if (trimmed) normalized.add(trimmed);
  }
  return normalized;
}

function resolveServeMediaHosts(
  explicit?: Iterable<string>,
): ReadonlySet<string> {
  if (explicit !== undefined) return normalizeMediaHosts(explicit);
  const envHosts = process.env.CIRCLE_WECOM_MEDIA_HOSTS;
  if (envHosts !== undefined) {
    const parsed = normalizeMediaHosts(envHosts.split(','));
    if (parsed.size > 0) return parsed;
  }
  return DEFAULT_WECOM_MEDIA_HOSTS;
}

function splitInboundText(
  text: string,
  maxChars = MAX_HUB_INBOUND_TEXT_CHARS,
): string[] {
  if (!text) return [];
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + maxChars, text.length);
    if (end < text.length) {
      const prev = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (
        prev >= 0xd800 &&
        prev <= 0xdbff &&
        next >= 0xdc00 &&
        next <= 0xdfff
      ) {
        end--;
      }
    }
    parts.push(text.slice(offset, end));
    offset = end;
  }
  return parts;
}

function splitInboundChunks(
  text: string,
  files: FileRef[],
): Array<{ text: string; files: FileRef[] }> {
  if (
    text.length <= MAX_HUB_INBOUND_TEXT_CHARS &&
    files.length <= MAX_HUB_INBOUND_FILES
  ) {
    return [{ text, files }];
  }
  const textChunks = splitInboundText(text);
  const fileChunks: FileRef[][] = [];
  for (let i = 0; i < files.length; i += MAX_HUB_INBOUND_FILES) {
    fileChunks.push(files.slice(i, i + MAX_HUB_INBOUND_FILES));
  }
  const rawCount = Math.max(textChunks.length, fileChunks.length);
  const chunks: Array<{ text: string; files: FileRef[] }> = [];
  for (let i = 0; i < rawCount; i++) {
    const chunkText = textChunks[i] ?? '';
    const chunkFiles = fileChunks[i] ?? [];
    if (!chunkText.trim() && chunkFiles.length === 0) continue;
    chunks.push({ text: chunkText, files: chunkFiles });
  }
  return chunks.length > 0 ? chunks : [{ text, files }];
}

// The six digits of a message that is nothing else (what the console shows a member to bind his account), or undefined
function bindCodeOf(text: string): string | undefined {
  const trimmed = text.trim();
  return BIND_CODE_RE.test(trimmed) ? trimmed : undefined;
}

function splitChunkPlatformId(
  request: string,
  idx: number,
  total: number,
): string {
  if (total <= 1) return request;
  const suffix = ':' + idx;
  if (request.length + suffix.length <= 256) return request + suffix;
  return createHash('sha256').update(request).digest('hex') + suffix;
}

type RejectionReason =
  | number
  | 'text_too_long'
  | 'too_many_files'
  | 'insecure_media_url'
  | 'staging_limit'
  | 'staging_expired'
  | 'channel_disabled'
  | 'approval_stale'
  | 'bind_rejected'
  | 'bind_conflict';

export interface ServeChannelOptions {
  mediaHosts?: Iterable<string>;
  create?: (channel: Channel) => WSClient;
  fetcher?: typeof fetch;
  now?: () => number;
  maxAttachmentBytes?: number;
  maxStagingBytes?: number;
  maxStagingFiles?: number;
  maxSenderStagingBytes?: number;
  maxStagingAgeMs?: number;
  transferStallTimeoutMs?: number;
}

export interface ChannelSessionOptions {
  maxStagingBytes?: number;
  maxStagingFiles?: number;
  maxSenderStagingBytes?: number;
  maxStagingAgeMs?: number;
  transferStallTimeoutMs?: number;
}

export class ChannelSession {
  readonly db: DatabaseSync;
  private readonly directory: string;
  private readonly stagingDir: string;
  private current?: {
    id: string;
    scope: string;
    channel: Channel;
    // Absent when the Hub has no self-built application: the sender is then the bot's own id of him, as it came
    app?: WeComApplication;
    client: WSClient;
    ready: boolean;
  };
  private busy = false;
  private flushing?: Promise<void>;
  private downloads = new Set<Promise<void>>();
  private activeDownloadCount = 0;
  private downloadQueue: Array<() => void> = [];
  private inFlightDownloads = new Map<
    symbol,
    { scope: string; sender: string; bytes: number }
  >();
  private inFlightStaged = new Map<
    symbol,
    { scope: string; sender: string; sha256: string; size: number }
  >();
  private rejectionNoticeAt = new Map<string, number>();
  private retryWarnAt = new Map<string, number>();
  readonly now: () => number;
  private timer: NodeJS.Timeout;
  private boundApp?: { id: string; value: WeComApplication };
  readonly create: (channel: Channel) => WSClient;
  readonly fetcher: typeof fetch;
  private readonly baseMediaHosts: ReadonlySet<string>;
  private allowedMediaHosts: Set<string>;
  readonly maxAttachmentBytes: number;
  readonly maxStagingBytes: number;
  readonly maxStagingFiles: number;
  readonly maxSenderStagingBytes: number;
  readonly maxStagingAgeMs: number;
  readonly transferStallTimeoutMs: number;
  private readonly beforeStagingRename?: (
    tempPath: string,
  ) => Promise<void> | void;

  get mediaHosts(): ReadonlySet<string> {
    return this.allowedMediaHosts;
  }

  constructor(
    directory: string,
    create = (c: Channel) =>
      new WSClient({
        botId: c.bot,
        secret: c.secret,
        maxAuthFailureAttempts: 0,
        logger: quiet,
      }),
    fetcher = fetch,
    now = Date.now,
    mediaHosts: ReadonlySet<string> = DEFAULT_WECOM_MEDIA_HOSTS,
    maxAttachmentBytes = MAX_ATTACHMENT_BYTES,
    beforeStagingRename?: (tempPath: string) => Promise<void> | void,
    options?: ChannelSessionOptions,
  ) {
    this.directory = directory;
    this.stagingDir = join(directory, 'staging');
    this.create = create;
    this.fetcher = fetcher;
    this.now = now;
    this.baseMediaHosts = normalizeMediaHosts(mediaHosts);
    this.allowedMediaHosts = new Set(this.baseMediaHosts);
    this.maxAttachmentBytes = maxAttachmentBytes;
    this.maxStagingBytes =
      options?.maxStagingBytes ?? DEFAULT_MAX_STAGING_BYTES;
    this.maxStagingFiles =
      options?.maxStagingFiles ?? DEFAULT_MAX_STAGING_FILES;
    this.maxSenderStagingBytes =
      options?.maxSenderStagingBytes ?? DEFAULT_MAX_SENDER_STAGING_BYTES;
    this.maxStagingAgeMs =
      options?.maxStagingAgeMs ?? DEFAULT_MAX_STAGING_AGE_MS;
    this.transferStallTimeoutMs =
      options?.transferStallTimeoutMs ?? DEFAULT_TRANSFER_STALL_TIMEOUT_MS;
    this.beforeStagingRename = beforeStagingRename;
    this.db = new DatabaseSync(join(directory, 'channel.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS batch(seq INTEGER PRIMARY KEY, scope TEXT NOT NULL,request TEXT NOT NULL,sender TEXT NOT NULL,state TEXT NOT NULL,due INTEGER NOT NULL,created_at INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,transient_attempts INTEGER NOT NULL DEFAULT 0,sent_chunks INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,error TEXT,UNIQUE(scope,request));
      CREATE TABLE IF NOT EXISTS part(seq INTEGER PRIMARY KEY,scope TEXT NOT NULL,platform_id TEXT NOT NULL,batch INTEGER NOT NULL,body TEXT NOT NULL,files TEXT,UNIQUE(scope,platform_id));
      CREATE TABLE IF NOT EXISTS peer(scope TEXT NOT NULL,subject TEXT NOT NULL,sender TEXT NOT NULL,PRIMARY KEY(scope,subject));
      CREATE TABLE IF NOT EXISTS pending_approval(scope TEXT NOT NULL,sender TEXT NOT NULL,approval_id TEXT NOT NULL,tool_name TEXT NOT NULL DEFAULT '',conversation TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(scope,sender));
    `);
    const approvalColumns = new Set(
      (
        this.db.prepare('PRAGMA table_info(pending_approval)').all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!approvalColumns.has('conversation'))
      this.db.exec('ALTER TABLE pending_approval ADD COLUMN conversation TEXT');
    const batchColumns = new Set(
      (
        this.db.prepare('PRAGMA table_info(batch)').all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!batchColumns.has('created_at'))
      this.db.exec(
        'ALTER TABLE batch ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0',
      );
    if (!batchColumns.has('attempts'))
      this.db.exec(
        'ALTER TABLE batch ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0',
      );
    if (!batchColumns.has('transient_attempts'))
      this.db.exec(
        'ALTER TABLE batch ADD COLUMN transient_attempts INTEGER NOT NULL DEFAULT 0',
      );
    if (!batchColumns.has('sent_chunks'))
      this.db.exec(
        'ALTER TABLE batch ADD COLUMN sent_chunks INTEGER NOT NULL DEFAULT 0',
      );
    if (!batchColumns.has('next_at'))
      this.db.exec(
        'ALTER TABLE batch ADD COLUMN next_at INTEGER NOT NULL DEFAULT 0',
      );
    if (!batchColumns.has('error'))
      this.db.exec('ALTER TABLE batch ADD COLUMN error TEXT');
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_batch_scope_state_created ON batch(scope, state, created_at);',
    );
    this.db
      .prepare("UPDATE part SET files='[]',body=body||? WHERE files IS NULL")
      .run('（附件接收中断，请重新上传）');
    this.sweepStagingSync();
    this.timer = setInterval(() => void this.flush(), 1000);
    this.timer.unref();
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

  application(identity: Identity) {
    const id = digest([identity.tenant, identity.application, identity.secret]);
    if (this.boundApp?.id !== id)
      this.boundApp = {
        id,
        value: new WeComApplication(identity, this.fetcher),
      };
    return this.boundApp.value;
  }

  configure(
    channel: Channel,
    identity?: Identity,
    mediaHosts?: Iterable<string>,
  ) {
    this.allowedMediaHosts =
      mediaHosts !== undefined
        ? normalizeMediaHosts(mediaHosts)
        : new Set(this.baseMediaHosts);
    const id = digest([channel, identity]);
    if (this.current?.id === id) return;
    this.disconnect();
    const client = this.create(channel);
    const runtime = (this.current = {
      id,
      // Rows of an application are kept under [tenant, bot], rows of raw sender ids under [bot]: arrays of two lengths never serialize
      // alike, so one kind of row is never read as the other's
      scope: digest(identity ? [identity.tenant, channel.bot] : [channel.bot]),
      channel,
      app: identity ? this.application(identity) : undefined,
      client,
      ready: false,
    } as NonNullable<typeof this.current>);
    client.on('authenticated', () => {
      runtime.ready = true;
    });
    client.on('disconnected', () => {
      runtime.ready = false;
    });
    client.on('error', () => {});
    client.on('message', (frame) => {
      if (this.current !== runtime) return;
      const parsed = inspectPrivateInput(frame as Frame, channel.bot);
      if (!parsed.ok) {
        if (parsed.reason !== 'ignored' && parsed.platformId && parsed.sender) {
          console.warn('[wecom] inbound frame rejected:', {
            platformId: parsed.platformId,
            sender: parsed.sender,
            reason: parsed.reason,
          });
          void this.notifyRejectedSender(runtime, parsed.sender, parsed.reason);
        }
        return;
      }
      this.enqueueInbound(runtime, parsed.value);
    });
    client.connect();
  }

  private enqueueInbound(
    runtime: NonNullable<typeof this.current>,
    input: NonNullable<ReturnType<typeof privateInput>>,
  ) {
    if (
      this.db
        .prepare('SELECT 1 FROM part WHERE scope=? AND platform_id=?')
        .get(runtime.scope, input.platformId)
    )
      return;
    const now = this.now();
    const open = this.db
      .prepare(
        "SELECT seq FROM batch WHERE scope=? AND sender=? AND state='open' AND due>=? ORDER BY seq DESC LIMIT 1",
      )
      .get(runtime.scope, input.sender, now);
    this.tx(() => {
      const batch =
        open?.seq ??
        this.db
          .prepare(
            "INSERT INTO batch(scope,request,sender,state,due,created_at) VALUES(?,?,?,'open',?,?)",
          )
          .run(runtime.scope, input.platformId, input.sender, now, now)
          .lastInsertRowid;
      this.db
        .prepare(
          'INSERT INTO part(scope,platform_id,batch,body,files) VALUES(?,?,?,?,?)',
        )
        .run(
          runtime.scope,
          input.platformId,
          batch,
          input.text,
          input.media.length ? null : '[]',
        );
      if (input.media.length)
        this.db
          .prepare('UPDATE batch SET due=? WHERE seq=?')
          .run(now + 3000, batch);
    });
    if (!input.media.length) return;
    const pull = this.withDownloadSlot(() =>
      this.downloadMedia(runtime, input),
    );
    this.downloads.add(pull);
    void pull.finally(() => this.downloads.delete(pull));
  }

  private async withDownloadSlot(task: () => Promise<void>): Promise<void> {
    if (this.activeDownloadCount >= MAX_CONCURRENT_DOWNLOADS) {
      await new Promise<void>((resolve) => {
        this.downloadQueue.push(resolve);
      });
    } else {
      this.activeDownloadCount++;
    }
    try {
      await task();
    } finally {
      const next = this.downloadQueue.shift();
      if (next) {
        next();
      } else {
        this.activeDownloadCount--;
      }
    }
  }

  private retainActiveStaging(
    scope: string,
    sender: string,
    sha256: string,
    size: number,
  ): symbol {
    const token = Symbol('staged');
    this.inFlightStaged.set(token, { scope, sender, sha256, size });
    return token;
  }

  private releaseActiveStaging(token: symbol) {
    this.inFlightStaged.delete(token);
  }

  private getActiveStagingUsage(scope: string, sender: string) {
    const globalBySha = new Map<string, number>();
    let senderBytes = 0;
    const rows = this.db
      .prepare(
        "SELECT b.scope, b.sender, p.files FROM part p JOIN batch b ON b.seq=p.batch WHERE b.state IN ('open','pending','sending') AND p.files IS NOT NULL AND p.files<>'[]'",
      )
      .all() as Array<{ scope: string; sender: string; files: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.files) as Array<{
          sha256?: unknown;
          size?: unknown;
        }>;
        if (!Array.isArray(parsed)) continue;
        for (const file of parsed) {
          if (
            typeof file?.sha256 === 'string' &&
            /^[0-9a-f]{64}$/.test(file.sha256)
          ) {
            const size =
              typeof file.size === 'number' &&
              Number.isFinite(file.size) &&
              file.size >= 0
                ? file.size
                : 0;
            globalBySha.set(
              file.sha256,
              Math.max(globalBySha.get(file.sha256) ?? 0, size),
            );
            if (row.scope === scope && row.sender === sender) {
              senderBytes += size;
            }
          }
        }
      } catch {
        // Ignore malformed legacy rows when collecting active staging usage.
      }
    }
    for (const staged of this.inFlightStaged.values()) {
      globalBySha.set(
        staged.sha256,
        Math.max(globalBySha.get(staged.sha256) ?? 0, staged.size),
      );
      if (staged.scope === scope && staged.sender === sender) {
        senderBytes += staged.size;
      }
    }
    let globalBytes = 0;
    for (const size of globalBySha.values()) {
      globalBytes += size;
    }
    let globalFiles = globalBySha.size;
    for (const active of this.inFlightDownloads.values()) {
      globalBytes += active.bytes;
      globalFiles += 1;
      if (active.scope === scope && active.sender === sender) {
        senderBytes += active.bytes;
      }
    }
    return { globalBySha, globalBytes, globalFiles, senderBytes };
  }

  private referencedStagingShas(): Set<string> {
    const refs = new Set<string>();
    for (const staged of this.inFlightStaged.values()) {
      refs.add(staged.sha256);
    }
    const rows = this.db
      .prepare(
        "SELECT p.files FROM part p JOIN batch b ON b.seq=p.batch WHERE b.state IN ('open','pending','sending') AND p.files IS NOT NULL AND p.files<>'[]'",
      )
      .all() as Array<{ files: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.files) as Array<{ sha256?: unknown }>;
        if (!Array.isArray(parsed)) continue;
        for (const file of parsed) {
          if (
            typeof file?.sha256 === 'string' &&
            /^[0-9a-f]{64}$/.test(file.sha256)
          ) {
            refs.add(file.sha256);
          }
        }
      } catch {
        // Ignore malformed legacy rows when collecting active digests.
      }
    }
    return refs;
  }

  private sweepStagingSync() {
    if (!existsSync(this.stagingDir)) return;
    const keep = this.referencedStagingShas();
    for (const entry of readdirSync(this.stagingDir)) {
      if (!keep.has(entry)) {
        rmSync(join(this.stagingDir, entry), { recursive: true, force: true });
      }
    }
  }

  private async sweepStaging() {
    let entries: string[];
    try {
      entries = await readdir(this.stagingDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const keep = this.referencedStagingShas();
    const now = this.now();
    for (const entry of entries) {
      if (keep.has(entry)) continue;
      const entryPath = join(this.stagingDir, entry);
      if (entry.endsWith('.part')) {
        const st = await lstat(entryPath).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          },
        );
        if (!st || now - st.mtimeMs < STAGING_PART_MAX_AGE_MS) continue;
      }
      await rm(entryPath, {
        recursive: true,
        force: true,
      });
    }
  }

  private async persistStagingFile(sha256: string, buffer: Buffer) {
    if (!/^[0-9a-f]{64}$/.test(sha256))
      throw new Error('invalid staging digest');
    await mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
    await chmod(this.stagingDir, 0o700);
    const temp = join(this.stagingDir, `${sha256}.${randomUUID()}.part`);
    const target = join(this.stagingDir, sha256);
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(temp, 'wx', 0o600);
      await handle.writeFile(buffer);
      await handle.chmod(0o600);
      await handle.close();
      handle = null;
      await this.beforeStagingRename?.(temp);
      await rename(temp, target);
    } finally {
      if (handle) await handle.close().catch(() => {});
      await rm(temp, { force: true }).catch(() => {});
    }
  }

  private async downloadEncryptedMedia(
    runtime: NonNullable<typeof this.current>,
    media: Media,
    maxQuotaBytes?: number,
    onProgress?: (bytes: number) => void,
  ): Promise<{ buffer: Buffer; filename?: string }> {
    if (!URL.canParse(media.url)) throw new Error('invalid media url');
    const url = new URL(media.url);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      !this.mediaHosts.has(url.hostname.toLowerCase())
    )
      throw new Error('media host not allowed');
    const limitByQuota =
      maxQuotaBytes !== undefined && maxQuotaBytes < this.maxAttachmentBytes;
    const effectiveMaxBytes = limitByQuota
      ? maxQuotaBytes
      : this.maxAttachmentBytes;
    const rejectTooLarge = (): never => {
      if (limitByQuota) {
        throw new StagingLimitError('staging limit exceeded');
      }
      throw new Error('attachment too large');
    };
    const maxWireBytes = media.aeskey
      ? effectiveMaxBytes + WECOM_AES_PADDING_BYTES
      : effectiveMaxBytes;
    const controller = new AbortController();
    const response = await this.fetcher(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('media download failed');
    }
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declared = Number(contentLengthHeader);
      if (
        !Number.isFinite(declared) ||
        declared < 0 ||
        declared > maxWireBytes
      ) {
        await response.body?.cancel();
        controller.abort();
        rejectTooLarge();
      }
    }
    const filename = parseMediaFilename(
      response.headers.get('content-disposition'),
    );
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          if (runtime !== this.current) {
            await reader.cancel().catch(() => {});
            controller.abort();
            throw new Error('channel changed');
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          total += value.byteLength;
          if (total > maxWireBytes) {
            await reader.cancel().catch(() => {});
            controller.abort();
            rejectTooLarge();
          }
          chunks.push(value);
          onProgress?.(Math.min(effectiveMaxBytes, total));
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        controller.abort();
        throw error;
      }
    }
    const raw = Buffer.concat(chunks, total);
    chunks.length = 0;
    const buffer = media.aeskey ? decryptFile(raw, media.aeskey) : raw;
    if (buffer.length > effectiveMaxBytes) rejectTooLarge();
    return { buffer, filename };
  }

  private async downloadMedia(
    runtime: NonNullable<typeof this.current>,
    input: NonNullable<ReturnType<typeof privateInput>>,
  ) {
    const retainedTokens: symbol[] = [];
    let activeDownloadToken: symbol | undefined;
    try {
      if (runtime !== this.current) {
        throw new PermanentInboundError(0, 'channel changed');
      }
      let authorizedSubject: string | undefined;
      try {
        const subject = await this.subjectOf(runtime, input.sender);
        const allowed = await this.post(runtime, {
          action: 'authorize',
          subject,
        });
        await allowed.body?.cancel();
        if (!allowed.ok) {
          if (this.isTransientStatus(allowed.status)) {
            throw new TransientInboundError(
              'hub authorize status ' + allowed.status,
            );
          }
          throw new PermanentInboundError(
            allowed.status,
            'hub authorize status ' + allowed.status,
          );
        }
        authorizedSubject = subject;
      } catch (error) {
        if (error instanceof PermanentInboundError) throw error;
        if (!this.isTransientInboundError(error)) {
          throw new PermanentInboundError(
            0,
            sanitizeLogError(error, this.runtimeSecrets(runtime)),
          );
        }
        // Preserve download/local staging across transient identity or Hub outages (F2).
      }

      const files: FileRef[] = [];
      for (const media of input.media) {
        if (runtime !== this.current) throw new Error('channel changed');
        const preUsage = this.getActiveStagingUsage(
          runtime.scope,
          input.sender,
        );
        const remainingGlobalBytes =
          this.maxStagingBytes - preUsage.globalBytes;
        const remainingGlobalFiles =
          this.maxStagingFiles - preUsage.globalFiles;
        const remainingSenderBytes =
          this.maxSenderStagingBytes - preUsage.senderBytes;
        if (
          remainingGlobalFiles <= 0 ||
          remainingGlobalBytes <= 0 ||
          remainingSenderBytes <= 0
        ) {
          throw new StagingLimitError('staging limit exceeded');
        }
        const remainingQuotaBytes = Math.min(
          remainingGlobalBytes,
          remainingSenderBytes,
        );
        const downloadToken = Symbol('download');
        const downloadEntry = {
          scope: runtime.scope,
          sender: input.sender,
          bytes: 0,
        };
        this.inFlightDownloads.set(downloadToken, downloadEntry);
        activeDownloadToken = downloadToken;
        let buffer: Buffer;
        let filename: string | undefined;
        try {
          const downloaded = await this.downloadEncryptedMedia(
            runtime,
            media,
            remainingQuotaBytes,
            (bytesSoFar) => {
              downloadEntry.bytes = Math.max(downloadEntry.bytes, bytesSoFar);
            },
          );
          buffer = downloaded.buffer;
          filename = downloaded.filename;
        } finally {
          this.inFlightDownloads.delete(downloadToken);
          if (activeDownloadToken === downloadToken) {
            activeDownloadToken = undefined;
          }
        }
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        const name = safeAttachmentName(filename);
        const postUsage = this.getActiveStagingUsage(
          runtime.scope,
          input.sender,
        );
        const isNewGlobalSha = !postUsage.globalBySha.has(sha256);
        const extraGlobalFiles = isNewGlobalSha ? 1 : 0;
        const extraGlobalBytes = isNewGlobalSha ? buffer.length : 0;
        if (
          postUsage.globalFiles + extraGlobalFiles > this.maxStagingFiles ||
          postUsage.globalBytes + extraGlobalBytes > this.maxStagingBytes ||
          postUsage.senderBytes + buffer.length > this.maxSenderStagingBytes
        ) {
          throw new StagingLimitError('staging limit exceeded');
        }
        const retainedToken = this.retainActiveStaging(
          runtime.scope,
          input.sender,
          sha256,
          buffer.length,
        );
        retainedTokens.push(retainedToken);
        await this.persistStagingFile(sha256, buffer);
        files.push({ name, sha256, size: buffer.length });
      }
      if (authorizedSubject !== undefined) {
        try {
          const uploaded = new Set<string>();
          for (const ref of files) {
            if (uploaded.has(ref.sha256)) continue;
            uploaded.add(ref.sha256);
            if (runtime !== this.current) {
              throw new TransientInboundError('channel changed');
            }
            const bytes = await readFile(join(this.stagingDir, ref.sha256));
            const response = await this.transfer(
              runtime,
              authorizedSubject,
              ref.sha256,
              bytes,
            );
            if (!response.ok) {
              await response.body?.cancel();
              if (this.isTransientStatus(response.status)) {
                throw new TransientInboundError(
                  'hub staging upload status ' + response.status,
                );
              }
              throw new PermanentInboundError(
                response.status,
                'hub staging upload status ' + response.status,
              );
            }
            let receipt: { sha256?: unknown; size?: unknown };
            try {
              receipt = (await response.json()) as {
                sha256?: unknown;
                size?: unknown;
              };
            } catch {
              throw new PermanentInboundError(400, 'file integrity');
            }
            if (receipt.sha256 !== ref.sha256 || receipt.size !== ref.size) {
              throw new PermanentInboundError(400, 'file integrity');
            }
          }
        } catch (error) {
          if (error instanceof PermanentInboundError) throw error;
          // Preserve locally staged bytes and part.files across transient Hub outages.
        }
      }
      this.db
        .prepare('UPDATE part SET files=? WHERE scope=? AND platform_id=?')
        .run(JSON.stringify(files), runtime.scope, input.platformId);
    } catch (error) {
      if (activeDownloadToken !== undefined) {
        this.inFlightDownloads.delete(activeDownloadToken);
        activeDownloadToken = undefined;
      }
      while (retainedTokens.length > 0) {
        this.releaseActiveStaging(retainedTokens.pop()!);
      }
      await this.sweepStaging().catch(() => {});
      if (error instanceof StagingLimitError) {
        await this.notifyRejectedSender(runtime, input.sender, 'staging_limit');
      }
      this.db
        .prepare(
          "UPDATE part SET files='[]',body=body||? WHERE scope=? AND platform_id=?",
        )
        .run('（附件未接收，请重新上传）', runtime.scope, input.platformId);
    } finally {
      if (activeDownloadToken !== undefined) {
        this.inFlightDownloads.delete(activeDownloadToken);
      }
      while (retainedTokens.length > 0) {
        this.releaseActiveStaging(retainedTokens.pop()!);
      }
    }
  }

  disconnect() {
    const current = this.current;
    this.current = undefined;
    current?.client.disconnect();
  }

  private post(run: { channel: Channel }, body: unknown) {
    if (run !== this.current) throw new Error('通道已更改');
    return postHub(this.fetcher, run.channel, body);
  }

  private transfer(
    run: { channel: Channel },
    subject: string,
    sha: string,
    buffer?: Buffer,
    receipt?: string,
  ) {
    if (run !== this.current) throw new Error('文件不可用');
    return transferHubFile(
      this.fetcher,
      run.channel,
      subject,
      sha,
      buffer,
      receipt,
      { stallTimeoutMs: this.transferStallTimeoutMs },
    );
  }

  private getFile(
    run: { channel: Channel },
    sha256: string,
    subject: string,
    receipt: string,
  ) {
    if (run !== this.current) throw new Error('文件不可用');
    return getFile(this.fetcher, run.channel, sha256, subject, receipt, {
      stallTimeoutMs: this.transferStallTimeoutMs,
    });
  }

  // The enterprise's userid of the person a sender id stands for when the Hub has an application to ask; without one the id is the subject
  private async subjectOf(
    run: NonNullable<typeof this.current>,
    sender: string,
  ): Promise<string> {
    return run.app ? run.app.fromBot(sender) : sender;
  }

  private runtimeSecrets(run: NonNullable<typeof this.current>): string[] {
    return [run.channel.token, run.channel.secret, run.app?.app.secret].filter(
      (s): s is string =>
        typeof s === 'string' && (s.length >= 4 || /[\r\n\s]/.test(s)),
    );
  }

  private isTransientStatus(status: number): boolean {
    return status === 401 || status === 408 || status === 429 || status >= 500;
  }

  private isTransientInboundError(error: unknown): boolean {
    if (error instanceof TransientInboundError) return true;
    if (error instanceof PermanentInboundError) return false;
    if (error instanceof WeComApiError) {
      return TRANSIENT_WECOM_ERRCODES.has(error.errcode);
    }
    if (error instanceof WeComHttpError) {
      return (
        error.status === 408 || error.status === 429 || error.status >= 500
      );
    }
    if (!(error instanceof Error)) return false;
    if (error.message === '企业应用尚未通过认证' && error.cause !== undefined) {
      return this.isTransientInboundError(error.cause);
    }
    return (
      error.name === 'AbortError' ||
      error.name === 'TimeoutError' ||
      error instanceof TypeError ||
      'code' in error
    );
  }

  private async putStagingFiles(
    run: NonNullable<typeof this.current>,
    subject: string,
    files: FileRef[],
  ): Promise<void> {
    const seen = new Set<string>();
    for (const file of files) {
      if (seen.has(file.sha256)) continue;
      seen.add(file.sha256);
      if (!/^[0-9a-f]{64}$/.test(file.sha256)) {
        throw new PermanentInboundError(400, 'invalid attachment digest');
      }
      let bytes: Buffer;
      try {
        bytes = await readFile(join(this.stagingDir, file.sha256));
      } catch {
        throw new PermanentInboundError(400, 'local staging file missing');
      }
      if (
        bytes.length !== file.size ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      ) {
        throw new PermanentInboundError(400, 'local staging integrity failed');
      }
      const response = await this.transfer(run, subject, file.sha256, bytes);
      if (!response.ok) {
        await response.body?.cancel();
        if (this.isTransientStatus(response.status)) {
          throw new TransientInboundError(
            'hub staging upload status ' + response.status,
          );
        }
        throw new PermanentInboundError(
          response.status,
          'hub staging upload status ' + response.status,
        );
      }
      let receipt: { sha256?: unknown; size?: unknown };
      try {
        receipt = (await response.json()) as {
          sha256?: unknown;
          size?: unknown;
        };
      } catch {
        throw new PermanentInboundError(400, 'file integrity');
      }
      if (receipt.sha256 !== file.sha256 || receipt.size !== bytes.length) {
        throw new PermanentInboundError(400, 'file integrity');
      }
    }
  }

  private async rejectionErrorForResponse(
    response: Response,
    prefix: string,
  ): Promise<PermanentInboundError> {
    let reason: RejectionReason = response.status;
    let code: string | undefined;
    if (response.status === 403) {
      try {
        const raw = await response.text();
        if (raw) {
          const data = JSON.parse(raw) as {
            code?: unknown;
            error?: unknown;
          };
          if (typeof data?.code === 'string') code = data.code;
          if (
            data?.code === 'CHANNEL_DISABLED' ||
            data?.error === 'channel_disabled'
          ) {
            reason = 'channel_disabled';
          }
        }
      } catch {
        /* Preserve standard 403 reason when body is empty or non-JSON. */
      }
    } else {
      await response.body?.cancel();
    }
    return new PermanentInboundError(
      response.status,
      prefix + response.status,
      reason,
      code,
    );
  }

  private rejectionContent(reason: RejectionReason): {
    key: string;
    content: string;
    // Sent each time it comes, not once in a while: the answer to a code the member typed
    everyTime?: true;
  } {
    if (reason === 'text_too_long') {
      return {
        key: 'text_too_long',
        content:
          '消息未送达：单条文本长度超出 16000 字上限，请分段后重新发送。',
      };
    }
    if (reason === 'too_many_files') {
      return {
        key: 'too_many_files',
        content: '消息未送达：单条消息附件数量超出 8 个上限，请分批发送。',
      };
    }
    if (reason === 'insecure_media_url') {
      return {
        key: 'insecure_media_url',
        content: '消息未送达：附件下载地址无效或未使用 HTTPS，未予接收。',
      };
    }
    if (reason === 'staging_limit') {
      return {
        key: 'staging_limit',
        content: '附件未接收：暂存数量或容量已达上限，请稍后重试或联系管理员。',
      };
    }
    if (reason === 'staging_expired') {
      return {
        key: 'staging_expired',
        content: '附件未送达：暂存超过保留时间已自动清理，请重新发送。',
      };
    }
    if (reason === 'channel_disabled') {
      return {
        key: 'channel_disabled',
        content: '消息未送达：企业微信通道当前未启用，请联系管理员开启。',
      };
    }
    if (reason === 'approval_stale') {
      return {
        key: 'approval_stale',
        content: '该审批请求已失效或已完成处理，请直接发送新消息。',
      };
    }
    if (reason === 'bind_rejected') {
      return {
        key: 'bind_rejected',
        everyTime: true,
        content:
          '绑定未完成：绑定码不对或已过期。请在控制台重新获取；10 分钟内错满 5 次的，要过 10 分钟再发。',
      };
    }
    if (reason === 'bind_conflict') {
      return {
        key: 'bind_conflict',
        everyTime: true,
        content:
          '绑定未完成：这个企业微信账号已绑定别的控制台账户，或这个控制台账户已绑定别的企业微信账号。',
      };
    }
    if (reason === 403) {
      return {
        key: '403',
        content:
          '消息未送达：这个企业微信账号还没有绑定控制台账户，或绑定的账户已停用。请在控制台「设置 › 个人设置 › 企业微信」获取 6 位绑定码，发到这里。',
      };
    }
    if (reason === 413) {
      return {
        key: '413',
        content: '消息未送达：附件数量、大小或存储配额超出限制，请精简后重试。',
      };
    }
    if (reason === 0) {
      return {
        key: '0',
        content:
          '消息未送达：暂无法核对您的企业成员身份，请稍后重试或联系管理员。',
      };
    }
    return {
      key: 'invalid',
      content: '消息未送达：请求内容或附件校验未通过，请检查后重新发送。',
    };
  }

  private recordRejectionNotice(limitKey: string, now: number) {
    if (this.rejectionNoticeAt.size >= 256) {
      for (const [k, ts] of this.rejectionNoticeAt) {
        if (now - ts >= REJECTION_NOTICE_WINDOW_MS) {
          this.rejectionNoticeAt.delete(k);
        }
      }
    }
    this.rejectionNoticeAt.set(limitKey, now);
  }

  private clearRetryWarnings(seq: number) {
    const prefix = `${seq}\0`;
    for (const key of this.retryWarnAt.keys()) {
      if (key.startsWith(prefix)) {
        this.retryWarnAt.delete(key);
      }
    }
  }

  private shouldLogRetryWarning(
    seq: number,
    reason: string,
    now: number,
  ): boolean {
    const key = `${seq}\0${reason}`;
    const last = this.retryWarnAt.get(key);
    if (last !== undefined && now - last < REJECTION_NOTICE_WINDOW_MS) {
      return false;
    }
    for (const [k, ts] of this.retryWarnAt) {
      if (now - ts >= REJECTION_NOTICE_WINDOW_MS) {
        this.retryWarnAt.delete(k);
      }
    }
    this.retryWarnAt.set(key, now);
    return true;
  }

  private async notifyRejectedSender(
    run: NonNullable<typeof this.current>,
    sender: string,
    reason: RejectionReason,
  ): Promise<void> {
    const { key, content, everyTime } = this.rejectionContent(reason);
    await this.sendNotice(run, sender, key, content, { limited: !everyTime });
  }

  // A notice to a member's account. A limited one goes once in REJECTION_NOTICE_WINDOW_MS for each (sender, key); the answers to a
  // code the member typed are not repeats of one another, and each is sent.
  private async sendNotice(
    run: NonNullable<typeof this.current>,
    sender: string,
    key: string,
    content: string,
    { limited = true, label = 'rejection notice' } = {},
  ): Promise<void> {
    const now = this.now();
    const limitKey = `${run.scope}\0${sender}\0${key}`;
    if (limited) {
      const lastSentAt = this.rejectionNoticeAt.get(limitKey);
      if (
        lastSentAt !== undefined &&
        now - lastSentAt < REJECTION_NOTICE_WINDOW_MS
      ) {
        return;
      }
    }
    if (!run.ready || typeof run.client.sendMessage !== 'function') {
      console.warn(`[wecom] ${label} failed:`, {
        sender,
        reason: key,
        error: 'channel not ready',
      });
      return;
    }
    if (limited) this.recordRejectionNotice(limitKey, now);
    try {
      const result = await run.client.sendMessage(sender, {
        msgtype: 'markdown',
        markdown: { content },
      });
      if (typeof result?.errcode === 'number' && result.errcode !== 0) {
        if (limited && this.rejectionNoticeAt.get(limitKey) === now) {
          this.rejectionNoticeAt.delete(limitKey);
        }
        console.warn(`[wecom] ${label} failed:`, {
          sender,
          reason: key,
          errcode: result.errcode,
          error: sanitizeLogError(
            result.errmsg ?? 'sendMessage failed',
            this.runtimeSecrets(run),
          ),
        });
        return;
      }
    } catch (error) {
      if (limited && this.rejectionNoticeAt.get(limitKey) === now) {
        this.rejectionNoticeAt.delete(limitKey);
      }
      console.warn(`[wecom] ${label} failed:`, {
        sender,
        reason: key,
        error: sanitizeLogError(error, this.runtimeSecrets(run)),
      });
    }
  }

  private async flushInbound(run: NonNullable<typeof this.current>) {
    const expireNow = this.now();
    const expiredBatches = this.db
      .prepare(
        `SELECT DISTINCT b.seq, b.sender
         FROM batch b
         JOIN part p ON p.batch=b.seq
         WHERE b.scope=?
           AND b.state IN ('open','pending','sending')
           AND b.created_at>0
           AND ? - b.created_at >= ?
           AND p.files IS NOT NULL
           AND p.files<>'[]'
           AND NOT EXISTS(SELECT 1 FROM part pending_p WHERE pending_p.batch=b.seq AND pending_p.files IS NULL)
         ORDER BY b.seq`,
      )
      .all(run.scope, expireNow, this.maxStagingAgeMs) as Array<{
      seq: number;
      sender: string;
    }>;
    let clearedExpired = false;
    for (const expired of expiredBatches) {
      if (run !== this.current) break;
      const parts = this.db
        .prepare('SELECT body FROM part WHERE batch=? ORDER BY seq')
        .all(expired.seq) as Array<{ body: string }>;
      const hasText = parts.some((p) => p.body.trim().length > 0);
      this.tx(() => {
        if (!hasText) {
          this.db
            .prepare("UPDATE part SET files='[]' WHERE batch=?")
            .run(expired.seq);
          this.db
            .prepare(
              "UPDATE batch SET state='failed',next_at=0,error='staging retention expired' WHERE seq=?",
            )
            .run(expired.seq);
        } else {
          this.db
            .prepare(
              "UPDATE part SET files='[]',body=body||? WHERE batch=? AND files IS NOT NULL AND files<>'[]'",
            )
            .run('（附件暂存超时未送达，请重新上传）', expired.seq);
          this.db
            .prepare("UPDATE part SET files='[]' WHERE batch=?")
            .run(expired.seq);
        }
      });
      if (!hasText) {
        this.clearRetryWarnings(expired.seq);
      }
      clearedExpired = true;
      await this.notifyRejectedSender(run, expired.sender, 'staging_expired');
    }
    if (clearedExpired) {
      await this.sweepStaging();
    }

    const deferredSenders = new Set<string>();
    while (run === this.current) {
      const now = this.now();
      const batches = this.db
        .prepare(
          `SELECT * FROM batch b
           WHERE b.scope=?
             AND b.state IN ('open','pending','sending')
             AND b.due<=?
             AND b.next_at<=?
             AND NOT EXISTS(SELECT 1 FROM part p WHERE p.batch=b.seq AND p.files IS NULL)
             AND NOT EXISTS(
               SELECT 1 FROM batch prev
               WHERE prev.scope=b.scope
                 AND prev.sender=b.sender
                 AND prev.state IN ('open','pending','sending')
                 AND prev.seq < b.seq
             )
           ORDER BY b.seq`,
        )
        .all(run.scope, now, now);
      if (!batches.length) break;
      let progressed = false;
      for (const batch of batches) {
        if (run !== this.current) break;
        const sender = String(batch.sender);
        if (deferredSenders.has(sender)) continue;
        const seq = Number(batch.seq);
        const attempts = Number(batch.attempts ?? 0);
        const transientAttempts = Number(batch.transient_attempts ?? 0);
        const sentChunks = Number(batch.sent_chunks ?? 0);
        this.db
          .prepare("UPDATE batch SET state='sending',due=? WHERE seq=?")
          .run(this.now() + 1000, seq);
        const parts = this.db
          .prepare('SELECT body,files FROM part WHERE batch=? ORDER BY seq')
          .all(seq);
        const files = parts.flatMap(
          (p) => JSON.parse(String(p.files)) as FileRef[],
        );
        const text = parts
          .map((p) => p.body)
          .filter(Boolean)
          .join('\n');
        const chunks = splitInboundChunks(text, files);
        // The name of the console account the Hub bound this sender to by the code he typed, when it did
        let boundMember: string | undefined;
        try {
          const subject = await this.subjectOf(run, sender);
          const pendingApproval =
            !files.length && chunks.length === 1
              ? (this.db
                  .prepare(
                    'SELECT approval_id,tool_name,conversation FROM pending_approval WHERE scope=? AND sender IN (?,?)',
                  )
                  .get(run.scope, sender, subject) as
                  | {
                      approval_id: string;
                      tool_name: string;
                      conversation: string | null;
                    }
                  | undefined)
              : undefined;
          const approvalDecision = pendingApproval
            ? parseWeComApprovalReply(text)
            : undefined;
          if (pendingApproval && approvalDecision) {
            // An approval that does not say which conversation it waits in cannot be answered here: the Hub takes both
            const accepted = pendingApproval.conversation
              ? await this.post(run, {
                  action: 'decide',
                  subject,
                  platformId: String(batch.request),
                  conversation: pendingApproval.conversation,
                  interactionId: pendingApproval.approval_id,
                  decision: {
                    approve: 'allow_once',
                    always: 'allow_session',
                    reject: 'deny',
                  }[approvalDecision],
                })
              : new Response(null, { status: 409 });
            if (accepted.ok) {
              await accepted.body?.cancel();
              this.db
                .prepare(
                  'DELETE FROM pending_approval WHERE scope=? AND sender IN (?,?)',
                )
                .run(run.scope, sender, subject);
            } else if (accepted.status === 404 || accepted.status === 409) {
              await accepted.body?.cancel();
              this.db
                .prepare(
                  'DELETE FROM pending_approval WHERE scope=? AND sender IN (?,?)',
                )
                .run(run.scope, sender, subject);
              throw new PermanentInboundError(
                accepted.status,
                'hub approve status ' + accepted.status,
                'approval_stale',
              );
            } else if (this.isTransientStatus(accepted.status)) {
              await accepted.body?.cancel();
              throw new TransientInboundError(
                'hub approve status ' + accepted.status,
              );
            } else {
              throw await this.rejectionErrorForResponse(
                accepted,
                'hub approve status ',
              );
            }
          } else {
            for (let idx = sentChunks; idx < chunks.length; idx++) {
              if (run !== this.current) break;
              const chunk = chunks[idx]!;
              const payload = {
                action: 'inbound',
                subject,
                platformId: splitChunkPlatformId(
                  String(batch.request),
                  idx,
                  chunks.length,
                ),
                text: chunk.text,
                ...(chunk.files.length ? { files: chunk.files } : {}),
              };
              let accepted = await this.post(run, payload);
              if (accepted.status === 400 && chunk.files.length > 0) {
                await accepted.body?.cancel();
                await this.putStagingFiles(run, subject, chunk.files);
                accepted = await this.post(run, payload);
              }
              if (accepted.ok) {
                await accepted.body?.cancel();
                this.db
                  .prepare('UPDATE batch SET sent_chunks=? WHERE seq=?')
                  .run(idx + 1, seq);
                continue;
              }
              if (this.isTransientStatus(accepted.status)) {
                await accepted.body?.cancel();
                throw new TransientInboundError(
                  'hub inbound status ' + accepted.status,
                );
              }
              const refused = await this.rejectionErrorForResponse(
                accepted,
                'hub inbound status ',
              );
              // The Hub knows no member of this account and the message is nothing but six digits: it may be the code the console gave him
              const code =
                refused.code === UNBOUND_CODE &&
                chunks.length === 1 &&
                !files.length
                  ? bindCodeOf(chunk.text)
                  : undefined;
              if (code === undefined) throw refused;
              boundMember = await this.bindWithCode(
                run,
                subject,
                code,
                refused,
              );
              this.db
                .prepare('UPDATE batch SET sent_chunks=? WHERE seq=?')
                .run(idx + 1, seq);
            }
          }
          if (run !== this.current) {
            this.db
              .prepare("UPDATE batch SET state='pending' WHERE seq=?")
              .run(seq);
            break;
          }
          this.db
            .prepare(
              'INSERT INTO peer VALUES(?,?,?) ON CONFLICT(scope,subject) DO UPDATE SET sender=excluded.sender',
            )
            .run(run.scope, subject, sender);
          this.tx(() => {
            this.db
              .prepare(
                "UPDATE batch SET state='accepted',error=NULL WHERE seq=?",
              )
              .run(seq);
            this.db
              .prepare("UPDATE part SET body='',files='[]' WHERE batch=?")
              .run(seq);
          });
          this.clearRetryWarnings(seq);
          await this.sweepStaging();
          if (boundMember !== undefined) {
            await this.sendNotice(
              run,
              sender,
              'bind_done',
              `已绑定控制台账户 ${boundMember}。`,
              { limited: false, label: 'bind notice' },
            );
          }
          progressed = true;
        } catch (error) {
          if (run !== this.current) {
            this.db
              .prepare("UPDATE batch SET state='pending' WHERE seq=?")
              .run(seq);
            break;
          }
          const failAt = this.now();
          const reason = sanitizeLogError(error, this.runtimeSecrets(run));
          const transient = this.isTransientInboundError(error);
          const nextAttempts = transient ? attempts : attempts + 1;
          const nextTransientAttempts = transient
            ? transientAttempts + 1
            : transientAttempts;
          if (
            error instanceof PermanentInboundError ||
            (!transient && nextAttempts >= MAX_BATCH_ATTEMPTS)
          ) {
            this.tx(() => {
              this.db
                .prepare(
                  "UPDATE batch SET state='failed',attempts=?,transient_attempts=?,next_at=0,error=? WHERE seq=?",
                )
                .run(nextAttempts, nextTransientAttempts, reason, seq);
              this.db
                .prepare("UPDATE part SET body='',files='[]' WHERE batch=?")
                .run(seq);
            });
            this.clearRetryWarnings(seq);
            await this.sweepStaging();
            console.error('[wecom] inbound batch quarantined:', {
              seq,
              attempts: nextAttempts,
              transientAttempts: nextTransientAttempts,
              error: reason,
            });
            await this.notifyRejectedSender(
              run,
              sender,
              error instanceof PermanentInboundError
                ? (error.reason ?? error.status)
                : 0,
            );
            progressed = true;
          } else {
            const backoffCount = transient
              ? nextTransientAttempts
              : nextAttempts;
            const backoff = Math.min(
              BATCH_BACKOFF_MAX_MS,
              BATCH_BACKOFF_BASE_MS * 2 ** (backoffCount - 1),
            );
            this.db
              .prepare(
                "UPDATE batch SET state='pending',attempts=?,transient_attempts=?,next_at=?,error=? WHERE seq=?",
              )
              .run(
                nextAttempts,
                nextTransientAttempts,
                failAt + backoff,
                reason,
                seq,
              );
            if (this.shouldLogRetryWarning(seq, reason, failAt)) {
              console.warn('[wecom] inbound batch retrying:', {
                seq,
                attempts: nextAttempts,
                transientAttempts: nextTransientAttempts,
                nextAt: failAt + backoff,
                error: reason,
              });
            }
            deferredSenders.add(sender);
          }
        }
      }
      if (!progressed) break;
    }
  }

  // The Hub refused an inbound message because it knows no member of this account, and the message is six digits and nothing else: this
  // sends them as a binding code. Returns the name of the console account the Hub bound the sender to. Otherwise it throws what the batch
  // ends with: a retry when the Hub cannot be reached, the member's notice when the Hub takes the code as wrong or in conflict, and the
  // refusal itself (the unbound notice) for any other answer, the one an older Hub that has no such operation gives included.
  private async bindWithCode(
    run: NonNullable<typeof this.current>,
    subject: string,
    code: string,
    unbound: PermanentInboundError,
  ): Promise<string> {
    const answer = await this.post(run, { action: 'bind', subject, code });
    if (answer.status === 200) {
      // An answer that is no JSON bound nobody
      const body = (await answer.json().catch(() => null)) as {
        bound?: unknown;
        member?: unknown;
      } | null;
      if (
        body?.bound === true &&
        typeof body.member === 'string' &&
        body.member.trim()
      )
        return body.member.trim();
      throw unbound;
    }
    await answer.body?.cancel();
    if (this.isTransientStatus(answer.status)) {
      throw new TransientInboundError('hub bind status ' + answer.status);
    }
    if (answer.status === 403) {
      throw new PermanentInboundError(
        403,
        'hub bind status 403',
        'bind_rejected',
      );
    }
    if (answer.status === 409) {
      throw new PermanentInboundError(
        409,
        'hub bind status 409',
        'bind_conflict',
      );
    }
    throw unbound;
  }

  private async flushOutbound(run: NonNullable<typeof this.current>) {
    const next = await this.post(run, { action: 'next' });
    if (!next.ok) {
      await next.body?.cancel();
      return;
    }
    const item = (await next.json()).delivery as DeliveryItem | null;
    if (!item || run !== this.current) return;
    const peer = this.db
      .prepare('SELECT sender FROM peer WHERE scope=? AND subject=?')
      .get(run.scope, item.subject);
    const to = String(peer?.sender ?? item.subject);
    let state: ReceiptOutcome = 'not_dispatched';
    let acknowledgment: { request: string; code: number } | undefined;
    try {
      verifyDeliveryIntent(item, this.maxAttachmentBytes);
      let result;
      if (item.file) {
        const got = await this.getFile(
          run,
          item.file.sha256,
          item.subject,
          item.receipt,
        );
        const contentLength = got.headers.get('content-length');
        if (
          !got.ok ||
          contentLength === null ||
          Number(contentLength) !== item.intent.file_size ||
          item.file.size > this.maxAttachmentBytes
        ) {
          await got.body?.cancel();
          throw new Error('file unavailable');
        }
        const bytes = Buffer.from(await got.arrayBuffer());
        if (
          bytes.length !== item.intent.file_size ||
          createHash('sha256').update(bytes).digest('hex') !==
            item.intent.file_sha256
        )
          throw new Error('file integrity');
        const media = await run.client.uploadMedia(bytes, {
          type: 'file',
          filename: item.file.name,
        });
        state = 'unknown';
        result = await run.client.sendMediaMessage(to, 'file', media.media_id);
      } else {
        if (item.role === 'notice') {
          if (item.code === 'approval_required') {
            const parsed = parseApprovalPrompt(item.text);
            if (parsed) {
              this.db
                .prepare(
                  'INSERT INTO pending_approval(scope,sender,approval_id,tool_name,conversation,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(scope,sender) DO UPDATE SET approval_id=excluded.approval_id,tool_name=excluded.tool_name,conversation=excluded.conversation,updated_at=excluded.updated_at',
                )
                .run(
                  run.scope,
                  to,
                  parsed.approvalId,
                  parsed.toolName,
                  parsed.conversation ?? null,
                  this.now(),
                );
            }
          } else if (
            item.code === 'approval_granted' ||
            item.code === 'approval_rejected' ||
            item.code === 'conversation_started' ||
            item.code === 'reply_stopped' ||
            item.code === 'bot_disabled_aborted'
          ) {
            this.db
              .prepare(
                'DELETE FROM pending_approval WHERE scope=? AND sender IN (?,?)',
              )
              .run(run.scope, to, item.subject);
          }
        }
        const content =
          item.role === 'user'
            ? '客户端消息：\n' + item.text
            : item.role === 'notice'
              ? formatChannelNotice(item.code, item.text)
              : item.text;
        if (Buffer.byteLength(content) <= MAX_INLINE_TEXT_BYTES) {
          state = 'unknown';
          result = await run.client.sendMessage(to, {
            msgtype: 'markdown',
            markdown: { content },
          });
        } else {
          const media = await run.client.uploadMedia(Buffer.from(content), {
            type: 'file',
            filename: 'reply.md',
          });
          state = 'unknown';
          result = await run.client.sendMediaMessage(
            to,
            'file',
            media.media_id,
          );
        }
      }
      if (
        typeof result.headers?.req_id === 'string' &&
        result.headers.req_id.length > 0 &&
        typeof result.errcode === 'number'
      ) {
        acknowledgment = {
          request: createHash('sha256')
            .update(result.headers.req_id)
            .digest('hex'),
          code: result.errcode,
        };
        state = result.errcode === 0 ? 'issued' : 'target_rejected';
      }
    } catch {
      /* Keep the observed dispatch stage when no acknowledgment arrives. */
    }
    const ack = await this.post(run, {
      action: 'receipt',
      receipt: item.receipt,
      state,
      reached_target:
        state === 'not_dispatched' ? false : state === 'unknown' ? null : true,
      ...(acknowledgment ? { acknowledgment } : {}),
      ...(state === 'unknown'
        ? {
            missing: ['未取得与本条消息对应的平台确认'],
            next: '核对目标侧记录，不自动重发',
          }
        : {}),
    });
    await ack.body?.cancel();
  }

  async flush() {
    const run = this.current;
    if (!run?.ready || this.busy) return;
    this.busy = true;
    const task = (async () => {
      try {
        await this.flushInbound(run);
        await this.flushOutbound(run);
      } catch {
        /* The next poll can recover reads. Claimed writes stay unknown. */
      } finally {
        this.busy = false;
        this.flushing = undefined;
      }
    })();
    this.flushing = task;
    await task;
  }

  async close() {
    clearInterval(this.timer);
    this.disconnect();
    await Promise.allSettled(this.downloads);
    await this.flushing;
    await this.sweepStaging();
    this.db.close();
  }
}

export async function serveChannel(
  directory: string,
  options?: ServeChannelOptions,
) {
  if (!isAbsolute(directory)) throw new Error('需要私有服务目录');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw new Error('需要私有服务目录');
  const socket = join(directory, 'channel.sock');
  const maxSocketBytes = maxUnixSocketPathBytes();
  const socketBytes = Buffer.byteLength(socket, 'utf8');
  if (socketBytes > maxSocketBytes) {
    throw new Error(
      `unix socket path too long (${socketBytes} bytes, max ${maxSocketBytes}): ${socket}`,
    );
  }
  const release = await lockfile.lock(directory, {
    lockfilePath: join(directory, 'channel.lock'),
    retries: 0,
  });
  const adapter = new ChannelSession(
    directory,
    options?.create,
    options?.fetcher,
    options?.now,
    resolveServeMediaHosts(options?.mediaHosts),
    options?.maxAttachmentBytes,
    undefined,
    {
      maxStagingBytes: options?.maxStagingBytes,
      maxStagingFiles: options?.maxStagingFiles,
      maxSenderStagingBytes: options?.maxSenderStagingBytes,
      maxStagingAgeMs: options?.maxStagingAgeMs,
      transferStallTimeoutMs: options?.transferStallTimeoutMs,
    },
  );
  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    const reply = (status: number, data: unknown) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(data));
    };
    if (req.method !== 'POST' || req.url !== '/chat') {
      req.resume();
      return reply(404, {});
    }
    try {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 32768) throw new Error();
        parts.push(part);
      }
      const frame = JSON.parse(Buffer.concat(parts).toString());
      switch (frame.action) {
        case 'configure': {
          const configure: ConfigureFrame = frame;
          let mediaHosts: string[] | undefined;
          if (frame.mediaHosts !== undefined) {
            if (
              !Array.isArray(frame.mediaHosts) ||
              !frame.mediaHosts.every((h: unknown) => typeof h === 'string')
            ) {
              throw new Error('invalid mediaHosts');
            }
            mediaHosts = frame.mediaHosts as string[];
          }
          adapter.configure(
            configure.channel,
            identityOf(configure.identity),
            mediaHosts,
          );
          return reply(200, { configured: true });
        }
        case 'disconnect':
          adapter.disconnect();
          return reply(200, {});
        case 'qr':
          return reply(200, {
            location: loginUrl(frame, frame.redirect, frame.state),
          });
        case 'identity':
          return reply(200, {
            subject: await adapter.application(frame).fromCode(frame.code),
          });
        default:
          return reply(400, {});
      }
    } catch {
      return reply(503, { message: '通道操作未完成' });
    }
  });
  try {
    const previous = await lstat(socket).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    if (previous) {
      if (!previous.isSocket()) throw new Error('套接字路径已被占用');
      await unlink(socket);
    }
    await new Promise<void>((ok, fail) => {
      const onError = (error: NodeJS.ErrnoException) => {
        if (error.code === 'EINVAL' || error.code === 'ENAMETOOLONG') {
          fail(
            new Error(
              `unix socket path too long (${socketBytes} bytes, max ${maxSocketBytes}): ${socket}`,
            ),
          );
          return;
        }
        fail(error);
      };
      server.once('error', onError);
      server.listen(socket, () => {
        server.off('error', onError);
        ok();
      });
    });
  } catch (e) {
    await adapter.close();
    await release();
    throw e;
  }
  return async () => {
    await new Promise((ok) => server.close(ok));
    await adapter.close();
    await release();
  };
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  process.umask(0o077);
  const close = await serveChannel(process.argv[2] ?? '');
  let stopping = false;
  const stop = () => {
    if (!stopping) {
      stopping = true;
      void close();
    }
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
