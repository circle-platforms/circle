import { basename, extname } from 'node:path';

export interface Media {
  url: string;
  aeskey?: string;
}

export interface Item {
  msgtype: string;
  text?: { content?: string };
  voice?: { content?: string };
  file?: Media;
  image?: Media;
  video?: Media;
}

export interface Frame {
  body?: Item & {
    chattype: string;
    aibotid: string;
    msgid: string;
    from: { userid: string };
    mixed?: { msg_item: Item[] };
  };
}

export interface FileRef {
  name: string;
  size: number;
  sha256: string;
}

export interface Identity {
  tenant: string;
  application: string;
  secret: string;
}

/**
 * What the Hub tells the adapter over its private socket. `identity` (the self-built application that turns the bot's sender id into
 * the enterprise's userid) is there only when the Hub has such an application; without it the sender id goes to the Hub as it is.
 */
export interface ConfigureFrame {
  action: 'configure';
  channel: Channel;
  identity?: Identity;
  mediaHosts?: string[];
}

/**
 * The identity of a `configure` frame: none when the frame leaves it out (or says null), the identity when it is whole. One that is
 * there but is not whole is refused, never read as none: that would switch the adapter to raw sender ids by a mistake in the frame.
 */
export function identityOf(value: unknown): Identity | undefined {
  if (value === undefined || value === null) return undefined;
  const fields = value as Partial<Record<keyof Identity, unknown>>;
  if (
    typeof value !== 'object' ||
    typeof fields.tenant !== 'string' ||
    typeof fields.application !== 'string' ||
    typeof fields.secret !== 'string'
  )
    throw new Error('invalid identity');
  return value as Identity;
}

export interface Channel {
  bot: string;
  secret: string;
  token: string;
  hub: string;
}

/**
 * Where the long connection to the chat platform is, kept from the SDK's own events: 'connecting' until the platform has accepted the
 * bot (the socket may already be open), 'connected' once it has, 'refused' when it did not take the bot id and secret, 'kicked' when a
 * newer connection of the same bot took this one over (the SDK does not reconnect after that), 'reconnecting' while the SDK tries
 * again, 'disconnected' for a connection that ended otherwise, and 'failed' when the SDK gave up reconnecting.
 */
export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'refused'
  | 'kicked'
  | 'reconnecting'
  | 'disconnected'
  | 'failed';

/**
 * What the `status` frame answers: the state of the connection, why (the SDK's own words, with no secret in them), the error code the
 * platform gave when it gave one, and when the connection came to this state. With no channel configured it is only `not_configured`.
 */
export interface ChannelStatus {
  state: ConnectionState | 'not_configured';
  reason?: string;
  errcode?: number;
  since?: string;
}

/** What the Hub tells the adapter to say to a person: a `notify` frame; today only that their account is bound to a member. */
export interface NotifyFrame {
  action: 'notify';
  subject: string;
  code: 'bound';
  member: string;
}

export interface DeliveryIntent {
  sha256: string;
  size: number;
  text_sha256: string | null;
  text_size: number;
  file_sha256: string | null;
  file_size: number | null;
  name_sha256: string | null;
}

export type ReceiptOutcome =
  'issued' | 'unknown' | 'target_rejected' | 'not_dispatched';

export interface DeliveryItem {
  subject: string;
  receipt: string;
  role: string;
  code?: string;
  text: string;
  sha256: string;
  size: number;
  file?: FileRef | null;
  intent: DeliveryIntent;
}

// POSIX NAME_MAX = 255 bytes; Windows NTFS = 255 UTF-16 code units.
const MAX_ATTACHMENT_NAME_UNITS = 255;

function trimAttachmentName(name: string): string {
  const unitLen = (value: string) =>
    process.platform === 'win32'
      ? value.length
      : Buffer.byteLength(value, 'utf8');
  if (unitLen(name) <= MAX_ATTACHMENT_NAME_UNITS) return name;
  const ext = extname(name);
  const keepExt = ext && unitLen(ext) <= MAX_ATTACHMENT_NAME_UNITS ? ext : '';
  const stem = keepExt ? name.slice(0, name.length - keepExt.length) : name;
  const budget = MAX_ATTACHMENT_NAME_UNITS - (keepExt ? unitLen(keepExt) : 0);
  let used = 0;
  let out = '';
  for (const ch of stem) {
    const len = unitLen(ch);
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return `${out}${keepExt}`;
}

export function safeAttachmentName(filename?: string): string {
  const raw = basename(filename ?? 'attachment').replace(/[\p{Cc}\\]/gu, '_');
  const cleaned = trimAttachmentName(raw).replace(/[\s.]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment';
  return cleaned;
}

export interface PrivateInput {
  platformId: string;
  sender: string;
  text: string;
  media: Media[];
}

export type PrivateInputRejectionReason = 'ignored' | 'insecure_media_url';

export type PrivateInputResult =
  | { ok: true; value: PrivateInput }
  | {
      ok: false;
      reason: PrivateInputRejectionReason;
      platformId?: string;
      sender?: string;
    };

export function inspectPrivateInput(
  frame: Frame,
  bot: string,
): PrivateInputResult {
  const b = frame.body;
  if (
    !b ||
    b.chattype !== 'single' ||
    b.aibotid !== bot ||
    typeof b.msgid !== 'string' ||
    !b.msgid ||
    typeof b.from?.userid !== 'string' ||
    !b.from.userid
  )
    return { ok: false, reason: 'ignored' };
  const items = b.msgtype === 'mixed' ? (b.mixed?.msg_item ?? []) : [b];
  const text = items
    .map((i) =>
      i.msgtype === 'voice'
        ? i.voice?.content
        : i.msgtype === 'text'
          ? i.text?.content
          : '',
    )
    .filter(Boolean)
    .join('\n');
  const media = items.flatMap((i) =>
    i.msgtype === 'file' && i.file
      ? [i.file]
      : i.msgtype === 'image' && i.image
        ? [i.image]
        : i.msgtype === 'video' && i.video
          ? [i.video]
          : [],
  );
  if (!text.trim() && !media.length) {
    return { ok: false, reason: 'ignored' };
  }
  if (
    media.some(
      (m) => !URL.canParse(m.url) || new URL(m.url).protocol !== 'https:',
    )
  ) {
    return {
      ok: false,
      reason: 'insecure_media_url',
      platformId: b.msgid,
      sender: b.from.userid,
    };
  }
  return {
    ok: true,
    value: { platformId: b.msgid, sender: b.from.userid, text, media },
  };
}

export function privateInput(frame: Frame, bot: string) {
  const inspected = inspectPrivateInput(frame, bot);
  return inspected.ok ? inspected.value : null;
}
