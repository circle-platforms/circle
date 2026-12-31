// What a conversation's device consoles were, kept so that the host after the one that held them (Circle started again, the
// desktop's window opened again) can say that they ended and how to reach the devices again, instead of answering as if the
// conversation never had a console, and goes on numbering where the old host stopped: a `t1` in the conversation's history must
// never come to mean another device. One file for each conversation, in a folder of the host's own data and never in a
// workspace, where the model could write it. A record holds a console's id, its name, the transport, the device's address, the
// profile's name and when it was connected. It holds no user name: a call can write a secret's name where the user goes, and
// what reaches the console is then the secret's value. And never a password, a key or the name of a secret.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, readJson, writePrivateJson } from '../settings.js';

export const CONSOLE_RECORDS_FOLDER = 'terminal-consoles';
const CONSOLE_ID = /^t[1-9][0-9]*$/;

export interface ConsoleRecord {
  /** The console's id in its conversation, such as `t1`. */
  id: string;
  name: string;
  transport: 'ssh' | 'telnet';
  /** The device, as `host:port`. */
  target: string;
  /** The saved profile it was connected by, by name. */
  profile?: string;
  connectedAt: number;
}

export interface ConversationConsoles {
  /** The highest number a console of the conversation was given. */
  count: number;
  /** Connected when this was last written. */
  open: ConsoleRecord[];
  /** Connected when an earlier host stopped: they ended with it. */
  ended: ConsoleRecord[];
  /** A person has connected one of them or taken one over. */
  person?: boolean;
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

function consoleRecord(value: unknown): ConsoleRecord[] {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    !CONSOLE_ID.test(value.id) ||
    !text(value.name) ||
    (value.transport !== 'ssh' && value.transport !== 'telnet') ||
    !text(value.target) ||
    typeof value.connectedAt !== 'number' ||
    !Number.isFinite(value.connectedAt)
  )
    return [];
  return [
    {
      id: value.id,
      name: value.name,
      transport: value.transport,
      target: value.target,
      ...(text(value.profile) ? { profile: value.profile } : {}),
      connectedAt: value.connectedAt,
    },
  ];
}

/** Advances a conversation's console id counter within the safe integer range. */
export function nextConsoleCount(count: number): number {
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count >= Number.MAX_SAFE_INTEGER
  )
    throw new RangeError(
      `console id counter ${count} cannot advance within safe integer range`,
    );
  return count + 1;
}

export class ConsoleRecords {
  constructor(private readonly folder: string) {}
  /**
   * The conversation's file. A conversation's id is whatever its session is named (`--session-id` takes dots and any length),
   * so the file is named by a digest of it, which is a file name whatever the id holds.
   */
  file(conversation: string): string {
    return join(
      this.folder,
      `${createHash('sha256').update(conversation).digest('hex').slice(0, 32)}.json`,
    );
  }
  /** What is on record for the conversation. A file that cannot be read records nothing; unsafe console ids throw. */
  read(conversation: string): ConversationConsoles | undefined {
    const file = this.file(conversation);
    let saved: unknown;
    try {
      if (!existsSync(file)) return undefined;
      saved = readJson(file);
    } catch {
      return undefined;
    }
    if (!isRecord(saved)) return undefined;
    const list = (value: unknown): ConsoleRecord[] =>
      Array.isArray(value) ? value.flatMap(consoleRecord) : [];
    const open = list(saved.open);
    const ended = list(saved.ended);
    const numbers = [...open, ...ended].map((one) => {
      const value = Number(one.id.slice(1));
      if (!Number.isSafeInteger(value))
        throw new RangeError(
          `console id ${one.id} exceeds Number.MAX_SAFE_INTEGER`,
        );
      return value;
    });
    if (
      typeof saved.count === 'number' &&
      !Number.isSafeInteger(saved.count) &&
      (!Number.isFinite(saved.count) || saved.count > Number.MAX_SAFE_INTEGER)
    )
      throw new RangeError(
        `console count ${saved.count} exceeds Number.MAX_SAFE_INTEGER`,
      );
    return {
      // Never below a number already given, whatever the file says
      count: Math.max(
        0,
        ...numbers,
        typeof saved.count === 'number' && Number.isSafeInteger(saved.count)
          ? saved.count
          : 0,
      ),
      open,
      ended,
      ...(saved.person === true ? { person: true } : {}),
    };
  }
  write(conversation: string, consoles: ConversationConsoles): void {
    if (!Number.isSafeInteger(consoles.count) || consoles.count < 0)
      throw new RangeError(
        `console count ${consoles.count} is not a safe integer`,
      );
    const file = this.file(conversation);
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writePrivateJson(file, {
      version: 1,
      count: consoles.count,
      open: consoles.open,
      ended: consoles.ended,
      ...(consoles.person ? { person: true } : {}),
    });
  }
  /** The conversation is gone, and what its consoles were with it. */
  remove(conversation: string): void {
    rmSync(this.file(conversation), { force: true });
  }
}

/** Why a console on record is not there: said in the list and to an action that names it. */
export const ENDED_WITH_HOST =
  'Circle was closed or started again since it was connected';

/** What an action on an ended console is told: that it is gone, why, and how the device is reached again. */
export function endedConsole(record: ConsoleRecord): string {
  const again = record.profile
    ? `Connect to the device again with terminal_connect and the profile ${record.profile}; the new terminal gets a new id.`
    : record.transport === 'telnet'
      ? `Connect to the device again with terminal_connect (transport telnet, host ${record.target}); the new terminal gets a new id.`
      : 'It was connected without a saved profile, which terminal_connect needs for SSH: ask the user to connect it again, or to save a profile for the device.';
  return `${record.id} (${record.name}, ${record.transport} ${record.target}) is closed: ${ENDED_WITH_HOST}, and its screen went with it. ${again}`;
}
