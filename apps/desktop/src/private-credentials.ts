import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  isRecord,
  readJson,
  withPrivateJsonLock,
  writePrivateJson,
} from '../../../src/settings.js';
import {
  CREDENTIAL_REENTRY,
  type RuntimeCredentialStore,
} from './runtime-private-channel';

// The desktop keeps its private credentials as the terminal keeps credentials.json and
// secrets.json: a JSON file in Circle's data folder that only the owner can read (mode
// 0600). Values are stored as they are, not encrypted; there is no keychain, libsecret or
// DPAPI. The name ends in .secrets.json, a credential file name the model's tools refuse.
export const PRIVATE_CREDENTIALS_FILE = 'desktop.secrets.json';

/** A saved credential could not be carried over and has to be entered again. */
export class CredentialReentryRequired extends Error {
  constructor() {
    super(CREDENTIAL_REENTRY);
  }
}
interface Contents {
  credentials: Record<string, string>;
  reenter: string[];
}
function identity(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !key.length || /[\0\r\n]/.test(key))
    throw Error('invalid credential identity');
}

/** Only the main process owns this store; no renderer IPC can read credentials. */
export class OwnerOnlyCredentialStore implements RuntimeCredentialStore {
  private queue: Promise<unknown> = Promise.resolve();
  readonly path: string;
  constructor(private readonly home: string) {
    this.path = join(home, PRIVATE_CREDENTIALS_FILE);
  }
  private read(): Contents {
    if (!existsSync(this.path)) return { credentials: {}, reenter: [] };
    let raw: unknown;
    try {
      raw = readJson(this.path);
    } catch {
      throw Error('saved credentials could not be read');
    }
    const credentials: Record<string, string> = {};
    const entries =
      isRecord(raw) && isRecord(raw.credentials) ? raw.credentials : {};
    for (const [key, value] of Object.entries(entries))
      if (typeof value === 'string' && value) credentials[key] = value;
    const reenter =
      isRecord(raw) && Array.isArray(raw.reenter)
        ? raw.reenter.filter((key): key is string => typeof key === 'string')
        : [];
    return { credentials, reenter };
  }
  private write(contents: Contents) {
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    writePrivateJson(this.path, {
      credentials: contents.credentials,
      ...(contents.reenter.length ? { reenter: contents.reenter } : {}),
    });
  }
  /** One change at a time in this process, and under the file's lock across processes. */
  private serial<T>(operation: () => T): Promise<T> {
    const next = this.queue
      .catch(() => {})
      .then(() => {
        mkdirSync(this.home, { recursive: true, mode: 0o700 });
        return withPrivateJsonLock(this.path, operation);
      });
    this.queue = next;
    return next;
  }
  async get(key: string): Promise<string | undefined> {
    identity(key);
    return this.serial(() => {
      const contents = this.read();
      if (contents.reenter.includes(key)) throw new CredentialReentryRequired();
      return contents.credentials[key];
    });
  }
  async put(key: string, value: string): Promise<void> {
    identity(key);
    if (typeof value !== 'string' || !value)
      throw Error('invalid credential value');
    await this.serial(() => {
      const contents = this.read();
      contents.credentials[key] = value;
      contents.reenter = contents.reenter.filter((name) => name !== key);
      this.write(contents);
    });
  }
  async delete(key: string): Promise<void> {
    identity(key);
    await this.serial(() => {
      const contents = this.read();
      if (!(key in contents.credentials) && !contents.reenter.includes(key))
        return;
      delete contents.credentials[key];
      contents.reenter = contents.reenter.filter((name) => name !== key);
      this.write(contents);
    });
  }
}
