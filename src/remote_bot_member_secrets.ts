// What the host that runs a member's bot holds of the passwords he saved in his own Circle. The Hub hands the host the sealed copies it
// keeps of them, and with a call of his the key his Circle sealed them with (never both kept by the Hub). The host opens a copy
// in memory when a tool names its secret, and holds the key only while a request of his is queued or running: when none is, it
// forgets the key, the copies and what they opened to. Nothing here is written to a disk, a log or an error, and what one member's
// calls brought is read only by his own bot.
import {
  MemberSecretOpenError,
  memberSecretKeyId,
  openMemberSecret,
  type SealedSecret,
} from './member_secret_seal.js';

/**
 * Why a secret he saved cannot be used by his bot just now: he saved none of that name, there is a copy and no key at the
 * moment (he opens his Circle once), or the copy does not open with the key.
 */
export type SecretShortfall = 'not_saved' | 'key_missing' | 'not_opened';

const WORDS: Record<SecretShortfall, (name: string) => string> = {
  not_saved: (name) =>
    `no saved secret ${name}: he has saved none of that name in his own Circle; ask him to save it there (/secrets), then to send his next message from that Circle`,
  key_missing: (name) =>
    `the saved secret ${name} cannot be opened at the moment: this bot has no key for it, and the key comes only with a message he sends from his own Circle while this request is queued or running; ask him to open his Circle once`,
  not_opened: (name) =>
    `the saved secret ${name} does not open with the key his Circle gave: its copy was sealed by another key or has changed; ask him to save it again in the Circle he is using`,
};

/** A tool named a secret of his that this bot cannot use now; the message says which of the three cases it is, and never a value. */
export class MemberSecretUnavailable extends Error {
  constructor(
    readonly secret: string,
    readonly why: SecretShortfall,
  ) {
    super(WORDS[why](secret));
    this.name = 'MemberSecretUnavailable';
  }
}

/** The passwords of one member as his bot's runtime reads them. */
export interface MemberSecretView {
  /**
   * The secrets that open now, name to value: what his bot's runtime treats as his saved secrets, to put in where a tool
   * names one and to hide in what the model reads. The same object until what it is made of changes.
   */
  values(): Record<string, string>;
  /** The secrets that are saved and cannot be opened now, with why. */
  unopened(): { name: string; why: 'key_missing' | 'not_opened' }[];
  /** The value of one secret, or MemberSecretUnavailable saying which case it is. */
  reveal(name: string): string;
}

/** Keys of one member held at a time: his computers each have one, and a call that brings another one past this forgets the oldest. */
const MAX_KEYS = 8;

interface Held {
  copies: Map<string, SealedSecret>;
  /** What the copies are, so that a call that brings the same ones changes nothing. */
  signature: string;
  keys: Map<string, Buffer>;
  /** Changes with the copies and the keys: what was opened is opened again. */
  version: number;
  opened?: {
    version: number;
    values: Record<string, string>;
    failed: Map<string, 'key_missing' | 'not_opened'>;
  };
}

const NOTHING: NonNullable<Held['opened']> = {
  version: 0,
  values: {},
  failed: new Map(),
};

const signatureOf = (copies: readonly SealedSecret[]): string =>
  copies
    .map(
      ({ name, envelope: { kid, iv, tag, ciphertext } }) =>
        `${name}\0${kid}\0${iv}\0${tag}\0${ciphertext}`,
    )
    .sort()
    .join('\n');

export class MemberSecrets {
  private held = new Map<string, Held>();

  /**
   * What a call of this member brought. The copies are what the Hub keeps for him now, all of them, and replace those held;
   * a call that brings none says nothing of them. A key is added to those held for him.
   */
  note(
    owner: string,
    news: { copies?: readonly SealedSecret[]; key?: Uint8Array },
  ): void {
    let held = this.held.get(owner);
    if (!held)
      this.held.set(
        owner,
        (held = {
          copies: new Map(),
          signature: '',
          keys: new Map(),
          version: 0,
        }),
      );
    if (news.copies !== undefined) {
      const signature = signatureOf(news.copies);
      if (signature !== held.signature) {
        held.copies = new Map(news.copies.map((copy) => [copy.name, copy]));
        held.signature = signature;
        held.version++;
      }
    }
    if (news.key !== undefined) {
      const id = memberSecretKeyId(news.key);
      if (!held.keys.has(id)) {
        held.keys.set(id, Buffer.from(news.key));
        for (const [oldest, old] of held.keys)
          if (held.keys.size > MAX_KEYS) {
            old.fill(0);
            held.keys.delete(oldest);
          }
        held.version++;
      }
    }
  }

  /** What a request of his was doing is over, or has just begun: unless one is queued or running, what he brought is forgotten. */
  settle(owner: string, live: boolean): void {
    if (live) return;
    const held = this.held.get(owner);
    if (!held) return;
    for (const key of held.keys.values()) key.fill(0);
    this.held.delete(owner);
  }

  /** The host ends: nothing of any member is held on. */
  clear(): void {
    for (const owner of [...this.held.keys()]) this.settle(owner, false);
  }

  private opened(owner: string): NonNullable<Held['opened']> {
    const held = this.held.get(owner);
    if (!held) return NOTHING;
    if (held.opened?.version === held.version) return held.opened;
    const values: Record<string, string> = {};
    const failed = new Map<string, 'key_missing' | 'not_opened'>();
    for (const [name, copy] of held.copies) {
      const key = held.keys.get(copy.envelope.kid);
      if (!key) {
        // No key at all is a key that has not come; keys that are not this copy's are keys that do not open it
        failed.set(name, held.keys.size === 0 ? 'key_missing' : 'not_opened');
        continue;
      }
      try {
        values[name] = openMemberSecret(copy, key);
      } catch (error) {
        if (!(error instanceof MemberSecretOpenError)) throw error;
        failed.set(name, 'not_opened');
      }
    }
    return (held.opened = { version: held.version, values, failed });
  }

  /** His passwords as his bot's runtime reads them. It only ever answers for this owner, whoever else the host works for. */
  viewFor(owner: string): MemberSecretView {
    return {
      values: () => this.opened(owner).values,
      unopened: () =>
        [...this.opened(owner).failed].map(([name, why]) => ({ name, why })),
      reveal: (name) => {
        const opened = this.opened(owner);
        const value = Object.hasOwn(opened.values, name)
          ? opened.values[name]
          : undefined;
        if (value !== undefined) return value;
        throw new MemberSecretUnavailable(
          name,
          opened.failed.get(name) ?? 'not_saved',
        );
      },
    };
  }
}
