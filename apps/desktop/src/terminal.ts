// The device terminals of the desktop window: the same TerminalSessions the terminal
// interface drives in its own process, held here in the main process beside the browser.
// The renderer never touches sockets: it gets state and raw device bytes through the
// preload bridge, and returns keys and sizes the same way. A conversation's own holder
// rule (who types, who waits) is the manager's, exactly as in the terminal interface.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  loadSecrets,
  maxSecretValueLength,
  secretsPath,
} from '../../../src/secrets.js';
import {
  TerminalSessions,
  type TerminalView,
} from '../../../src/terminal/sessions.js';
import {
  CONSOLE_RECORDS_FOLDER,
  ConsoleRecords,
} from '../../../src/terminal/console_records.js';
import {
  loadProfiles,
  profileTarget,
  saveProfiles,
} from '../../../src/terminal/profiles.js';
import { sshConnector } from '../../../src/terminal/ssh.js';
import { telnetConnector } from '../../../src/terminal/telnet.js';
import { TrustedHostKeys } from '../../../src/terminal/hostkeys.js';
import type {
  TerminalRequest,
  TerminalResult,
} from '../../../src/terminal/protocol.js';
import { isLocalTerminal } from '../../../src/terminal/protocol.js';
import type {
  LocalTerminalRow,
  TerminalEvent,
  TerminalHostKeyAsk,
  TerminalProfileRow,
  TerminalSessionRow,
  TerminalState,
} from './contracts';

/** The person's say over one of their own terminal tabs, carried to the runtime. */
export type TerminalTabControl = (
  conversation: string,
  session: string,
  action: 'take' | 'return' | 'stop',
) => Promise<LocalTerminalRow[]>;

// Raw device bytes travel in coalesced batches: a scrolling console must not turn into
// one IPC message a line.
const BATCH_MS = 60;
const BATCH_MAX = 64_000;
// A key a profile names must be an absolute path to an ordinary file; the same refusal
// of Circle's own credential files the terminal interface's sandbox makes.
const CREDENTIAL_NAMES = new Set([
  'settings.json',
  'credentials.json',
  'secrets.json',
]);

// Everything the renderer names crosses this gate first, as the browser's ids do.
const validConversation = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value))
    throw Error('invalid conversation');
  return value;
};
const validSession = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]+$/.test(value))
    throw Error('invalid terminal');
  return value;
};
// A saved profile's display name follows profiles.ts, not the session-id grammar.
const validProfile = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    !/^[^\s\x00-\x1f\x7f][^\x00-\x1f\x7f]*$/.test(value)
  )
    throw Error('invalid terminal profile');
  return value;
};
// A quick connect names a device, not a profile: the same shape the tools take,
// checked here because the bridge is not trusted input.
interface TerminalTargetArgs extends Record<string, unknown> {
  transport: 'ssh' | 'telnet';
  host: string;
  port?: number;
  user?: string;
}
const validTarget = (value: unknown): TerminalTargetArgs => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('invalid terminal target');
  const row = value as Record<string, unknown>;
  if (row.transport !== 'ssh' && row.transport !== 'telnet')
    throw Error('invalid terminal transport');
  const host = String(row.host ?? '').trim();
  // A written port and a bracketed IPv6 are taken apart by parseTarget; the shape
  // check here only keeps scheme, path and credentials out.
  // DNS hostname limit (RFC 1035 / RFC 1123): 1..253 characters.
  if (!/^[a-zA-Z0-9._:[\]-]{1,253}$/.test(host))
    throw Error('invalid terminal host');
  const port =
    row.port === undefined || row.port === '' ? undefined : Number(row.port);
  // TCP port range (RFC 793 / IANA): 1..65535.
  if (
    port !== undefined &&
    (!Number.isInteger(port) || port < 1 || port > 65535)
  )
    throw Error('invalid terminal port');
  const user =
    row.user === undefined || row.user === '' ? undefined : String(row.user);
  // A one-time password for SSH: carried to the connect, held in memory only.
  const password =
    row.password === undefined || row.password === ''
      ? undefined
      : String(row.password);
  return {
    transport: row.transport as 'ssh' | 'telnet',
    host,
    ...(port !== undefined ? { port } : {}),
    ...(user ? { user } : {}),
    ...(password ? { password } : {}),
  };
};
const validText = (value: unknown): string => {
  if (typeof value !== 'string') throw Error('invalid terminal input');
  return value;
};
// The tab row's order as a window sends it: the keys of its tabs, a terminal's
// `local:<id>` or a console's `dev:<id>`.
const validOrder = (value: unknown): string[] => {
  if (!Array.isArray(value)) throw Error('invalid terminal order');
  const keys = new Set<string>();
  for (const key of value) {
    if (typeof key !== 'string' || !/^(?:local|dev):[A-Za-z0-9-]+$/.test(key))
      throw Error('invalid terminal order');
    keys.add(key);
  }
  return [...keys];
};

export class TerminalPanelHost {
  private manager: TerminalSessions;
  // A human connect stopped by an unknown host key: the panel asks, in place
  private pendingKey = new Map<
    string,
    TerminalHostKeyAsk & { profile: string; args: Record<string, unknown> }
  >();
  // The person's answer being worked on, by conversation: see hostKey()
  private answering = new Map<string, Promise<TerminalState>>();
  private handoffs = new Map<
    string,
    { resolve: () => void; session: string; reason: string }
  >();
  private batches = new Map<
    string,
    { chunks: Buffer[]; size: number; timer: ReturnType<typeof setTimeout> }
  >();
  // The conversation's own terminal tabs as the runtime last told them: they live in
  // the runtime with their shells, not here
  private tabs = new Map<string, LocalTerminalRow[]>();
  // The order the person dragged each conversation's tab row into. It is kept here, not
  // in a window, so that every window shows it, and a reload or a visit home keeps it.
  private order = new Map<string, string[]>();
  private secretMaxCache?: {
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    max: number;
  };
  constructor(
    private readonly emit: (event: TerminalEvent) => void,
    private readonly home: string,
    trustFile: string,
    private readonly secret: (name: string) => string,
    private readonly modeOf: (conversation: string) => string | undefined,
    private readonly tabControl?: TerminalTabControl,
  ) {
    this.manager = new TerminalSessions({
      connectors: { ssh: sshConnector, telnet: telnetConnector },
      // Kept beside the profiles: a window opened again, or the application started again, tells a
      // conversation of the consoles that ended with the one before
      records: new ConsoleRecords(join(home, CONSOLE_RECORDS_FOLDER)),
      profiles: () => loadProfiles(join(home, 'terminal-sessions.json')),
      save: (list) => saveProfiles(join(home, 'terminal-sessions.json'), list),
      hostkeys: new TrustedHostKeys(trustFile),
      secret: (name) => this.secret(name),
      maxSecretLength: () => this.maxSecretLength(),
      keyFile: (path) => {
        const full = isAbsolute(path)
          ? path
          : resolve(home, path.replace(/^~/, homedir()));
        if (CREDENTIAL_NAMES.has(full.split(/[\\/]/).pop() ?? ''))
          throw Error(`${path} is a credential file`);
        return full;
      },
      onChange: (conversation) => this.pushState(conversation),
      onOutput: (conversation, session, bytes) =>
        this.pushData(conversation, session, bytes),
      hand: (conversation, session, reason, signal) =>
        this.hand(conversation, session, reason, signal),
    });
  }
  private maxSecretLength(): number {
    const file = secretsPath(this.home);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(file, { bigint: true });
    } catch {
      this.secretMaxCache = undefined;
      return 0;
    }
    const cached = this.secretMaxCache;
    if (
      cached &&
      cached.ino === stat.ino &&
      cached.size === stat.size &&
      cached.mtimeNs === stat.mtimeNs &&
      cached.ctimeNs === stat.ctimeNs
    )
      return cached.max;
    const max = maxSecretValueLength(loadSecrets(this.home));
    this.secretMaxCache = {
      ino: stat.ino as bigint,
      size: stat.size as bigint,
      mtimeNs: stat.mtimeNs as bigint,
      ctimeNs: stat.ctimeNs as bigint,
      max,
    };
    return max;
  }
  /** The runtime worker's requests, as the supervisor routes them. */
  async agent(
    request: TerminalRequest,
    signal: AbortSignal,
  ): Promise<TerminalResult> {
    const result = await this.manager.request(
      request.sessionId,
      request.action,
      request.args,
      signal,
    );
    this.pushState(request.sessionId);
    return result;
  }
  state(conversation: unknown): TerminalState {
    const own = validConversation(conversation);
    // The connect's arguments stay here for the retry: a quick connect's password
    // must not travel to the windows with the question
    const pending = this.pendingKey.get(own);
    const ask = pending && (({ args: _args, ...rest }) => rest)(pending);
    return {
      sessionId: `terminal:${own}`,
      conversation: own,
      sessions: this.manager
        .views(own)
        .flatMap((view) =>
          view.transport === 'local'
            ? []
            : [rowOf({ ...view, transport: view.transport })],
        ),
      profiles: this.profiles(),
      local: this.tabs.get(own) ?? [],
      ...(this.order.has(own) ? { order: [...this.order.get(own)!] } : {}),
      ...(ask ? { pendingKey: ask } : {}),
      ...(this.handoffs.get(own)
        ? {
            handoff: {
              session: this.handoffs.get(own)!.session,
              reason: this.handoffs.get(own)!.reason,
            },
          }
        : {}),
    };
  }
  profiles(): TerminalProfileRow[] {
    return loadProfiles(join(this.home, 'terminal-sessions.json')).map(
      (one) => ({
        name: one.name,
        transport: one.transport,
        target: profileTarget(one),
        user: one.user ?? '',
      }),
    );
  }
  /** Bytes a view opened now needs to paint the screen: the recent raw stream. */
  snapshot(conversation: unknown, session: unknown): string {
    return (
      this.manager
        .session(validConversation(conversation), validSession(session))
        ?.recentBytes()
        .toString('base64') ?? ''
    );
  }
  /**
   * A console the person opened from the panel is theirs to type in from its first
   * line: Circle reaches it again when they give it back. It is the console that
   * connect opened, by its id: one the model opened meanwhile stays the model's.
   * The answer names it, so the window shows that one.
   */
  private mine(own: string, session: string | undefined): TerminalState {
    if (session) this.manager.attach(own, session);
    this.pushState(own);
    return { ...this.state(own), ...(session ? { opened: session } : {}) };
  }

  /** A person connects a saved profile; a new host key asks on the panel, not a card. */
  async connect(
    conversation: unknown,
    profile: unknown,
  ): Promise<TerminalState> {
    const own = validConversation(conversation);
    const name = validProfile(profile);
    const stop = new AbortController();
    let result = await this.manager.request(
      own,
      'connect',
      { profile: name },
      stop.signal,
      true,
    );
    for (let round = 0; result.approval && round < 4; round++) {
      const approval = result.approval;
      this.pendingKey.set(own, {
        token: approval.token,
        profile: name,
        args: { profile: name },
        host: approval.host,
        keyType: approval.keyType,
        fingerprint: approval.fingerprint,
        privateHost: approval.privateHost,
      });
      this.pushState(own);
      // The answer comes through hostKey(); until then this connect simply stopped
      return this.state(own);
    }
    return this.mine(own, result.session);
  }
  /** A person reaches a device by address, as a quick connect does: no profile. */
  async connectTarget(
    conversation: unknown,
    target: unknown,
  ): Promise<TerminalState> {
    const own = validConversation(conversation);
    const args = validTarget(target);
    const stop = new AbortController();
    const result = await this.manager.request(
      own,
      'connect',
      args,
      stop.signal,
      true,
    );
    if (result.approval) {
      this.pendingKey.set(own, {
        token: result.approval.token,
        profile: result.host ?? args.host,
        host: result.approval.host,
        keyType: result.approval.keyType,
        fingerprint: result.approval.fingerprint,
        privateHost: result.approval.privateHost,
        args,
      });
      this.pushState(own);
      return this.state(own);
    }
    return this.mine(own, result.session);
  }
  /**
   * The person's answer to a device key. Only the decision comes from the window:
   * the token and the connect's arguments, including a one-time password, stay here.
   * A click that cannot do its work says so, and a login that stops again keeps the
   * question on the panel rather than leaving dead buttons behind.
   */
  async hostKey(
    conversation: unknown,
    decision: 'once' | 'always' | 'reject',
  ): Promise<TerminalState> {
    const own = validConversation(conversation);
    // A second click while the first is still signing in joins that answer rather
    // than failing over a question it has already taken away.
    const running = this.answering.get(own);
    if (running) return running;
    const answer = this.answerHostKey(own, decision);
    this.answering.set(own, answer);
    try {
      return await answer;
    } finally {
      this.answering.delete(own);
    }
  }
  private async answerHostKey(
    own: string,
    decision: 'once' | 'always' | 'reject',
  ): Promise<TerminalState> {
    const ask = this.pendingKey.get(own);
    if (!ask)
      throw Error(
        'that device key question is no longer open; connect again to see it',
      );
    this.pendingKey.delete(own);
    if (decision === 'reject') {
      // The login paused at the key goes with the question, not at its hold timer.
      this.manager.declineHostKey(own, ask.token);
      this.pushState(own);
      return this.state(own);
    }
    const stop = new AbortController();
    let result;
    try {
      result = await this.manager.request(
        own,
        'connect',
        { ...ask.args, approval: { token: ask.token, scope: decision } },
        stop.signal,
        true,
      );
    } catch (error) {
      // The login stopped for a reason of its own. The question stands, so the
      // person can answer again or reject it instead of clicking twice for nothing.
      this.pendingKey.set(own, ask);
      this.pushState(own);
      throw error;
    }
    if (result.approval) {
      // A second device answered on the way in: ask about that key instead.
      const approval = result.approval;
      this.pendingKey.set(own, {
        token: approval.token,
        profile: ask.profile,
        args: ask.args,
        host: approval.host,
        keyType: approval.keyType,
        fingerprint: approval.fingerprint,
        privateHost: approval.privateHost,
      });
      this.pushState(own);
      return this.state(own);
    }
    return this.mine(own, result.session);
  }
  /**
   * The person closes a console. It is theirs to close, a console they hold too: it does
   * not wait in line behind Circle's actions or for itself to be handed back.
   */
  disconnect(conversation: unknown, session: unknown): TerminalState {
    const own = validConversation(conversation);
    this.manager.disconnectForPerson(own, validSession(session));
    return this.state(own);
  }
  /** The person takes the console from the panel; the model's actions on it wait. */
  attach(conversation: unknown, session: unknown): TerminalState {
    const own = validConversation(conversation);
    this.manager.attach(own, validSession(session));
    return this.state(own);
  }
  /** Give it back: as the card's continue in the terminal interface. */
  detach(conversation: unknown, session: unknown): TerminalState {
    const own = validConversation(conversation);
    this.manager.detach(own, validSession(session));
    this.giveBack(own);
    return this.state(own);
  }
  /** Whether a session the window names is one of the person's terminal tabs. */
  isTab(session: unknown): boolean {
    return isLocalTerminal(session);
  }
  /**
   * The person takes one of their own terminal tabs (`local:<id>`), hands it back, or
   * stops what Circle does on it without taking it. The tab is the runtime's, where its
   * shell is; the answer is the state once the runtime has done it.
   */
  async tab(
    conversation: unknown,
    session: unknown,
    action: 'take' | 'return' | 'stop',
  ): Promise<TerminalState> {
    const own = validConversation(conversation);
    const name = validSession(session);
    if (!/^local:[A-Za-z0-9-]+$/.test(name))
      throw Error("that is not one of the user's terminal tabs");
    if (!this.tabControl) throw Error('the runtime is not connected');
    this.tabsChanged(own, await this.tabControl(own, name, action));
    return this.state(own);
  }
  /**
   * The person dragged a tab: the row's new order, the same in every window of the
   * conversation. A tab the order does not name goes at the end.
   */
  arrange(conversation: unknown, order: unknown): TerminalState {
    const own = validConversation(conversation);
    const keys = validOrder(order);
    if (keys.length) this.order.set(own, keys);
    else this.order.delete(own);
    this.pushState(own);
    return this.state(own);
  }
  /** What the runtime says Circle is doing with a conversation's terminal tabs. */
  tabsChanged(conversation: unknown, rows: LocalTerminalRow[]): void {
    const own = validConversation(conversation);
    if (rows.length) this.tabs.set(own, rows);
    else this.tabs.delete(own);
    this.pushState(own);
  }
  /** The runtime stopped: nothing it held of the tabs holds any more. */
  tabsGone(): void {
    const known = [...this.tabs.keys()];
    this.tabs.clear();
    for (const own of known) this.pushState(own);
  }
  /** What the person types on the console they hold. */
  input(conversation: unknown, session: unknown, text: unknown): boolean {
    return this.manager.input(
      validConversation(conversation),
      validSession(session),
      validText(text),
    );
  }
  resize(
    conversation: unknown,
    session: unknown,
    cols: unknown,
    rows: unknown,
  ): void {
    if (
      typeof cols !== 'number' ||
      typeof rows !== 'number' ||
      !Number.isFinite(cols) ||
      !Number.isFinite(rows) ||
      cols < 2 ||
      rows < 2
    )
      return;
    this.manager.resize(
      validConversation(conversation),
      validSession(session),
      Math.floor(cols),
      Math.floor(rows),
    );
  }
  /** A conversation deleted: its consoles close, like the browser's tabs. */
  async releaseSession(conversation: unknown): Promise<void> {
    const own = validConversation(conversation);
    this.pendingKey.delete(own);
    this.answering.delete(own);
    this.giveBack(own);
    this.manager.releaseSession(own);
    this.tabs.delete(own);
    this.order.delete(own);
    this.pushState(own);
  }
  close(): void {
    this.manager.close();
    this.pendingKey.clear();
    this.answering.clear();
    this.tabs.clear();
    this.order.clear();
    for (const batch of this.batches.values()) clearTimeout(batch.timer);
    this.batches.clear();
  }
  // -- internals --
  private hand(
    conversation: string,
    session: string,
    reason: string,
    signal: AbortSignal,
  ): Promise<void> {
    // The panel gets a hand-back button instead of a card; plan mode is answered the
    // same refusal the terminal interface gives
    if (this.modeOf(conversation) === 'plan')
      return Promise.reject(Error('plan mode does not hand a terminal over'));
    return new Promise<void>((resolveHand, rejectHand) => {
      const done = () => {
        this.handoffs.delete(conversation);
        signal.removeEventListener('abort', abort);
        this.pushState(conversation);
        resolveHand();
      };
      const abort = () => {
        this.handoffs.delete(conversation);
        rejectHand(signal.reason ?? Error('stopped'));
      };
      this.handoffs.set(conversation, { resolve: done, session, reason });
      signal.addEventListener('abort', abort, { once: true });
      this.pushState(conversation);
    });
  }
  private giveBack(conversation: string): void {
    const handoff = this.handoffs.get(conversation);
    if (handoff) handoff.resolve();
    this.handoffs.delete(conversation);
  }
  private pushState(conversation: string): void {
    this.emit({ kind: 'state', state: this.state(conversation) });
  }
  private pushData(conversation: string, session: string, bytes: Buffer): void {
    const key = `${conversation} ${session}`;
    let batch = this.batches.get(key);
    if (!batch) {
      batch = {
        chunks: [],
        size: 0,
        timer: setTimeout(() => this.flush(key), BATCH_MS),
      };
      this.batches.set(key, batch);
    }
    batch.chunks.push(bytes);
    batch.size += bytes.length;
    if (batch.size >= BATCH_MAX) this.flush(key);
  }
  private flush(key: string): void {
    const batch = this.batches.get(key);
    if (!batch) return;
    this.batches.delete(key);
    clearTimeout(batch.timer);
    const [conversation, session] = key.split(' ');
    this.emit({
      kind: 'data',
      conversation,
      session,
      bytes: Buffer.concat(batch.chunks).toString('base64'),
    });
  }
}

function rowOf(
  view: TerminalView & { transport: 'ssh' | 'telnet' },
): TerminalSessionRow {
  return {
    id: view.id,
    name: view.name,
    target: view.target,
    transport: view.transport,
    state: view.state,
    detail: view.detail,
    held: view.held ?? '',
    quiet: view.quiet,
    cols: view.cols,
    rows: view.rows,
    startedAt: view.startedAt,
  };
}
